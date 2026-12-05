import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateParkedForUnpark,
  planRebaseRebuildOnChampion,
  selectDuplicateOnlyBranchesToDelete,
  type ParkedCandidate,
} from "../lib/candidatearchive.ts";

test("candidatearchive: nothing built is discarded; parked items auto-unpark on blocker fix or base change; champion triggers CPU rebase-rebuild", () => {
  // Rule 1: only pure duplicates of an already-retained (commit, programsSha256) may be deleted; unique branches STAY!
  const brRes = selectDuplicateOnlyBranchesToDelete([
    { branch: "exp-a1-unique", commit: "aaa111", programsSha256: "sha1" },
    { branch: "exp-a1-dup", commit: "aaa111", programsSha256: "sha1" },
    { branch: "exp-b3-parked", commit: "bbb222", programsSha256: "sha2" },
    { branch: "base-a2r5", commit: "ccc333", programsSha256: "sha3", protected: true },
  ], new Set(["aaa111:sha1"]));
  assert.deepEqual(brRes.keep, ["exp-a1-unique", "exp-b3-parked", "base-a2r5"]);
  assert.deepEqual(brRes.deletePureDuplicates, ["exp-a1-dup"]);

  // Rule 2: parked candidates stay parked while blocker holds, and auto-unpark once blocker is resolved or context widens!
  const parked: ParkedCandidate[] = [
    {
      label: "b1-pfcap8192",
      baseCommit: "b400af9",
      worktreeBranch: "exp/b1-pfcap8192",
      reason: "TARGET/059 xrows_arg [98304]>[1,81920] & 64G fixed-pool OOM",
      unparkCondition: { type: "blocker_fixed", blockerId: "moe_gdn_xrows_8192", description: "Fix TARGET/059 xrows_arg limit for prefill_capacity=8192" },
      parkedAt: "2026-12-03T00:00:00Z",
    },
    {
      label: "e3-preset-512k",
      baseCommit: "b400af9",
      reason: "90 index.assume [.., 262144] sites cap context at 262,144",
      unparkCondition: { type: "context_cap_widened", minPositions: 524288, description: "Widen index.assume to >=524,288" },
      parkedAt: "2026-12-03T00:00:00Z",
    },
    {
      label: "b2-prefix-forktrim",
      baseCommit: "b400af9",
      worktreeBranch: "exp/b2-forktrim",
      reason: "rig3 REJECT on b400af9",
      unparkCondition: { type: "base_changed", prevBaseCommit: "b400af9", description: "Re-evaluate when champion moves past b400af9" },
      parkedAt: "2026-12-03T00:00:00Z",
    },
  ];

  // On A2R5 (67a01fa), maxContext=262144, no blockers fixed: only base_changed unparks; pfcap8192 & 512k stay parked!
  const ev1 = evaluateParkedForUnpark(parked, { championCommit: "67a01fa", maxContextPositions: 262144, resolvedBlockers: [] });
  assert.deepEqual(ev1.readyToUnpark.map((x) => x.label), ["b2-prefix-forktrim"]);
  assert.deepEqual(ev1.stillParked.map((x) => x.label), ["b1-pfcap8192", "e3-preset-512k"]);

  // Once blocker is fixed AND context widens to 1M: ALL unpark automatically!
  const ev2 = evaluateParkedForUnpark(parked, {
    championCommit: "67a01fa",
    maxContextPositions: 1048576,
    resolvedBlockers: ["moe_gdn_xrows_8192"],
  });
  assert.equal(ev2.readyToUnpark.length, 3);

  // Rule 3: New champion triggers CPU rebase-rebuild jobs instead of dropping old-base candidates!
  const jobs = planRebaseRebuildOnChampion({
    newChampionCommit: "67a01fa",
    queuedCandidates: [
      { label: "already-on-a2r5", baseCommit: "67a01fa", worktreeBranch: "exp/on-a2r5" },
      { label: "a5-old-base", baseCommit: "b400af9", worktreeBranch: "exp/a5-old", owner: "A5" },
      { label: "env-only-cand", baseCommit: "b400af9", env: { INK_FOO: "1" }, owner: "A6" },
    ],
    unparkedCandidates: ev1.readyToUnpark,
  });
  assert.deepEqual(jobs.map((j) => [j.label, j.source, j.action]), [
    ["a5-old-base", "stale_queue", "cpu_rebase_rebuild"],
    ["env-only-cand", "stale_queue", "cpu_rebase_rebuild"],
    ["b2-prefix-forktrim", "unparked", "cpu_rebase_rebuild"],
  ]);
});
