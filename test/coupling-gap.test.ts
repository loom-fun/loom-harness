import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { test } from "node:test";

// scripts/loom/coupling_gap.py: block verification reproduces Sun et al.'s toy example, the rejection estimate is
// unbiased, and a simulated coupled run matches the Gumbel prediction (seeded).
test("coupling_gap: known answers for token-wise, block and Gumbel-coupled acceptance", () => {
  const r = spawnSync("python3", ["-B", path.join(import.meta.dirname, "fixtures", "coupling_gap_cases.py")], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /^FAIL/m);
});
