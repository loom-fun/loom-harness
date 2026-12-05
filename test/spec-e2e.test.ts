import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { test } from "node:test";

// scripts/loom/spec_e2e.py (quality spec P0.1): the drafted-vs-undrafted comparison on synthetic records.
test("spec_e2e: per-seed equality, divergence positions, acceptance and the distribution verdict", () => {
  const r = spawnSync("python3", ["-B", path.join(import.meta.dirname, "fixtures", "spec_e2e_cases.py")], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /^FAIL/m);
});
