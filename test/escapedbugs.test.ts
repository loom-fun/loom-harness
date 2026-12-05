// Prevention Part 5: Per-workspace escaped-bug registry (lib/escapedbugs.ts).
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/escapedbugs.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { SEED_ESCAPED_BUGS, formatEscapedBugs, readEscapedBugs, recordEscapedBug, registryPath, seedEscapedBugs } from "../lib/escapedbugs.ts";
import { tmp } from "./helpers.ts";

test("seedEscapedBugs populates all 8 GENERALIZE.md bugs idempotently, and recordEscapedBug updates/appends cleanly", () => {
  const ws = tmp("eb-");
  assert.deepEqual(readEscapedBugs(ws), []);

  const s1 = seedEscapedBugs(ws);
  assert.equal(s1.added, SEED_ESCAPED_BUGS.length);
  assert.equal(s1.total, 8);
  assert.ok(fs.existsSync(registryPath(ws)));

  // Second seed is idempotent (adds 0).
  const s2 = seedEscapedBugs(ws);
  assert.equal(s2.added, 0);
  assert.equal(s2.total, 8);

  // Record a new open bug and verify formatEscapedBugs highlights it.
  recordEscapedBug(ws, {
    id: "eb-20261201-sample",
    date: "2026-12-01",
    class: "state-leak",
    summary: "prefix hit leaked stale conv state",
    rootCause: "ring slot not reset on fork",
    missedBy: "cold-only prompt gate",
    checkAdded: "P3b fork tier",
    status: "open",
  });
  const all = readEscapedBugs(ws);
  assert.equal(all.length, 9);
  const lines = formatEscapedBugs(all);
  assert.match(lines[0], /9 recorded \(1 open, 8 mitigated\)/);
  assert.match(lines[1], /OPEN \[state-leak\] eb-20261201-sample/);
});
