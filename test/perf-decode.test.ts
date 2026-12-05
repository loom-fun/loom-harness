// scripts/loom/perf_decode.py: step time and draft acceptance from the drafting counters (hrx-loom 0.3.0: a nullable
// proposal count is reported as no acceptance, never reconstructed from the depth).
//
//   node --test test/perf-decode.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { tmp } from "./helpers.ts";

test("perf_decode step_acc: reported proposals give the acceptance; a null proposal count (0.3, ABI 1) gives none", () => {
  const r = spawnSync("python3", ["-B", path.join(import.meta.dirname, "fixtures", "perf_decode_cases.py")], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /^FAIL/m);
});

test("perf_decode sampling: --top-p/--top-k/--min-p reach every request (Qwen3.5's recommended 0.95/20/0); the defaults are unchanged", () => {
  const scripts = tmp("bench-");
  fs.writeFileSync(path.join(scripts, "bench_common.py"), "def doc(n): return 'x'\ndef server_draft_counters(u): return {}\ndef stream(*a, **k): return {}\ndef thinking_extra(m): return {}\n");
  const pkg = new URL("./fixtures/fake-pkg", import.meta.url).pathname;
  const run = (...extra: string[]) => {
    const r = spawnSync("python3", ["-B", path.join(import.meta.dirname, "..", "scripts", "loom", "perf_decode.py"), pkg, "--check", "--temperature", "1", "--seed", "42", ...extra], { encoding: "utf-8", env: { ...process.env, LOOM_BENCH_SCRIPTS: scripts } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split("\n").at(-1)!).sampling;
  };
  assert.deepEqual(run(), { temperature: 1, top_p: 1, top_k: 0, seed: 42 });
  assert.deepEqual(run("--top-p", "0.95", "--top-k", "20", "--min-p", "0"), { temperature: 1, top_p: 0.95, top_k: 20, seed: 42, min_p: 0 });
});
