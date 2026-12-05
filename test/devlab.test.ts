import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { loadConfig } from "../lib/config.ts";
import {
  HF_TOKEN_ASSERT_CMD,
  assertSafeCandidateTarget,
  assertWorkflowNoHfToken,
  buildDevlabExperimentSpec,
  canDispatchDevlab,
  chooseBackendByQueue,
  evaluateQueueHealth,
  parseDevlabVerdict,
  pickupDeadlineMs,
  planBranchCleanup,
  planReprioritize,
  resolveCriticalPathRace,
  shouldCleanupPr,
  summarizeQueueWait,
  type DevlabRunRecord,
} from "../lib/devlab.ts";

function makeCfg() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-devlab-cfg-"));
  fs.writeFileSync(
    path.join(dir, "loom-distro.json"),
    JSON.stringify({
      name: "inkling2",
      commands: { build: "true", perf: "true" },
      metrics: { primary: "decode_tps" },
      devlab: {
        enabled: true,
        candidateRepo: "example-user/inkling2-loom-candidates",
        baselineRepo: "loom-fun/unsloth-Inkling-2-Mini-loom",
        baselineRevision: "549f20ec482e",
        skillsRepoPath: "/tmp/loom-skills",
        sdk: "0.3.0",
        llamacpp: "b1394",
        llamaSpec: "--spec-type draft-dspark -ngld 99",
        maxConcurrentJobs: 4,
        maxJobsPerPr: 3,
      },
    }),
  );
  const cfg = loadConfig(dir);
  fs.rmSync(dir, { recursive: true, force: true });
  return cfg.devlab;
}

test("assertWorkflowNoHfToken refuses HF_TOKEN env/secrets while allowing runtime unset assertion", () => {
  const cleanYaml = `
jobs:
  run:
    steps:
      - run: ${HF_TOKEN_ASSERT_CMD}
      - run: bash .github/scripts/devlab_experiment.sh
`;
  assert.doesNotThrow(() => assertWorkflowNoHfToken(cleanYaml));

  const leakyYaml = `
jobs:
  run:
    env:
      HF_TOKEN: \${{ secrets.HF_TOKEN }}
`;
  assert.throws(() => assertWorkflowNoHfToken(leakyYaml), /must not expose HF_TOKEN/i);
});

test("buildDevlabExperimentSpec pins SDK, adds HF_TOKEN guard, pairs fun vs staging, and enforces maxJobsPerPr & safe targets", () => {
  const cfg = makeCfg();
  const spec = buildDevlabExperimentSpec(cfg, "inkling2", "b1", [
    {
      trial: "t270",
      candidateRepo: "example-user/inkling2-loom-candidates",
      candidateBranch: "exp-t270",
      candidateSha: "aaaa1111",
      programsSha256: "deadbeef",
      includeGates: true,
    },
  ]);
  assert.equal(spec.hf_token_guard, HF_TOKEN_ASSERT_CMD);
  assert.equal(spec.jobs.length, 2);
  assert.equal(spec.jobs[0].variants.fun.sdk, "0.3.0");
  assert.equal(spec.jobs[0].variants.staging.sdk, "0.3.0");
  assert.equal(spec.jobs[0].variants.staging.revision, "aaaa1111");
  assert.equal(spec.jobs[0].pre_check, HF_TOKEN_ASSERT_CMD);
  assert.equal(spec.jobs[1].steps.includes("gates:staging:full"), true);

  // Refuses pushing to real repo or non-exp- branch
  assert.throws(() => assertSafeCandidateTarget("loom-fun/unsloth-Inkling-2-Mini-loom", "exp-t270"), /real\/baseline repo/i);
  assert.throws(() => assertSafeCandidateTarget("example-user/inkling2-loom-candidates", "main"), /start with "exp-"/i);

  // Enforces maxJobsPerPr=3
  assert.throws(() =>
    buildDevlabExperimentSpec(cfg, "inkling2", "b2", [
      { trial: "t1", candidateRepo: cfg.candidateRepo, candidateBranch: "exp-t1", candidateSha: "1", programsSha256: "a", includeGates: true },
      { trial: "t2", candidateRepo: cfg.candidateRepo, candidateBranch: "exp-t2", candidateSha: "2", programsSha256: "b", includeGates: true },
    ]),
    /maxJobsPerPr=3/i,
  );
});

test("canDispatchDevlab separates maxRunningJobs (4) from maxQueuedJobs (6)", () => {
  const runs: DevlabRunRecord[] = [
    { batchId: "b1", workspace: "inkling2", prNumber: 1, prBranch: "exp/loom-distro-b1", author: "example-user", status: "in_progress", jobCount: 4, trials: [], createdAt: "2026-12-02T00:00:00Z" },
    { batchId: "b2", workspace: "inkling2", prNumber: 2, prBranch: "exp/loom-distro-b2", author: "example-user", status: "queued", jobCount: 4, trials: [], createdAt: "2026-12-02T00:05:00Z" },
    { batchId: "b3", workspace: "inkling2", prNumber: 3, prBranch: "exp/loom-distro-b3", author: "example-user", status: "completed", jobCount: 3, trials: [], createdAt: "2026-12-02T00:00:00Z" },
  ];
  // Running is full (4/4), but queued has 2 slots left (4+2 <= 6) -> allowed!
  const ok = canDispatchDevlab(runs, 2, 4, 6);
  assert.equal(ok.allowed, true);
  assert.equal(ok.runningJobs, 4);
  assert.equal(ok.queuedJobs, 4);
  // 4 queued + 3 requested > 6 maxQueuedJobs -> blocked!
  const blocked = canDispatchDevlab(runs, 3, 4, 6);
  assert.equal(blocked.allowed, false);
});

test("queue strategy: data-calibrated deadlines (45m/130m/none) start fallback & race WITHOUT cancelling DevLab job, plus DEVLAB_POOL_DOWN", () => {
  const cfg = makeCfg();
  assert.equal(pickupDeadlineMs(cfg, "critical"), 45 * 60_000);
  assert.equal(pickupDeadlineMs(cfg, "perf"), 130 * 60_000);
  assert.equal(pickupDeadlineMs(cfg, "exploratory"), null);

  const t0 = Date.parse("2026-12-02T20:00:00Z");
  const baseRun: DevlabRunRecord = {
    batchId: "b-crit", workspace: "inkling2", prNumber: 10, prBranch: "exp/loom-distro-b-crit",
    author: "example-user", priority: "critical", jobKind: "timing-free", status: "queued",
    jobCount: 1, trials: [], createdAt: "2026-12-02T20:00:00Z",
  };

  // At 40 min with active repo runners: still waiting
  const w40 = evaluateQueueHealth(baseRun, t0 + 40 * 60_000, cfg, { repoStrixInProgress: 2, rig3Free: true });
  assert.equal(w40.action, "wait");
  assert.equal(w40.cancelDevlab, false);

  // At 46 min (critical >= 45m): start local fallback & RACE (cancelDevlab MUST be false to preserve queue position!)
  const fbCrit = evaluateQueueHealth(baseRun, t0 + 46 * 60_000, cfg, { repoStrixInProgress: 2, rig3Free: true });
  assert.equal(fbCrit.action, "start_fallback_and_race");
  assert.equal(fbCrit.status, "FALLBACK_RACING");
  assert.equal(fbCrit.cancelDevlab, false);
  assert.equal(fbCrit.fallbackTarget, "local");
  assert.equal(fbCrit.notifySupervisor, true);

  // Timed A/B at 131 min (perf >= 130m): starts rig3 when free else wait_local_slot, NEVER cancels/re-queues DevLab!
  const perfRun: DevlabRunRecord = { ...baseRun, batchId: "b-perf", priority: "perf", jobKind: "timed-ab" };
  const fbRig3 = evaluateQueueHealth(perfRun, t0 + 131 * 60_000, cfg, { repoStrixInProgress: 1, rig3Free: true });
  assert.equal(fbRig3.action, "start_fallback_and_race");
  assert.equal(fbRig3.cancelDevlab, false);
  assert.equal(fbRig3.fallbackTarget, "rig3");
  const fbSlot = evaluateQueueHealth(perfRun, t0 + 131 * 60_000, cfg, { repoStrixInProgress: 1, rig3Free: false });
  assert.equal(fbSlot.action, "start_fallback_and_race");
  assert.equal(fbSlot.cancelDevlab, false);
  assert.equal(fbSlot.fallbackTarget, "wait_local_slot");

  // Exploratory (deadline=null): never triggers timeout even after 500 min while pool is active!
  const expRun: DevlabRunRecord = { ...baseRun, batchId: "b-exp", priority: "exploratory" };
  assert.equal(evaluateQueueHealth(expRun, t0 + 500 * 60_000, cfg, { repoStrixInProgress: 2, rig3Free: true }).action, "wait");

  // Rule 9: Dead pool (>30 min queued with 0 strix jobs in_progress anywhere in repo) -> DEVLAB_POOL_DOWN fallback immediately!
  const dead = evaluateQueueHealth(perfRun, t0 + 35 * 60_000, cfg, { repoStrixInProgress: 0, rig3Free: true });
  assert.equal(dead.action, "start_fallback_and_race");
  assert.equal(dead.status, "DEVLAB_POOL_DOWN");
  assert.equal(dead.cancelDevlab, false);
  assert.equal(dead.fallbackTarget, "rig3");
  assert.equal(dead.notifySupervisor, true);

  // Already started on a runner -> never triggers fallback
  const started = evaluateQueueHealth({ ...baseRun, status: "in_progress", runnerName: "X2-LA03-S04-D01" }, t0 + 180 * 60_000, cfg, { repoStrixInProgress: 0, rig3Free: true });
  assert.equal(started.action, "started");
});

test("queue strategy: critical-path race resolution, priority re-ordering, and learned p50/p90 queue routing", () => {
  // Rule 3: Race resolution
  assert.deepEqual(
    resolveCriticalPathRace({ state: "completed", finishedAtMs: 100 }, { state: "in_progress" }),
    { winner: "devlab", cancelTarget: "local" },
  );
  assert.deepEqual(
    resolveCriticalPathRace({ state: "queued" }, { state: "completed", finishedAtMs: 90 }),
    { winner: "local", cancelTarget: "devlab" },
  );
  assert.deepEqual(
    resolveCriticalPathRace({ state: "queued" }, { state: "in_progress" }),
    { winner: "none", cancelTarget: "none" },
  );

  // Rule 6: Re-prioritize cancels queued low-priority runs, NEVER cancels in_progress runs!
  const runs: DevlabRunRecord[] = [
    { batchId: "low-q1", workspace: "inkling2", prNumber: 1, prBranch: "exp/loom-distro-1", author: "example-user", priority: "exploratory", status: "queued", jobCount: 1, trials: [], createdAt: "2026-12-02T00:00:00Z" },
    { batchId: "perf-q2", workspace: "inkling2", prNumber: 2, prBranch: "exp/loom-distro-2", author: "example-user", priority: "perf", status: "queued", jobCount: 1, trials: [], createdAt: "2026-12-02T00:01:00Z" },
    { batchId: "low-run", workspace: "inkling2", prNumber: 3, prBranch: "exp/loom-distro-3", author: "example-user", priority: "exploratory", status: "in_progress", runnerName: "X2-01", jobCount: 1, trials: [], createdAt: "2026-12-02T00:00:00Z" },
    { batchId: "crit-q3", workspace: "inkling2", prNumber: 4, prBranch: "exp/loom-distro-4", author: "example-user", priority: "critical", status: "queued", jobCount: 1, trials: [], createdAt: "2026-12-02T00:02:00Z" },
  ];
  const rep = planReprioritize(runs, "critical");
  assert.deepEqual(rep.cancelBatchIds, ["low-q1", "perf-q2"]);
  assert.deepEqual(rep.redispatchBatchIds, ["low-q1", "perf-q2"]);
  assert.deepEqual(rep.untouchedInProgressIds, ["low-run"]);

  // Rule 8: Learn p50/p90 wait & route
  const samples = [10, 20, 22, 46, 75].map((w, i) => ({
    jobName: `j${i}`, priority: "perf" as const, dispatchedAt: "2026-12-02T21:00:00Z", waitMin: w, runMin: 12,
  }));
  const st = summarizeQueueWait(samples);
  assert.equal(st.waitP50Min, 22);
  assert.equal(st.waitP90Min, 75);
  const cfg = makeCfg();
  assert.equal(chooseBackendByQueue(samples, "critical", 15, cfg).route, "race_both");
  assert.equal(chooseBackendByQueue(samples, "perf", 10, cfg).route, "local_or_rig3");
  assert.equal(chooseBackendByQueue(samples, "perf", 45, cfg).route, "devlab");
});

test("parseDevlabVerdict classifies degraded runner as INFRA_ERROR, failing gate/guard as rejected, and clean gain as kept", () => {
  const deg = parseDevlabVerdict(
    { runner: "X2-01", oldVsCardDriftPct: -12.4, metrics: { decode_tps: { metric: "decode_tps", baseline: 50, candidate: 52, deltaPct: 4.0, ciLowPct: 2.0 } } },
    { pass: true },
    { primaryMetric: "decode_tps" },
  );
  assert.equal(deg.verdict, "INFRA_ERROR");

  const gateFail = parseDevlabVerdict(
    { runner: "X2-01", metrics: { decode_tps: { metric: "decode_tps", baseline: 57, candidate: 60, deltaPct: 5.2, ciLowPct: 3.1 } } },
    { pass: true, determinismPass: false },
    { primaryMetric: "decode_tps" },
  );
  assert.equal(gateFail.verdict, "rejected");

  const guardReg = parseDevlabVerdict(
    {
      runner: "X2-01",
      metrics: {
        decode_tps: { metric: "decode_tps", baseline: 57, candidate: 60, deltaPct: 5.2, ciLowPct: 3.1 },
        decode_32k: { metric: "decode_32k", baseline: 45, candidate: 43, deltaPct: -4.4 },
      },
    },
    { pass: true, determinismPass: true, pairsPass: true },
    { primaryMetric: "decode_tps", guardMetrics: ["decode_32k"], guardMaxDropPct: 2.0 },
  );
  assert.equal(guardReg.verdict, "rejected");

  const kept = parseDevlabVerdict(
    {
      runner: "X2-01",
      textmatchStagingPass: true,
      metrics: {
        decode_tps: { metric: "decode_tps", baseline: 57, candidate: 60, deltaPct: 5.2, ciLowPct: 3.1 },
        decode_32k: { metric: "decode_32k", baseline: 45, candidate: 45.2, deltaPct: 0.44 },
      },
    },
    { pass: true, determinismPass: true, pairsPass: true },
    { primaryMetric: "decode_tps", guardMetrics: ["decode_32k"], guardMaxDropPct: 2.0 },
  );
  assert.equal(kept.verdict, "kept");
});

test("mandatory cleanup: shouldCleanupPr strictly enforces ownership + completion + ingestion, and planBranchCleanup preserves champions only", () => {
  const runRec: DevlabRunRecord = {
    batchId: "b9",
    workspace: "inkling2",
    prNumber: 1850,
    prBranch: "exp/loom-distro-inkling2-b9",
    author: "example-user",
    status: "completed",
    jobCount: 2,
    createdAt: "2026-12-02T00:00:00Z",
    ingestedAt: "2026-12-02T01:00:00Z",
    trials: [
      { trial: "t270", candidateRepo: "example-user/inkling2-loom-candidates", candidateBranch: "exp-t270", verdict: "rejected" },
      { trial: "t271", candidateRepo: "example-user/inkling2-loom-candidates", candidateBranch: "exp-t271", verdict: "kept" },
    ],
  };

  // Own PR, finished, ingested -> allowed
  assert.equal(
    shouldCleanupPr({ number: 1850, authorLogin: "example-user", headRefName: "exp/loom-distro-inkling2-b9", state: "OPEN", allJobsCompleted: true }, runRec, "example-user", "exp/loom-distro-").allowed,
    true,
  );
  // Jeremy's PR or manually opened PR (e.g. #1811) -> REFUSED
  assert.equal(
    shouldCleanupPr({ number: 1850, authorLogin: "jeremy", headRefName: "exp/loom-distro-inkling2-b9", state: "OPEN", allJobsCompleted: true }, runRec, "example-user", "exp/loom-distro-").allowed,
    false,
  );
  assert.equal(
    shouldCleanupPr({ number: 1811, authorLogin: "example-user", headRefName: "exp/inkling-swa2048-ab", state: "OPEN", allJobsCompleted: true }, runRec, "example-user", "exp/loom-distro-").allowed,
    false,
  );
  // Unfinished jobs or not yet ingested -> REFUSED
  assert.equal(
    shouldCleanupPr({ number: 1850, authorLogin: "example-user", headRefName: "exp/loom-distro-inkling2-b9", state: "OPEN", allJobsCompleted: false }, runRec, "example-user", "exp/loom-distro-").allowed,
    false,
  );
  assert.equal(
    shouldCleanupPr({ number: 1850, authorLogin: "example-user", headRefName: "exp/loom-distro-inkling2-b9", state: "OPEN", allJobsCompleted: true }, { ...runRec, ingestedAt: undefined }, "example-user", "exp/loom-distro-").allowed,
    false,
  );

  // Branch cleanup: deletes ONLY terminal rejected/INFRA exp-* branches; preserves champions, TRADE, PASS_TO_RIG3, rescreen/rebuild, base-*, and active/queued refs!
  const runWithProtected: DevlabRunRecord = {
    ...runRec,
    trials: [
      ...runRec.trials,
      { trial: "b7base", candidateRepo: "example-user/inkling2-loom-candidates", candidateBranch: "base-inkling2-b7", verdict: "rejected" },
      { trial: "t272", candidateRepo: "example-user/inkling2-loom-candidates", candidateBranch: "exp-t272-queued", verdict: "rejected" },
      { trial: "t273", candidateRepo: "example-user/inkling2-loom-candidates", candidateBranch: "exp-t273-trade", verdict: "TRADE" },
      { trial: "t274", candidateRepo: "example-user/inkling2-loom-candidates", candidateBranch: "exp-t274-pass", verdict: "PASS_TO_RIG3" },
      { trial: "t275", candidateRepo: "example-user/inkling2-loom-candidates", candidateBranch: "exp-t275-rescreen", verdict: "rescreen" },
    ],
  };
  const plan = planBranchCleanup(
    runWithProtected,
    ["exp-t271"],
    "loom-fun/unsloth-Inkling-2-Mini-loom",
    ["exp-t272-queued"],
  );
  assert.deepEqual(plan.keptBranches.sort(), ["base-inkling2-b7", "exp-t271", "exp-t272-queued", "exp-t273-trade", "exp-t274-pass", "exp-t275-rescreen"]);
  assert.deepEqual(plan.deleteBranches.map((x) => x.branch), ["exp-t270"]);
});

test("devlab-push-candidate.py enforces zero weights, small size, exp- branch, and real-repo refusal in --dry-run", () => {
  const script = path.resolve(import.meta.dirname, "..", "scripts", "devlab-push-candidate.py");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-cand-push-"));
  try {
    const pkg = path.join(dir, "pkg");
    fs.mkdirSync(path.join(pkg, "program"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "program", "llm.loom"), "kernel.def @k() {}");
    fs.writeFileSync(path.join(pkg, "model.json"), JSON.stringify({ schema_version: 1 }));

    const out = JSON.parse(
      execFileSync("python3", [script, "push", "--pkg", pkg, "--repo", "example-user/inkling2-loom-candidates", "--branch", "exp-t270", "--dry-run"], { encoding: "utf8" }),
    );
    assert.equal(out.dry_run, true);
    assert.equal(out.branch, "exp-t270");
    assert.ok(out.programs_sha256.length === 64);

    // Refuses real repo
    assert.throws(() =>
      execFileSync("python3", [script, "push", "--pkg", pkg, "--repo", "loom-fun/unsloth-Inkling-2-Mini-loom", "--branch", "exp-t270", "--dry-run"], { stdio: "pipe" }),
    );
    // Refuses non-exp- branch on delete-branch
    assert.throws(() =>
      execFileSync("python3", [script, "delete-branch", "--repo", "example-user/inkling2-loom-candidates", "--branch", "main", "--dry-run"], { stdio: "pipe" }),
    );
    // Refuses .gguf weight file accidentally placed in program/
    fs.writeFileSync(path.join(pkg, "program", "leak.gguf"), "nope");
    assert.throws(() =>
      execFileSync("python3", [script, "push", "--pkg", pkg, "--repo", "example-user/inkling2-loom-candidates", "--branch", "exp-t270", "--dry-run"], { stdio: "pipe" }),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
