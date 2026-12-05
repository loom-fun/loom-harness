import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { test } from "node:test";

// scripts/loom/spec_stats.py (quality spec P0.1): seeded known-answer cases for the drafted-vs-undrafted statistics.
test("spec_stats: chi-square calibrated and powered, TV interval, PIT/KS, coupled acceptance at known values", () => {
  const r = spawnSync("python3", ["-B", path.join(import.meta.dirname, "fixtures", "spec_stats_cases.py")], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /^FAIL/m);
});
