import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { test } from "node:test";

// scripts/loom/kld.py (quality spec P1.1): llama-perplexity base files and Loom f32 dumps, KLD statistics, floors, labels.
test("kld: reads llama.cpp's base format, matches direct KLD, judges against a floor, labels the reference", () => {
  const r = spawnSync("python3", ["-B", path.join(import.meta.dirname, "fixtures", "kld_cases.py")], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /^FAIL/m);
});
