// The gate on the champion itself (lib/championcheck.ts, redesign F1.1): due when the champion or the gate changed,
// a failure is an event and a status line, a busy GPU skips it. Fake bash gate and build; no GPU.
//
//   node --test test/champion-check.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { championCheckDue, gateFingerprint, runChampionCheck } from "../lib/championcheck.ts";
import { resolveConfig } from "../lib/config.ts";
import { dashboard } from "../lib/dashboard.ts";
import { readEvents } from "../lib/events.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import type { Probe } from "../lib/gpu.ts";
import { Ledger } from "../lib/ledger.ts";
import { readState } from "../lib/state.ts";
import { loomTry } from "../lib/trial.ts";
import { tmp } from "./helpers.ts";

const quiet: Probe = { procs: async () => [], busy: () => [2], tempC: () => 50, exists: () => false, memAvailableBytes: () => 90 * 2 ** 30 };
const PASS = `echo '{"verdict": "PASS"}'`;
const FAIL = `echo '{"verdict": "FAIL", "failures": ["self-consistency: d0 != d1 on 38/100"]}'; exit 1`;

async function setup(quality?: Record<string, unknown>) {
  const ws = tmp("ws-");
  const gate = path.join(tmp("gate-"), "gate.sh");
  fs.writeFileSync(gate, PASS);
  for (const a of [["init", "-q"], ["config", "user.email", "t@t"], ["config", "user.name", "t"]]) await defaultRunner("git", a, { cwd: ws });
  fs.writeFileSync(path.join(ws, "kernel.py"), "v = 0\n");
  const cfg = resolveConfig(
    {
      workspace: ws,
      noiseFloorPct: 1,
      ...(quality ? { quality } : {}),
      commands: { build: 'mkdir -p {pkg} && echo "{\\"dec_tps\\": 50}" > {pkg}/m.json', perf: "cat {pkg}/m.json", gate: `bash ${gate} {pkg}` },
    },
    { cwd: ws },
  );
  const git = new Git(defaultRunner, ws);
  await git.commitAll("init");
  await git.excludeLocally(".loom-distro");
  const deps = { cfg, run: defaultRunner, ledger: new Ledger(cfg.ledgerPath), git, probe: quiet, sleep: async () => {} };
  const r = await loomTry(deps, { lever: "baseline" });
  assert.equal(r.status, "baseline");
  return { cfg, git, gate, deps, check: (probe: Probe = quiet) => runChampionCheck({ cfg, run: defaultRunner, git, probe }) };
}

test("off by default: the champion check is never due", async () => {
  const s = await setup();
  assert.equal(s.cfg.quality.championCheck, false);
  fs.writeFileSync(s.gate, FAIL);
  assert.equal(championCheckDue(s.cfg), false);
  assert.equal((await s.check()).status, "skipped");
  assert.equal(readState(s.cfg.stateDir).championCheck, undefined);
});

test("a champion that passed its own gate is not re-checked; a changed gate makes it due, and a failure is an event and a status line", async () => {
  const s = await setup({ championCheck: true });
  assert.equal(readState(s.cfg.stateDir).championCheck?.verdict, "pass", "the baseline's gate run counts as its check");
  assert.equal(championCheckDue(s.cfg), false);
  const before = gateFingerprint(s.cfg);
  fs.writeFileSync(s.gate, FAIL);
  assert.notEqual(gateFingerprint(s.cfg), before, "the gate's files are part of its fingerprint");
  // The SDK too: a venv with another hrx-loom makes the check due again.
  const venv = fs.mkdtempSync(path.join(os.tmpdir(), "venv-"));
  fs.mkdirSync(path.join(venv, "lib", "python3.12", "site-packages", "hrx_loom-0.3.0.dist-info"), { recursive: true });
  const fp = gateFingerprint(s.cfg);
  assert.notEqual(gateFingerprint({ ...s.cfg, venv }), fp, "the SDK is part of the gate's fingerprint");
  assert.equal(championCheckDue(s.cfg), true);
  const r = await s.check();
  assert.equal(r.status, "fail");
  const st = readState(s.cfg.stateDir);
  assert.deepEqual([st.championCheck?.label, st.championCheck?.verdict], ["t1", "fail"]);
  const ev = readEvents(s.cfg.stateDir).filter((e) => e.type === "champion-failed");
  assert.equal(ev.length, 1);
  assert.match(ev[0].text, /champion t1 fails the current gate.*d0 != d1 on 38\/100/);
  assert.match(dashboard(s.cfg), /CHAMPION FAILS THE GATE: t1/);
  assert.equal((await s.check()).status, "skipped", "checked once per champion and gate");
  assert.equal(readEvents(s.cfg.stateDir).filter((e) => e.type === "champion-failed").length, 1);
  fs.writeFileSync(s.gate, `${PASS} # fixed`);
  assert.equal((await s.check()).status, "pass");
  assert.doesNotMatch(dashboard(s.cfg), /CHAMPION FAILS/);
});

test("a busy GPU skips the check and records nothing: it stays due", async () => {
  const s = await setup({ championCheck: true });
  fs.writeFileSync(s.gate, FAIL);
  const busy: Probe = { ...quiet, procs: async () => [{ pid: 2 ** 22 + 7, ppid: 1, etimes: 600, comm: "loom-serve", args: "loom-serve --model other" }] };
  const r = await s.check(busy);
  assert.equal(r.status, "skipped");
  assert.match(r.detail, /the GPU is not free/);
  assert.equal(readState(s.cfg.stateDir).championCheck?.verdict, "pass", "the earlier record is untouched");
  assert.equal(championCheckDue(s.cfg), true);
});
