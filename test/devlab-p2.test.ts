import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { loadConfig } from "../lib/config.ts";
import {
  assertHfCardsReachable,
  assertWorkflowExpExists,
  buildDevlabPerfScreenBatchSpec,
  chooseBackendByQueue,
  effectiveDevlabCaps,
  evaluateDevlabPerfScreen,
  planBranchCleanup,
  summarizeQueueWaitByPtHour,
} from "../lib/devlab.ts";
import {
  appendQueueSample,
  extractStrixWaitSamples,
  loadDevlabRuns,
  loadWaitStats,
  planBatchCleanup,
  reconcileDevlabRuns,
  saveWaitStats,
  upsertDevlabRun,
} from "../lib/devlabstore.ts";
import type { DevlabRunRecord } from "../lib/devlab.ts";

function makeTempWs() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-devlab-p2-"));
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
        skillsGithubRepo: "loom-fun/loom-skills",
        branchPrefix: "exp/loom-distro-",
        maxRunningJobs: 4,
        maxQueuedJobs: 6,
        pickupDeadlineMin: { critical: 45, perf: 130, exploratory: null },
        poolDownMin: 30,
        autoCleanup: true,
      },
    }),
  );
  return dir;
}

test("devlabstore: atomic upsert, queue sample persistence, and reconcileDevlabRuns handles start / timeout / pool-down / crash-recovery cleanup", () => {
  const ws = makeTempWs();
  try {
    const cfg = loadConfig(ws);
    const t0 = Date.parse("2026-12-02T20:00:00Z");

    const recQueued: DevlabRunRecord = {
      batchId: "b-timeout", workspace: "inkling2", prNumber: 1851, prBranch: "exp/loom-distro-b-timeout",
      runId: 1001, author: "example-user", priority: "critical", jobKind: "timing-free", status: "queued",
      jobCount: 1, createdAt: "2026-12-02T20:00:00Z",
      trials: [{ trial: "t1", candidateRepo: "example-user/inkling2-loom-candidates", candidateBranch: "exp-t1" }],
    };
    const recIngested: DevlabRunRecord = {
      batchId: "b-cleanup", workspace: "inkling2", prNumber: 1852, prBranch: "exp/loom-distro-b-cleanup",
      runId: 1002, author: "example-user", priority: "perf", jobKind: "timed-ab", status: "completed",
      jobCount: 2, createdAt: "2026-12-02T19:00:00Z", ingestedAt: "2026-12-02T20:30:00Z",
      trials: [
        { trial: "t2", candidateRepo: "example-user/inkling2-loom-candidates", candidateBranch: "exp-t2", verdict: "rejected" },
        { trial: "t3", candidateRepo: "example-user/inkling2-loom-candidates", candidateBranch: "exp-t3", verdict: "kept" },
      ],
    };

    upsertDevlabRun(cfg.stateDir, recQueued);
    upsertDevlabRun(cfg.stateDir, recIngested);
    appendQueueSample(cfg.stateDir, "b-cleanup", {
      jobName: "sab-t2", priority: "perf", dispatchedAt: "2026-12-02T19:00:00Z", waitMin: 22, runMin: 14,
    });
    const loaded = loadDevlabRuns(cfg.stateDir);
    assert.equal(loaded.length, 2);
    assert.equal(loaded[1].queueSamples?.length, 1);

    // Reconcile at t0 + 65m: b-timeout hits QUEUE_TIMEOUT -> fallback local; b-cleanup triggers mandatory cleanup!
    const live = new Map([
      [1001, { runId: 1001, status: "queued" }],
      [1002, {
        runId: 1002, status: "completed", conclusion: "success",
        pr: { number: 1852, authorLogin: "example-user", headRefName: "exp/loom-distro-b-cleanup", state: "OPEN", allJobsCompleted: true },
      }],
    ]);
    const acts = reconcileDevlabRuns(cfg.devlab, loaded, live, {
      nowMs: t0 + 65 * 60_000,
      authUser: "example-user",
      repoStrixInProgress: 2,
      rig3Free: true,
      activeChampionBranches: ["exp-t3"],
    });
    const a1 = acts.find((a) => a.batchId === "b-timeout")!;
    assert.equal(a1.action, "start_fallback_and_race");
    assert.equal(a1.status, "FALLBACK_RACING");
    assert.equal(a1.cancelDevlab, false);
    assert.equal(a1.fallbackTarget, "local");

    const a2 = acts.find((a) => a.batchId === "b-cleanup")!;
    assert.equal(a2.action, "cleanup");
    assert.equal(a2.cleanup?.closePr?.prNumber, 1852);
    assert.deepEqual(a2.cleanup?.deleteBranches.map((b) => b.branch), ["exp-t2"]);
    assert.deepEqual(a2.cleanup?.keptBranches, ["exp-t3"]);

    // planBranchCleanup skips immutable 40-char commit SHAs safely instead of throwing!
    const shaPlan = planBranchCleanup({
      ...recIngested,
      trials: [{ trial: "sha-trial", candidateRepo: "example-user/inkling2-loom-candidates", candidateBranch: "cd99c38bc10b5f1be3f75ba15885f0b75303bc97" }],
    }, [], "loom-fun/unsloth-Inkling-2-Mini-loom");
    assert.deepEqual(shaPlan.deleteBranches, []);

    // Verify ownership guard refuses closing someone else's PR in planBatchCleanup
    const foreign = planBatchCleanup(
      cfg.devlab,
      recIngested,
      { number: 1852, authorLogin: "jeremy", headRefName: "exp/loom-distro-b-cleanup", state: "OPEN", allJobsCompleted: true },
      "example-user",
      ["exp-t3"],
    );
    assert.equal(foreign.closePr, null);
    assert.match(foreign.skippedReason || "", /author jeremy/i);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("devlab-watch.mjs --dry-run and launch.mjs devlab status work cleanly offline", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const ws = makeTempWs();
  try {
    const cfg = loadConfig(ws);
    upsertDevlabRun(cfg.stateDir, {
      batchId: "b-dry", workspace: "inkling2", prNumber: 1815, prBranch: "exp/loom-distro-inkling2-dev-fix1",
      runId: 47011009807, author: "example-user", priority: "critical", jobKind: "timing-free", status: "queued",
      jobCount: 1, createdAt: "2026-12-03T01:22:00Z",
      trials: [{ trial: "dev-fix1", candidateRepo: "example-user/inkling2-loom-candidates", candidateBranch: "exp-dev-fix1" }],
    });

    const wOut = JSON.parse(
      execFileSync(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", path.join(root, "scripts", "devlab-watch.mjs"), ws, "--batch", "b-dry", "--dry-run", "--auth-user", "example-user"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(wOut.dryRun, true);
    assert.equal(wOut.pickupDeadlineMin, 45);
    assert.equal(wOut.poolDownMin, 30);

    const sOut = JSON.parse(
      execFileSync(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", path.join(root, "scripts", "launch.mjs"), "devlab", "status"],
        { cwd: ws, encoding: "utf8" },
      ),
    );
    assert.equal(sOut.queuedJobs, 1);
    assert.equal(sOut.maxRunningJobs, 4);
    assert.equal(sOut.maxQueuedJobs, 6);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("assertWorkflowExpExists fails fast if workflow EXP points to missing/invalid file and passes when valid", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-exp-check-"));
  try {
    const wfBad = "env:\n  EXP: .github/devlab/missing.json\n";
    assert.throws(() => assertWorkflowExpExists(wfBad, dir), /does not exist/i);

    fs.mkdirSync(path.join(dir, ".github", "devlab"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".github", "devlab", "ok.json"),
      JSON.stringify({ llamacpp: "b1394", jobs: [{ name: "j1", variants: [{ name: "staging", card: "a/b@exp-1" }], steps: ["gates:staging:full"] }] }),
    );
    const wfOk = "env:\n  EXP: ${{ inputs.experiment || '.github/devlab/ok.json' }}\n";
    const res = assertWorkflowExpExists(wfOk, dir);
    assert.equal(res.expPath, ".github/devlab/ok.json");
    assert.equal(res.jobs, 1);
    assert.equal(assertWorkflowExpExists("env:\n  EXP: .github/devlab/ok.json\n", dir).expPath, ".github/devlab/ok.json");

    // Gates step WITHOUT pinned llamacpp reference MUST be refused before push!
    fs.writeFileSync(
      path.join(dir, ".github", "devlab", "nol.json"),
      JSON.stringify({ jobs: [{ name: "j1", variants: [{ name: "staging", card: "a/b@exp-1" }], steps: ["gates:staging:full"] }] }),
    );
    assert.throws(() => assertWorkflowExpExists("env:\n  EXP: .github/devlab/nol.json\n", dir), /without a pinned llamacpp reference/i);

    // Pre-dispatch HF reachability guard: HEAD model.json must return 200 for both base and candidate!
    const okReach = assertHfCardsReachable(
      [
        "loom-fun/unsloth-Inkling-2-Mini-loom@2cc3427c939484c912608fcfe880d1a88bf85834",
        "example-user/inkling2-loom-candidates@9249e5eca449dd61edbf49453ceb64a4fc2e6801",
      ],
      () => 200,
    );
    assert.equal(okReach.checked.length, 2);
    assert.throws(
      () => assertHfCardsReachable(
        ["example-user/inkling2-loom-candidates@1158850f7858ab6b89b90909a9523835adc8aadd"],
        () => 404,
      ),
      /HTTP 404 != 200/,
    );

    // Invalid empty steps refused
    fs.writeFileSync(path.join(dir, ".github", "devlab", "bad.json"), JSON.stringify({ jobs: [{ name: "j1", variants: [], steps: [] }] }));
    assert.throws(() => assertWorkflowExpExists("env:\n  EXP: .github/devlab/bad.json\n", dir), /missing non-empty variants or steps/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("extractStrixWaitSamples filters non-skipped strix-halo jobs and saveWaitStats/loadWaitStats persist cleanly", () => {
  const ws = makeTempWs();
  try {
    const cfg = loadConfig(ws);
    const samples = extractStrixWaitSamples([
      { name: "variants", labels: ["ubuntu-24.04"], status: "completed", runner_name: "GitHub Actions 1", conclusion: "success", created_at: "2026-12-02T20:00:00Z", started_at: "2026-12-02T20:00:05Z" },
      { name: "skipped-gpu", labels: ["strix-halo"], status: "completed", runner_name: null, conclusion: "skipped", created_at: "2026-12-02T20:00:00Z", started_at: "2026-12-02T20:10:00Z" },
      // GitHub Actions trap: queued job has started_at == created_at and runner_name == "" -> MUST be excluded!
      { name: "still-queued", labels: ["strix-halo"], status: "queued", runner_name: "", conclusion: null, created_at: "2026-12-02T20:00:00Z", started_at: "2026-12-02T20:00:00Z" },
      { name: "cancelled-before-pickup", labels: ["strix-halo"], status: "completed", runner_name: "", conclusion: "cancelled", created_at: "2026-12-02T20:00:00Z", started_at: "2026-12-02T20:00:00Z" },
      { name: "sab-real", labels: ["strix-halo"], status: "completed", runner_name: "X2-LA03-S04-D01", conclusion: "success", created_at: "2026-12-02T20:00:00Z", started_at: "2026-12-02T20:46:00Z", completed_at: "2026-12-02T21:01:00Z" },
    ]);
    assert.equal(samples.length, 1);
    assert.equal(samples[0].jobName, "sab-real");
    assert.equal(samples[0].waitMin, 46);
    assert.equal(samples[0].runMin, 15);

    saveWaitStats(cfg.stateDir, samples, { source: "test" });
    const loaded = loadWaitStats(cfg.stateDir);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].waitMin, 46);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("D2 Phase 3: user-override 3-window PT caps (18/22 overnight, 8/10 morning, 3/4 rush, pool-2, courtesy backoff), PT-hour bucketing + deferrable flag, and 2-stage perf screen", () => {
  const ws = makeTempWs();
  try {
    const cfg = loadConfig(ws).devlab;
    // Overnight 20:00 PT (04:00Z): calibrated to observed ~9-runner Strix pool -> 8/12, ceiling 8
    const ov = effectiveDevlabCaps(cfg, Date.parse("2026-12-03T04:00:00Z"), 0);
    assert.equal(ov.window, "overnight");
    assert.equal(ov.maxRunningJobs, 8);
    assert.equal(ov.maxQueuedJobs, 12);
    assert.equal(ov.poolCeiling, 8);

    // Pool-minus-2 ceiling enforced when poolSize >= 10 (e.g. 22 -> ceiling 20)
    const clamped = effectiveDevlabCaps({ ...cfg, overnightCaps: { maxRunningJobs: 25, maxQueuedJobs: 25 }, poolSize: 22 }, Date.parse("2026-12-03T04:00:00Z"), 0);
    assert.equal(clamped.maxRunningJobs, 20);

    // Courtesy backoff by foreignStrixQueued count
    const ovBack = effectiveDevlabCaps(cfg, Date.parse("2026-12-03T04:00:00Z"), 3);
    assert.equal(ovBack.maxRunningJobs, 5);
    assert.equal(ovBack.maxQueuedJobs, 9);

    // Morning 09:00 PT (17:00Z): 6/8
    const morn = effectiveDevlabCaps(cfg, Date.parse("2026-12-02T17:00:00Z"), 0);
    assert.equal(morn.window, "morning");
    assert.equal(morn.maxRunningJobs, 6);
    assert.equal(morn.maxQueuedJobs, 8);

    // Rush 15:00 PT (23:00Z): 3/4; 2 foreign queued -> 1/2
    const rush = effectiveDevlabCaps(cfg, Date.parse("2026-12-02T23:00:00Z"), 0);
    assert.equal(rush.window, "rush");
    assert.equal(rush.maxRunningJobs, 3);
    assert.equal(rush.maxQueuedJobs, 4);
    const rushBack = effectiveDevlabCaps(cfg, Date.parse("2026-12-02T23:00:00Z"), 2);
    assert.equal(rushBack.maxRunningJobs, 1);
    assert.equal(rushBack.maxQueuedJobs, 2);

    // PT-hour bucketing + deferrable flag
    const rushSamples = [
      { dispatchedAt: "2026-12-02T22:05:00Z", waitMin: 18, runMin: 15, timeOfDayPt: 14 },
      { dispatchedAt: "2026-12-02T22:10:00Z", waitMin: 22, runMin: 14, timeOfDayPt: 14 },
      { dispatchedAt: "2026-12-02T22:15:00Z", waitMin: 46, runMin: 16, timeOfDayPt: 14 },
      { dispatchedAt: "2026-12-02T22:20:00Z", waitMin: 55, runMin: 15, timeOfDayPt: 14 },
      { dispatchedAt: "2026-12-02T22:25:00Z", waitMin: 75, runMin: 18, timeOfDayPt: 14 },
    ];
    const offSamples = [
      { dispatchedAt: "2026-12-02T16:05:00Z", waitMin: 0, runMin: 14, timeOfDayPt: 8 },
      { dispatchedAt: "2026-12-02T16:10:00Z", waitMin: 0, runMin: 15, timeOfDayPt: 8 },
      { dispatchedAt: "2026-12-02T16:15:00Z", waitMin: 1, runMin: 15, timeOfDayPt: 8 },
      { dispatchedAt: "2026-12-02T16:20:00Z", waitMin: 0, runMin: 13, timeOfDayPt: 8 },
      { dispatchedAt: "2026-12-02T16:25:00Z", waitMin: 2, runMin: 16, timeOfDayPt: 8 },
    ];
    const all = [...rushSamples, ...offSamples];
    const ptB = summarizeQueueWaitByPtHour(all);
    assert.equal(ptB.afternoonRush.waitP50Min, 46);
    assert.equal(ptB.offPeak.waitP50Min, 0);

    const rushNow = Date.parse("2026-12-02T22:00:00Z"); // 14:00 PT
    const mornNow = Date.parse("2026-12-02T16:00:00Z"); // 08:00 PT
    // Critical ALWAYS dispatches immediately even with deferrable=true during rush
    assert.equal(chooseBackendByQueue(all, "critical", 12, cfg, { nowMs: rushNow, deferrable: true }).route, "race_both");
    // Deferrable perf during 12:00-17:00 PT defers to 17:30 PT (01:30Z next day)
    const def = chooseBackendByQueue(all, "perf", 30, cfg, { nowMs: rushNow, deferrable: true });
    assert.equal(def.route, "defer_until_offpeak");
    assert.equal(def.deferUntilIso, "2026-12-03T01:30:00.000Z");
    // Deferrable perf before 12:00 PT dispatches immediately to DevLab using off-peak 0m bucket
    const fast = chooseBackendByQueue(all, "perf", 12, cfg, { nowMs: mornNow, deferrable: true });
    assert.equal(fast.route, "devlab");
    assert.equal(fast.bucketUsed, "pt_hour");

    // Stage-1 Perf Screen evaluator & bundled <=3-candidate PR builder
    assert.equal(
      evaluateDevlabPerfScreen({
        dec: { deltaPct: 0.3, ciLowPct: -0.1, ciHighPct: 0.7 },
        pf32k: { deltaPct: 1.85, ciLowPct: 1.61, ciHighPct: 2.10 },
      }).decision,
      "PASS_TO_RIG3",
    );
    assert.equal(
      evaluateDevlabPerfScreen({
        pf32k: { deltaPct: 2.0, ciLowPct: 1.5, ciHighPct: 2.5 },
        dec: { deltaPct: -2.5, ciLowPct: -3.0, ciHighPct: -2.1 },
      }).decision,
      "TRADE",
    );
    assert.equal(
      evaluateDevlabPerfScreen({
        pf32k: { deltaPct: 1.2, ciLowPct: 0.5, ciHighPct: 1.9 },
        dec: { deltaPct: -2.5, ciLowPct: -3.0, ciHighPct: -2.1 },
      }).decision,
      "REJECT",
    );
    const spec = buildDevlabPerfScreenBatchSpec({
      baseCard: "example-user/inkling2-loom-candidates@1158850f7858ab6b89b90909a9523835adc8aadd",
      sdk: "0.3.0",
      candidates: [
        { name: "c1", card: "example-user/inkling2-loom-candidates@0f86062e0a2f1111111111111111111111111111" },
        { name: "c2", card: "example-user/inkling2-loom-candidates@c59717992a902222222222222222222222222222" },
        { name: "c3", card: "example-user/inkling2-loom-candidates@004e84f1e0353333333333333333333333333333" },
      ],
    });
    assert.equal(spec.jobs.length, 3);
    assert.throws(() => buildDevlabPerfScreenBatchSpec({
      baseCard: "example-user/inkling2-loom-candidates@1158850f7858ab6b89b90909a9523835adc8aadd",
      sdk: "0.3.0",
      candidates: [
        { name: "a", card: "x/y@1111111111111111111111111111111111111111" },
        { name: "b", card: "x/y@2222222222222222222222222222222222222222" },
        { name: "c", card: "x/y@3333333333333333333333333333333333333333" },
        { name: "d", card: "x/y@4444444444444444444444444444444444444444" },
      ],
    }), /1\.\.3 candidates/);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
