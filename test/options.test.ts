// Option inventory: loom-serve flags left at their default, and a verdict on each (lib/options.ts, loom-pi options).
//
//   node --test test/options.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "../lib/config.ts";
import { cacheHelp, flagsNamed, inventory, optionsStatusLine, parseHelpAll, readVerdicts, recordVerdict, workspaceTexts } from "../lib/options.ts";
import { tmp } from "./helpers.ts";

// The shape of `loom-serve --help=all` (hrx-loom 0.3.0), trimmed.
const HELP = `# ============================================================================
# 👻 IREE: loom-serve
# ============================================================================

loom-serve 0.3.0 (commit e2c41a7)

Usage:
  loom-serve --device=URI [--model=path ...] [options]

# ===----------------------------------------------------------------------===
# Flags in loom/src/loom/tools/loom-serve/main.c
# ===----------------------------------------------------------------------===

# Model card, serving deployment JSON, or directory containing model.json; repeat to register multiple models.
# --model=...

# Named preset for a single --model card.
--preset=""

# HTTP binding: IPv4 host:port, [IPv6]:port, or unix:path.
# --listen=...

# Maximum simultaneous HTTP connections across all listeners.
--connections=64

# Unpinned parameter idle expiry; sessions and history stay resident.
--parameter_idle_ms=0
`;

test("parseHelpAll reads each flag with its default and help, and skips banners and section headers", () => {
  assert.deepEqual(parseHelpAll(HELP), [
    { flag: "model", help: "Model card, serving deployment JSON, or directory containing model.json; repeat to register multiple models." },
    { flag: "preset", default: '""', help: "Named preset for a single --model card." },
    { flag: "listen", help: "HTTP binding: IPv4 host:port, [IPv6]:port, or unix:path." },
    { flag: "connections", default: "64", help: "Maximum simultaneous HTTP connections across all listeners." },
    { flag: "parameter_idle_ms", default: "0", help: "Unpinned parameter idle expiry; sessions and history stay resident." },
  ]);
});

const ws = () => {
  const dir = tmp("options-");
  fs.mkdirSync(path.join(dir, "prof"), { recursive: true });
  fs.writeFileSync(path.join(dir, "prof", "serve.sh"), "loom-serve --model=$1 --listen=127.0.0.1:$PORT --connections=128\n");
  return resolveConfig({ workspace: dir, options: { enabled: true }, commands: { perf: "bash prof/serve.sh {pkg} && python3 {src}/x.py" } }, { cwd: dir });
};

test("the flags the workspace sets come from its commands and the scripts they run", () => {
  const cfg = ws();
  const set = flagsNamed(workspaceTexts(cfg));
  for (const f of ["model", "listen", "connections"]) assert.ok(set.has(f), f);
  assert.ok(!set.has("parameter_idle_ms"));
});

test("inventory: unset flags only, open ones first; a verdict from another SDK is stale and open again", () => {
  const cfg = ws();
  const flags = parseHelpAll(HELP);
  const set = flagsNamed(workspaceTexts(cfg));
  assert.deepEqual(inventory(flags, set, {}, "0.3.0").map((r) => r.flag.flag), ["preset", "parameter_idle_ms"]);
  assert.throws(() => recordVerdict(cfg.stateDir, "preset", "maybe", "x", "0.3.0"), /verdict must be one of/);
  assert.throws(() => recordVerdict(cfg.stateDir, "preset", "default_already", " ", "0.3.0"), /say why/);
  recordVerdict(cfg.stateDir, "preset", "default_already", "the card's chat preset is the one we serve", "0.3.0");
  recordVerdict(cfg.stateDir, "parameter_idle_ms", "no_effect", "weights stay resident during a benchmark", "0.2.0");
  const rows = inventory(flags, set, readVerdicts(cfg.stateDir), "0.3.0");
  assert.deepEqual(rows.map((r) => [r.flag.flag, r.stale]), [["parameter_idle_ms", true], ["preset", false]]);
});

test("loom_status line: off by default, then from the cache only", () => {
  const cfg = ws();
  assert.equal(optionsStatusLine({ ...cfg, options: { enabled: false, scan: [] } }, "0.3.0"), undefined);
  assert.match(optionsStatusLine(cfg, "0.3.0")!, /not taken for this SDK yet/);
  cacheHelp(cfg.stateDir, "0.3.0", HELP);
  assert.equal(optionsStatusLine(cfg, "0.3.0"), "option inventory: 2 loom-serve flags left at their default have no verdict (loom-pi options)");
  recordVerdict(cfg.stateDir, "preset", "default_already", "chat preset", "0.3.0");
  recordVerdict(cfg.stateDir, "parameter_idle_ms", "not_usable", "no agent model shares this GPU", "0.3.0");
  assert.equal(optionsStatusLine(cfg, "0.3.0"), undefined);
});

test("loom-pi options lists the inventory from the cache and records verdicts", () => {
  const cfg = ws();
  fs.writeFileSync(path.join(cfg.workspace, "loom-distro.json"), JSON.stringify({ venv: path.join(cfg.workspace, "no-venv"), options: { enabled: true }, commands: { perf: "bash prof/serve.sh {pkg}" } }));
  cacheHelp(cfg.stateDir, undefined, HELP);
  const cli = (...args: string[]) =>
    execFileSync("node", ["--disable-warning=ExperimentalWarning", path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "launch.mjs"), "options", ...args], { cwd: cfg.workspace, encoding: "utf-8", env: { ...process.env, LOOM_DISTRO_TEST: "1" } });
  const out = cli();
  assert.match(out, /left at their default: 2 \(3 set by the workspace\); without a current verdict: 2/);
  assert.match(out, /--parameter_idle_ms=0  OPEN/);
  assert.match(cli("verdict", "--preset", "default_already", "chat", "preset"), /--preset: default_already \(chat preset\)/);
  assert.match(cli(), /--preset=""  default_already: chat preset/);
});
