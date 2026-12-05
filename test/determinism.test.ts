// Prevention Part 2: Promotion-batch determinism suite (lib/determinism.ts).
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/determinism.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { diffTouchesConcurrent, runDeterminismSuite } from "../lib/determinism.ts";
import { defaultRunner } from "../lib/exec.ts";
import { bisectProvisionalBatch, type ProvisionalKeep } from "../lib/promotion.ts";
import { tmp } from "./helpers.ts";

test("runDeterminismSuite builds serial-reference package with serialEnv and runs all 4 bitwise arms", async () => {
  const ws = tmp("det-ok-");
  const seenFile = path.join(ws, "arms.log");
  const pkg = path.join(ws, "pkg");
  const src = path.join(ws, "src");
  fs.mkdirSync(pkg, { recursive: true });
  fs.mkdirSync(src, { recursive: true });
  const cfg = resolveConfig({
    commands: {
      build: `bash -c 'mkdir -p {pkg} && echo "CONC=$INK_CMD_CONC MOE=$MOE_CONCURRENT" > {pkg}/serial.txt'`,
      determinism: `bash -c 'echo "{arm}|$(cat {serialPkg}/serial.txt 2>/dev/null || echo none)" >> ${seenFile}; echo "{\\"verdict\\": \\"PASS\\"}"'`,
    },
    quality: { determinism: { enabled: true } },
  }, { cwd: ws });

  const r = await runDeterminismSuite({ cfg, run: defaultRunner, pkg, src, label: "t10" });
  assert.equal(r.ok, true, r.summary);
  assert.deepEqual(r.arms.map((a) => a.arm), ["serial-diff", "dirty-server", "prefix-cache-off", "repeat-run"]);
  const log = fs.readFileSync(seenFile, "utf-8").trim().split("\n");
  assert.match(log[0], /^serial-diff\|CONC=0 MOE=0$/, "serial-reference built with INK_CMD_CONC=0 MOE_CONCURRENT=0");
});

test("runDeterminismSuite fails on mismatch OR on CANNOT/INCONCLUSIVE verdict, and feeds bisectProvisionalBatch", async () => {
  const ws = tmp("det-fail-");
  const pkgGood = path.join(ws, "pkg_good");
  const pkgBad = path.join(ws, "pkg_bad");
  const src = path.join(ws, "src");
  fs.mkdirSync(pkgGood, { recursive: true });
  fs.mkdirSync(pkgBad, { recursive: true });
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(pkgBad, "race.flag"), "1");

  const cfg = resolveConfig({
    commands: {
      determinism: `bash -c 'if [ "{arm}" = "dirty-server" ] && [ -f "{pkg}/race.flag" ]; then echo "{\\"verdict\\": \\"FAIL\\", \\"reason\\": \\"dirty mismatch at tok 17\\"}"; exit 1; fi; echo "{\\"verdict\\": \\"PASS\\"}"'`,
    },
    quality: { determinism: { enabled: true } },
  }, { cwd: ws });

  const keeps: ProvisionalKeep[] = [
    { trial: "t2", commit: "c2", pkg: pkgGood, lever: "good", keptAt: "2026-11-30T01:00:00Z" },
    { trial: "t3", commit: "c3", pkg: pkgBad, lever: "racy", keptAt: "2026-11-30T02:00:00Z" },
  ];
  const bi = await bisectProvisionalBatch(undefined, keeps, async (k) => {
    const d = await runDeterminismSuite({ cfg, run: defaultRunner, pkg: k.pkg!, src, label: k.trial });
    return { ok: d.ok, detail: d.summary };
  });
  assert.equal(bi.ok, false);
  assert.equal(bi.culprit?.keep.trial, "t3");
  assert.match(bi.culprit?.detail ?? "", /dirty-server.*dirty mismatch at tok 17/);

  // CANNOT / INCONCLUSIVE (e.g. fork probe had cached_tokens == 0) must NEVER be PASS!
  const cfgCannot = resolveConfig({
    commands: { determinism: `bash -c 'echo "{\\"verdict\\": \\"CANNOT\\", \\"reason\\": \\"cached_tokens == 0\\"}"'` },
    quality: { determinism: { enabled: true } },
  }, { cwd: ws });
  const rc = await runDeterminismSuite({ cfg: cfgCannot, run: defaultRunner, pkg: pkgGood, src, label: "t2", arms: ["prefix-cache-off"] });
  assert.equal(rc.ok, false);
  assert.equal(rc.arms[0].verdict, "CANNOT");
});

test("diffTouchesConcurrent detects edits to command.concurrent", () => {
  assert.equal(diffTouchesConcurrent(["  command.concurrent {", "    kernel.launch @a()"]), true);
  assert.equal(diffTouchesConcurrent(["  kernel.launch @a()", "  return"]), false);
});
