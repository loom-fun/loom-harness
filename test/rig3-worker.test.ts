import test from "node:test";
import assert from "node:assert/strict";
import { parseExpectedGainScore, selectNextRig3Work } from "../lib/rig3worker.ts";

test("rig3worker: Stage-2 confirms ALWAYS preempt direct Tier-1; else picks highest expected_gain unstarted Tier-1 & flags pending DevLab skip", () => {
  assert.equal(parseExpectedGainScore("+28% cold128k, +61% cold256k"), 61);
  assert.equal(parseExpectedGainScore("no percent"), 0);

  const cands = [
    { tier: 1, name: "S14_midpf", pkg_dir: "/tmp/s14", status: "ready_gpu_verified", expected_gain: "+5.39% pf64k", source: "own" as const, programs_sha256: "aaa" },
    { tier: 1, name: "S10_coldpf", pkg_dir: "/tmp/s10", status: "ready_gpu_verified", expected_gain: "+28% cold128k, +61% cold256k", source: "own" as const, programs_sha256: "bbb" },
    { tier: 1, name: "S09_already_running", pkg_dir: "/tmp/s09", status: "ready_gpu_verified", expected_gain: "+90% huge", source: "own" as const, programs_sha256: "ccc" },
    { tier: 2, name: "S99_tier2", pkg_dir: "/tmp/s99", status: "ready_cpu_audited", expected_gain: "+99% speculative", source: "sweep" as const, programs_sha256: "ddd" },
  ];

  // 1. Pending Stage-2 confirm ALWAYS wins over direct Tier-1!
  const pConfirm = selectNextRig3Work({
    confirms: [{ id: "cf1", name: "S11_passer", pkgDir: "/tmp/s11", status: "pending", source: "own" }],
    screenCandidates: cands,
    completedRig3Names: new Set(),
    devlabRuns: [],
    pendingQueue: [],
  });
  assert.equal(pConfirm.kind, "confirm");
  if (pConfirm.kind === "confirm") assert.equal(pConfirm.item.name, "S11_passer");

  // 1b. Once a confirm id has a later status:"done" record in the append-only JSONL, it MUST NOT replay!
  const pAfterDone = selectNextRig3Work({
    confirms: [
      { id: "cf1", name: "S11_passer", pkgDir: "/tmp/s11", status: "pending", source: "own" },
      { id: "cf1", name: "S11_passer", pkgDir: "/tmp/s11", status: "done", source: "own" },
    ],
    screenCandidates: cands,
    completedRig3Names: new Set(),
    devlabRuns: [],
    pendingQueue: [],
  });
  assert.equal(pAfterDone.kind, "direct_tier1");

  // 2. No confirms -> skips S09 (already in_progress on DevLab) & S99 (tier 2), picks S10 (+61%) ahead of S14 (+5.39%) and flags its pending DevLab queue id!
  const pDirect = selectNextRig3Work({
    confirms: [],
    screenCandidates: cands,
    completedRig3Names: new Set(),
    devlabRuns: [{
      batchId: "b1", workspace: "inkling2", prNumber: 1826, prBranch: "exp/b1", author: "example-user",
      status: "in_progress", jobCount: 1, createdAt: "2026-12-03T03:00:00Z",
      trials: [{ trial: "s09_already_running", candidateRepo: "a/b", candidateBranch: "exp-s09" }],
    }],
    pendingQueue: [{
      id: "q-s10", lane: "inkling2", jobClass: "P1", kind: "abba", card: "a/b@" + "1".repeat(40),
      baseCard: "a/b@" + "2".repeat(40), sdk: "0.3.0", source: "own", label: "s10_coldpf", status: "pending", submittedAt: "2026-12-03T03:00:00Z",
    }],
  });
  assert.equal(pDirect.kind, "direct_tier1");
  if (pDirect.kind === "direct_tier1") {
    assert.equal(pDirect.candidate.name, "S10_coldpf");
    assert.equal(pDirect.gainScorePct, 61);
    assert.deepEqual(pDirect.skipPendingIds, ["q-s10"]);
  }
});
