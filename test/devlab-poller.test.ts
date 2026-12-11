import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { loadConfig } from "../lib/config.ts";
import { assertImmutableShaPin, buildDevlabPerfScreenBatchSpec, DEVLAB_AA_NOISE_FLOOR_PCT, evaluateDevlabPerfScreen, patchQwen4ModelIdScripts, patchVisionTallConstrainedPrompt } from "../lib/devlab.ts";
import { GithubCallBudget, isGithubRateLimitError, parseRateLimitResetSec } from "../lib/devlabratelimit.ts";
import { computeE7BySource, findOrphanOpenPrs, planRefillBatches, renderOvernightReport } from "../lib/devlabcampaign.ts";
import { fleetConfigRaw, tmp, writeFleetConfig } from "./helpers.ts";

const FLEET_LANES = loadConfig((() => { const d = tmp("loom-poller-ws-"); writeFleetConfig(d); return d; })()).devlab.lanes;

const SHA_BASE = "1158850f7858ab6b89b90909a9523835adc8aadd";
const SHA_C1 = "0f86062e0a2f1111111111111111111111111111";
const SHA_C2 = "c59717992a902222222222222222222222222222";

test("GithubCallBudget enforces 1500/hr budget and sleeps cleanly until X-RateLimit-Reset on HTTP 403", () => {
  const b = new GithubCallBudget(100);
  const t0 = 1_796_265_000_000;
  assert.equal(b.check(1, t0).allowed, true);
  b.record(100, t0);
  const over = b.check(1, t0 + 5_000);
  assert.equal(over.allowed, false);
  assert.ok(over.sleepMs > 3_500_000);

  // HTTP 403 detection + X-RateLimit-Reset parsing
  assert.equal(isGithubRateLimitError("HTTP 403: API rate limit exceeded for user ID 49292654"), true);
  assert.equal(isGithubRateLimitError("You have exceeded a secondary rate limit"), true);
  assert.equal(isGithubRateLimitError("HTTP 500: internal server error"), false);
  assert.equal(parseRateLimitResetSec('{"resources":{"core":{"reset":1796266051}}}'), 1796266051);
  assert.equal(parseRateLimitResetSec("X-RateLimit-Reset: 1796266051\n"), 1796266051);

  const b2 = new GithubCallBudget(1500);
  const waitMs = b2.noteRateLimitReset(1796266051, 5_000, 1796266000_000);
  assert.equal(waitMs, 56_000);
  const chk = b2.check(1, 1796266010_000);
  assert.equal(chk.allowed, false);
  assert.equal(chk.sleepMs, 46_000);
  // After reset + 5s, resumes cleanly!
  assert.equal(b2.check(1, 1796266060_000).allowed, true);
});

test("immutable 40-char SHA pinning and seeded PR #1813 A/A noise bands in Stage-1 perf screen", () => {
  assert.throws(() => assertImmutableShaPin("loom-fun/unsloth-Inkling-2-Mini-loom@main", "base"), /40-char hex SHA/);
  assert.throws(() => assertImmutableShaPin("example-user/inkling2-loom-candidates@exp-perf-b1", "candidate"), /40-char hex SHA/);
  assert.doesNotThrow(() => assertImmutableShaPin(`example-user/inkling2-loom-candidates@${SHA_BASE}`, "base"));

  assert.equal(DEVLAB_AA_NOISE_FLOOR_PCT.decode, 0.35);
  assert.equal(DEVLAB_AA_NOISE_FLOOR_PCT.decode_2k, 3.57);
  assert.equal(DEVLAB_AA_NOISE_FLOOR_PCT.decode_32k, 2.07);

  // Observed A/A decode_2k max=3.57% -> band=5.4% & between-job CI inflation rejects +3.57% A/A artifact, while genuine pf32k +2.5% passes!
  assert.equal(
    evaluateDevlabPerfScreen({ decode_2k: { deltaPct: 3.57, ciLowPct: 3.50, ciHighPct: 4.30 } }).decision,
    "REJECT",
  );
  assert.equal(
    evaluateDevlabPerfScreen({ pf32k: { deltaPct: 2.5, ciLowPct: 1.5, ciHighPct: 3.5 } }).decision,
    "PASS_TO_RIG3",
  );

  // buildDevlabPerfScreenBatchSpec enforces 40-char SHAs on BOTH base AND candidates
  const spec = buildDevlabPerfScreenBatchSpec({
    baseCard: `example-user/inkling2-loom-candidates@${SHA_BASE}`,
    sdk: "0.3.0",
    candidates: [
      { name: "c1", card: `example-user/inkling2-loom-candidates@${SHA_C1}` },
      { name: "c2", card: `example-user/inkling2-loom-candidates@${SHA_C2}` },
    ],
  });
  assert.equal(spec.jobs.length, 2);
  assert.equal((spec.jobs[0] as any).paired_seeds, true);
  assert.equal((spec.jobs[0] as any).pool_backing, "fixed");
  assert.deepEqual((spec.jobs[0] as any).serve_args, ["--pool_backing=fixed"]);
  assert.equal((spec.jobs[0] as any).steps.length, 18); // 2 warm-up + 6 short + 6 long + 4 c4!
});

test("symmetric fair-share counts multi-job PRs (JOBS, not runs), caps 4+4 overnight / 3+3 morning / P0-only rush, and holds back the shared lane when dominating", () => {
  const cfg = {
    lanes: FLEET_LANES,
    poolSize: 9,
    overnightCaps: { maxRunningJobs: 8, maxQueuedJobs: 12 },
    morningCaps: { maxRunningJobs: 6, maxQueuedJobs: 8 },
    rushCaps: { maxRunningJobs: 3, maxQueuedJobs: 4 },
    maxJobsPerPr: 3,
  };
  const overnightMs = Date.parse("2026-12-03T06:00:00Z"); // 22:00 PT (overnight)
  const morningMs = Date.parse("2026-12-03T17:00:00Z");   // 09:00 PT (morning)
  const rushMs = Date.parse("2026-12-03T22:00:00Z");      // 14:00 PT (rush)

  // Scenario A: shared beta has 2 multi-job PRs totaling 5 live running jobs (2+3), primary alpha has 0 running + 2 queued CAL jobs + pending P1!
  // MUST hold back ALL new beta P1 dispatch and give remaining slots strictly to alpha!
  const activeQwenHeavy: any[] = [
    { batchId: "q-pr1", workspace: "beta", status: "in_progress", jobCount: 2, liveRunningJobs: 2, liveQueuedJobs: 0, trials: [] },
    { batchId: "q-pr2", workspace: "beta", status: "in_progress", jobCount: 3, liveRunningJobs: 3, liveQueuedJobs: 0, trials: [] },
    { batchId: "ink-aa", workspace: "alpha", status: "queued", jobCount: 2, liveRunningJobs: 0, liveQueuedJobs: 2, trials: [] },
  ];
  const pendingBoth: any[] = [
    { id: "q-p1-a", lane: "beta", jobClass: "P1", label: "q-a" },
    { id: "q-p1-b", lane: "beta", jobClass: "P1", label: "q-b" },
    { id: "i-p1-a", lane: "alpha", jobClass: "P1", label: "i-a" },
    { id: "i-p1-b", lane: "alpha", jobClass: "P1", label: "i-b" },
    { id: "i-p1-c", lane: "alpha", jobClass: "P1", label: "i-c" },
  ];
  const planA = planRefillBatches(cfg, activeQwenHeavy, pendingBoth, overnightMs);
  const pickedQ = planA.batches.filter((b) => b.lane === "beta").flatMap((b) => b.items);
  const pickedI = planA.batches.filter((b) => b.lane === "alpha").flatMap((b) => b.items);
  assert.equal(pickedQ.length, 0, "beta MUST be held back while dominating 5/8 jobs and alpha has 0 running");
  assert.equal(pickedI.length, 2, "alpha had 2 queued -> fills exactly 2 more to reach halfCap=4");

  // Scenario B: Clean overnight empty fleet with 6 alpha + 6 beta pending -> exact 4+4 split!
  const sixEach: any[] = [
    ...Array.from({ length: 6 }, (_, i) => ({ id: `i-${i}`, lane: "alpha", jobClass: "P1" })),
    ...Array.from({ length: 6 }, (_, i) => ({ id: `q-${i}`, lane: "beta", jobClass: "P1" })),
  ];
  const planB = planRefillBatches(cfg, [], sixEach, overnightMs);
  assert.equal(planB.batches.filter((b) => b.lane === "alpha").flatMap((b) => b.items).length, 4);
  assert.equal(planB.batches.filter((b) => b.lane === "beta").flatMap((b) => b.items).length, 4);

  // Scenario C: Morning empty fleet -> exact 3+3 split!
  const planC = planRefillBatches(cfg, [], sixEach, morningMs);
  assert.equal(planC.batches.filter((b) => b.lane === "alpha").flatMap((b) => b.items).length, 3);
  assert.equal(planC.batches.filter((b) => b.lane === "beta").flatMap((b) => b.items).length, 3);

  // Scenario D: Rush -> P0 ONLY for both lanes (all P1 deferred!)
  const planD = planRefillBatches(cfg, [], [
    { id: "i-p0", lane: "alpha", jobClass: "P0" },
    { id: "i-p1", lane: "alpha", jobClass: "P1" },
    { id: "q-p1", lane: "beta", jobClass: "P1" },
  ], rushMs);
  assert.deepEqual(planD.batches.flatMap((b) => b.items.map((x) => x.id)), ["i-p0"]);
});

test("Always-Full refill planner (P0 > P1 > P2 > P3, window rules, <=3/PR) and E7 morning report by source", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-campaign-"));
  try {
    fs.writeFileSync(path.join(dir, "loom-distro.json"), JSON.stringify(fleetConfigRaw(dir)));
    const cfg = loadConfig(dir).devlab;
    const pending = [
      { id: "p2-1", jobClass: "P2" as const, source: "sweep" as const },
      { id: "p1-1", jobClass: "P1" as const, source: "own" as const },
      { id: "p1-2", jobClass: "P1" as const, source: "lead" as const },
      { id: "p1-3", jobClass: "P1" as const, source: "own" as const },
      { id: "p1-4", jobClass: "P1" as const, source: "lead" as const },
      { id: "p0-1", jobClass: "P0" as const },
    ];
    // Rush window (14:00 PT = 22:00Z): ONLY P0 dispatched; P1/P2 deferred!
    const rush = planRefillBatches(cfg, [], pending, Date.parse("2026-12-02T22:00:00Z"), 0);
    assert.equal(rush.window, "rush");
    assert.equal(rush.batches.length, 1);
    assert.equal(rush.batches[0].jobClass, "P0");
    assert.equal(rush.deferredIds.length, 5);

    // Overnight window (20:00 PT = 04:00Z): P0 -> CAL -> P1 packed <=3/PR (3 + 1) -> P2!
    const pendingWithCal = [
      ...pending,
      { id: "cal-1", jobClass: "CAL" as const, source: "own" as const },
    ];
    const ov = planRefillBatches(cfg, [], pendingWithCal, Date.parse("2026-12-03T04:00:00Z"), 0);
    assert.equal(ov.window, "overnight");
    assert.equal(ov.caps.maxRunningJobs, 8);
    assert.equal(ov.caps.maxQueuedJobs, 12);
    assert.deepEqual(ov.batches.map((b) => [b.jobClass, b.items.length]), [["P0", 1], ["CAL", 1], ["P1", 3], ["P1", 1], ["P2", 1]]);

    // E7 morning report by candidate source (own / lead / sweep)
    const e7 = computeE7BySource([
      { source: "own", screenPassed: true, rig3Confirmed: true, kept: true, devlabHours: 2.0, rig3Hours: 0.5 },
      { source: "lead", screenPassed: true, rig3Confirmed: false, kept: false, devlabHours: 1.0, rig3Hours: 0.25 },
      { source: "sweep", screenPassed: false, rig3Confirmed: false, kept: false, devlabHours: 2.0, rig3Hours: 0 },
    ]);
    const own = e7.find((r) => r.source === "own")!;
    assert.equal(own.passersPerDevlabHr, 0.5);
    assert.equal(own.keptPerRig3Hr, 2.0);
    const md = renderOvernightReport({
      generatedAtIso: "2026-12-03T15:00:00Z", windowLabel: "overnight", capsSummary: "18/22",
      jobsSent: 12, jobsFinished: 10, waitP50Min: 0, waitP90Min: 4, apiCallsUsedLastHour: 18, apiBudgetPerHour: 1500,
      records: [{ source: "own", screenPassed: true, rig3Confirmed: true, kept: true, devlabHours: 2, rig3Hours: 0.5 }],
    });
    assert.match(md, /E7 Self-Discovery vs Lead-Fed Breakdown/);
    assert.match(md, /\| `own` \|/);

    // Fair-share reservation test: alpha P0 stays first; shared beta reserves 2/8 overnight, 1/6 morning, 0 rush + round-robin!
    const fairPending = [
      { id: "ink-p0", jobClass: "P0" as const, source: "own" as const, lane: "alpha", label: "ink-p0-gate" },
      { id: "ink-1", jobClass: "P1" as const, source: "own" as const, lane: "alpha", label: "ink-p1-1" },
      { id: "ink-2", jobClass: "P1" as const, source: "own" as const, lane: "alpha", label: "ink-p1-2" },
      { id: "q-low", jobClass: "P1" as const, source: "own" as const, lane: "beta", label: "decshort-w1" },
      { id: "q-prof", jobClass: "P1" as const, source: "own" as const, lane: "beta", label: "base-profile", kind: "profile" },
      { id: "q-aa1", jobClass: "P1" as const, source: "own" as const, lane: "beta", label: "beta-aa-cal-1" },
      { id: "q-gate", jobClass: "P1" as const, source: "own" as const, lane: "beta", label: "default-sampling-gates", kind: "gates" },
    ];
    const ovFair = planRefillBatches(cfg, [], fairPending, Date.parse("2026-12-03T04:00:00Z"), 0);
    assert.equal(ovFair.sharedReservedSlots, 2);
    const flatIds = ovFair.batches.flatMap((b) => b.items.map((i) => i.id));
    assert.equal(flatIds[0], "ink-p0");
    assert.equal(flatIds[1], "q-prof"); // labelRank base-profile (30) first!
    assert.equal(flatIds[2], "q-aa1");  // beta-aa-cal (25) second!

    const mornFair = planRefillBatches(cfg, [], fairPending, Date.parse("2026-12-02T17:00:00Z"), 0);
    assert.equal(mornFair.sharedReservedSlots, 1);
    const rushFair = planRefillBatches(cfg, [], fairPending, Date.parse("2026-12-02T22:00:00Z"), 0);
    assert.equal(rushFair.sharedReservedSlots, 0);
    assert.deepEqual(rushFair.batches.flatMap((b) => b.items.map((i) => i.id)), ["ink-p0"]);

    // Hold-back rule: when a beta run is queued on GitHub with 0 running jobs, hold back alpha P1/P2 (alpha P0 still allowed!)
    const qQueuedRun = [{
      batchId: "q-queued", workspace: "beta", prNumber: 1860, prBranch: "exp/q", author: "example-user",
      status: "queued" as const, jobCount: 2, liveRunningJobs: 0, liveQueuedJobs: 2, trials: [], createdAt: "2026-12-03T05:50:00Z",
    }];
    const held = planRefillBatches(cfg, qQueuedRun, fairPending, Date.parse("2026-12-03T06:00:00Z"), 0);
    const heldIds = held.batches.flatMap((b) => b.items.map((i) => i.id));
    assert.ok(heldIds.includes("ink-p0"), "alpha P0 still allowed");
    assert.ok(!heldIds.includes("ink-1"), "alpha P1 held back while beta queued with 0 running!");
    assert.ok(!heldIds.includes("ink-2"), "alpha P1 held back while beta queued with 0 running!");

    // Orphan open-PR detector: flags any exp/loom-distro-* PR >= 30m old with 0 workflow runs!
    const nowOrph = Date.parse("2026-12-03T19:30:00Z");
    const orphans = findOrphanOpenPrs([
      { number: 1896, headRefName: "exp/loom-distro-auto-beta-p1-a", title: "beta P1 abba", createdAt: "2026-12-03T13:44:08Z", mergeable: "CONFLICTING", mergeStateStatus: "DIRTY", runCount: 0 },
      { number: 1920, headRefName: "exp/loom-distro-auto-beta-p1-b", title: "beta P1 fresh", createdAt: "2026-12-03T19:15:00Z", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", runCount: 0 },
      { number: 1921, headRefName: "exp/loom-distro-auto-beta-p1-c", title: "beta P1 running", createdAt: "2026-12-03T18:00:00Z", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", runCount: 1 },
      { number: 1930, headRefName: "exp/loom-distro-auto-p0-x", title: "nightly gates", createdAt: "2026-12-03T13:00:00Z", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", runCount: 0 },
    ], nowOrph, 30, FLEET_LANES);
    assert.equal(orphans.length, 2);
    assert.equal(orphans[0].number, 1896);
    assert.equal(orphans[0].lane, "beta");
    assert.equal(orphans[1].lane, "alpha", "a PR naming no lane belongs to the first primary lane");
    assert.match(orphans[0].reason, /ORPHAN_NO_RUN_30M.*CONFLICTING/);

    // patchQwen4ModelIdScripts: patches BOTH bench_common.py (Package.model_id) and _lib.sh so model.json model.id wins over stale llm_config.json model_id!
    const fakeWt = path.join(dir, "fake-skills");
    const scDir = path.join(fakeWt, "skills", "loom-benchmark", "scripts");
    fs.mkdirSync(scDir, { recursive: true });
    fs.writeFileSync(path.join(scDir, "bench_common.py"), 'import json, os\nclass Package:\n    def __init__(self, path):\n        self.cfg = json.load(open(os.path.join(path, "llm_config.json")))\n        self.model_id = self.cfg["model_id"]\n');
    fs.writeFileSync(path.join(scDir, "_lib.sh"), `model=$("$T" -c "import json;print(json.load(open('$pkg/llm_config.json'))['model_id'])")\n`);
    const patchRes = patchQwen4ModelIdScripts(fakeWt);
    assert.deepEqual(patchRes, { patchedBenchCommon: true, patchedLibSh: true });
    const fakePkg = path.join(dir, "qwen4-pkg");
    fs.mkdirSync(fakePkg, { recursive: true });
    fs.writeFileSync(path.join(fakePkg, "llm_config.json"), JSON.stringify({ model_id: "example-user-unsloth-Qwen4-35B-A3B-loom" }));
    fs.writeFileSync(path.join(fakePkg, "model.json"), JSON.stringify({ model: { id: "example-user-Qwen4-35B-A3B-loom" } }));
    const resolvedPy = execFileSync(
      "python3",
      ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(scDir)}); import bench_common; print(bench_common.Package(${JSON.stringify(fakePkg)}).model_id)`],
      { encoding: "utf8" },
    ).trim();
    assert.equal(resolvedPy, "example-user-Qwen4-35B-A3B-loom");

    // patchVisionTallConstrainedPrompt: constrains vision_golden.py "tall" prompt cleanly & idempotently!
    fs.writeFileSync(path.join(scDir, "vision_golden.py"), '    out["tall"] = (im, "List the colors of the circles from top to bottom.")\n');
    assert.deepEqual(patchVisionTallConstrainedPrompt(fakeWt), { patchedVisionTall: true });
    assert.match(fs.readFileSync(path.join(scDir, "vision_golden.py"), "utf8"), /Answer with only the color names, comma-separated\./);
    assert.deepEqual(patchVisionTallConstrainedPrompt(fakeWt), { patchedVisionTall: true });

  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
