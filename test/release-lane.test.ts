import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  auditLaneHealth,
  checkLocalGpuCleanForLane,
  createEmptyLaneStore,
  enqueueLaneCandidate,
  isPipelineControlDue,
  loadLaneStore,
  renderLaneStatusTable,
  routeLaneAlert,
  saveLaneStore,
  transitionCandidate,
} from "../lib/releaselane.ts";
import { loadConfig } from "../lib/config.ts";
import { tmp, writeFleetConfig } from "./helpers.ts";

const WS = tmp("loom-lane-ws-");
writeFleetConfig(WS);
const LANES = loadConfig(WS).releaseLanes;

test("release-lane: enforces valid transitions, refuses main & control HF push, detects crashed PIDs & SLA breaches, and renders one-screen status", () => {
  const store = createEmptyLaneStore();

  // 1. Hard refusal on main
  assert.throws(
    () => enqueueLaneCandidate(store, LANES, { name: "bad", pkgDir: "/tmp/p", source: "own", targetBranch: "main", headlineDeltasPct: { dec131k: 9.2 } }),
    /targets 'dev' only/,
  );

  // 2. Happy path: CONFIRMED -> STACKED -> DEV_CHECKS -> CARD -> RELEASED
  const t0 = "2026-12-03T06:00:00Z";
  const c = enqueueLaneCandidate(store, LANES, {
    name: "S10_coldpf_v5_gate64k_linux",
    pkgDir: "/tmp/s10",
    twinDir: "/tmp/s10-twin",
    source: "own",
    headlineDeltasPct: { dec131k: 9.21, pf131k: 2.41 },
    nowIso: t0,
  });
  assert.equal(c.state, "CONFIRMED");
  transitionCandidate(c, "STACKED", { nowIso: "2026-12-03T06:03:00Z" });
  transitionCandidate(c, "DEV_CHECKS", { activePid: 12345, nowIso: "2026-12-03T06:08:00Z" });
  transitionCandidate(c, "CARD", { activePid: 12346, nowIso: "2026-12-03T06:18:00Z" });
  // Cannot release without hfDevSha!
  assert.throws(() => transitionCandidate(c, "RELEASED"), /requires verified hfDevSha/);
  transitionCandidate(c, "RELEASED", { hfDevSha: "deadbeef1234567890", siteCheckPass: true, nowIso: "2026-12-03T06:35:00Z" });
  assert.equal(c.state, "RELEASED");

  // Invalid transition from terminal RELEASED
  assert.throws(() => transitionCandidate(c, "CARD"), /Invalid release lane transition/);

  // 3. Crashed worker PID -> immediate INFRA transition (never waits forever!)
  const c2 = enqueueLaneCandidate(store, LANES, { name: "S11_ldec2_full", pkgDir: "/tmp/s11", source: "own", headlineDeltasPct: { dec131k: 1.92 }, nowIso: t0 });
  transitionCandidate(c2, "DEV_CHECKS", { activePid: 999999, nowIso: "2026-12-03T06:05:00Z" });
  const auditCrash = auditLaneHealth(store, Date.parse("2026-12-03T06:06:00Z"), () => false);
  assert.equal(c2.state, "INFRA");
  assert.equal(auditCrash.crashedIds.length, 1);
  assert.match(auditCrash.alerts[0], /LANE_CRASH S11_ldec2_full/);

  // 3b. Smoke failure MUST report as SMOKE_FAIL with the exact error line, NOT LANE_CRASH!
  const smokeErrFile = path.join(os.tmpdir(), `loom-smoke-err-${Date.now()}.txt`);
  fs.writeFileSync(smokeErrFile, "ModuleNotFoundError: No module named 'requests'\n");
  const cSm = enqueueLaneCandidate(store, LANES, { name: "S14_smoke", pkgDir: "/tmp/s14", source: "own", headlineDeltasPct: { dec: 2.0 }, nowIso: t0 });
  transitionCandidate(cSm, "DEV_CHECKS", { activePid: 88887, nowIso: t0 });
  transitionCandidate(cSm, "CARD", { activePid: 88888, nowIso: t0 });
  cSm.smokeErrorPath = smokeErrFile;
  const aSm = auditLaneHealth(store, Date.parse("2026-12-03T06:01:00Z"), () => false, () => undefined);
  assert.ok(aSm.alerts.some((a) => a.startsWith("SMOKE_FAIL S14_smoke:") && a.includes("No module named 'requests'")));
  assert.ok(!aSm.alerts.some((a) => a.includes("LANE_CRASH S14_smoke")));
  fs.rmSync(smokeErrFile, { force: true });

  // 3c. Clean worker exit with resultFilePath PASS MUST NOT fire LANE_CRASH; FAIL -> FAILED!
  const passFile = path.join(os.tmpdir(), `loom-lane-pass-${Date.now()}.json`);
  const failFile = path.join(os.tmpdir(), `loom-lane-fail-${Date.now()}.json`);
  fs.writeFileSync(passFile, JSON.stringify({ verdict: "PASS", executed_checks: 4, total_seconds: 1293 }));
  fs.writeFileSync(failFile, JSON.stringify({ verdict: "FAIL", executed_checks: 2, total_seconds: 120, error: "prefix_reuse failed" }));
  const cOk = enqueueLaneCandidate(store, LANES, { name: "S15_ok", pkgDir: "/tmp/s15", source: "own", headlineDeltasPct: { dec: 2.1 }, nowIso: t0 });
  transitionCandidate(cOk, "DEV_CHECKS", { activePid: 77771, nowIso: t0 });
  cOk.resultFilePath = passFile;
  const cBad = enqueueLaneCandidate(store, LANES, { name: "S16_fail", pkgDir: "/tmp/s16", source: "own", headlineDeltasPct: { dec: 2.1 }, nowIso: t0 });
  transitionCandidate(cBad, "DEV_CHECKS", { activePid: 77772, nowIso: t0 });
  cBad.resultFilePath = failFile;
  const aExit = auditLaneHealth(store, Date.parse("2026-12-03T06:02:00Z"), () => false, () => undefined);
  assert.equal(cOk.state, "DEV_CHECKS", "PASS result file MUST NOT mark INFRA/LANE_CRASH");
  assert.equal(cOk.activePid, undefined);
  assert.ok(!aExit.alerts.some((a) => a.includes("S15_ok")));
  transitionCandidate(cOk, "CARD", { nowIso: t0 });
  transitionCandidate(cOk, "RELEASED", { hfDevSha: "fedcba987654", siteCheckPass: true, nowIso: t0 });
  assert.equal(cBad.state, "FAILED", "FAIL result file MUST mark FAILED (not INFRA/LANE_CRASH)");
  assert.ok(aExit.alerts.some((a) => a.startsWith("LANE_FAIL S16_fail:")));
  fs.rmSync(passFile, { force: true });
  fs.rmSync(failFile, { force: true });

  // 4. SLA breach detection (DEV_CHECKS > 20m AND total > 110m), PLUS ANY GPU lock wait (own or other lane) excluded from SLA!
  const c3 = enqueueLaneCandidate(store, LANES, { name: "S12_slow", pkgDir: "/tmp/s12", source: "own", headlineDeltasPct: { dec: 2.1 }, nowIso: t0 });
  transitionCandidate(c3, "DEV_CHECKS", { activePid: 111, nowIso: "2026-12-03T06:05:00Z" });
  // When waiting for ANY GPU lock (e.g. rig3 waiter), lockWaitMs accumulates & SLA clock does NOT breach!
  const aW1 = auditLaneHealth(store, Date.parse("2026-12-03T06:10:00Z"), () => true, () => "box-a:queued(release)");
  assert.equal(aW1.slaBreachedIds.length, 0);
  const aW2 = auditLaneHealth(store, Date.parse("2026-12-03T06:50:00Z"), () => true, () => "box-a:queued(release)");
  assert.equal(aW2.slaBreachedIds.length, 0);
  assert.equal(c3.lockWaitMs, 40 * 60000);
  // Once active and exceeding DEV_CHECKS (35m) & TOTAL (125m) beyond lockWaitMs -> breaches cleanly!
  const auditSla = auditLaneHealth(store, Date.parse("2026-12-03T09:00:00Z"), () => true, () => undefined);
  assert.equal(auditSla.slaBreachedIds.length, 1);
  assert.ok(auditSla.alerts.some((a) => a.includes("LANE_SLA_BREACH S12_slow")));
  assert.ok(auditSla.alerts.some((a) => a.includes("LANE_TOTAL_SLA_BREACH S12_slow")));

  // 5. Pipeline control candidate MUST NOT transition to RELEASED, and crash pauses lane!
  assert.equal(isPipelineControlDue(store, Date.parse("2026-12-03T06:00:00Z")), true);
  const ctrl = enqueueLaneCandidate(store, LANES, { name: "ctrl-b400af9", pkgDir: "/tmp/b7", source: "control", isControl: true, headlineDeltasPct: {}, nowIso: t0 });
  transitionCandidate(ctrl, "DEV_CHECKS", { activePid: 222, nowIso: t0 });
  transitionCandidate(ctrl, "CARD", { activePid: 223, nowIso: t0 });
  assert.throws(() => transitionCandidate(ctrl, "RELEASED", { hfDevSha: "abc" }), /control candidate .* MUST stop before HF push/);
  const auditCtrl = auditLaneHealth(store, Date.parse("2026-12-03T06:01:00Z"), (pid) => pid !== 223);
  assert.equal(store.paused, true);
  assert.match(store.pauseReason || "", /Pipeline control crashed/);
  assert.ok(auditCtrl.crashedIds.includes(ctrl.id));

  // 6. Multi-lane support: beta's workspace, llamaRef b1371, sessions <= 45m, alerts to its alert file.
  assert.equal(LANES.beta.llamaRef, "b1371");
  assert.equal(LANES.beta.maxSessionMin, 45);
  assert.equal(LANES.beta.workspace, path.join(WS, "beta"));
  const qCand = enqueueLaneCandidate(store, LANES, {
    lane: "beta", name: "q38-default-sampling", pkgDir: "/tmp/q38", source: "own", headlineDeltasPct: { dec: 3.1 }, nowIso: t0,
  });
  assert.equal(qCand.lane, "beta");
  assert.equal(c.lane, "alpha", "no lane named: the first configured");
  assert.throws(() => enqueueLaneCandidate(store, LANES, { lane: "delta", name: "x", pkgDir: "/tmp/x", source: "own", headlineDeltasPct: {} }), /unknown release lane "delta"/);
  assert.throws(() => enqueueLaneCandidate(createEmptyLaneStore(), {}, { name: "x", pkgDir: "/tmp/x", source: "own", headlineDeltasPct: {} }), /no release lanes configured/);

  // 6b. Orphan loom-serve / dirty-GTT guard catches leaked 25 GiB servers before launching a lane check!
  assert.equal(checkLocalGpuCleanForLane({ activeLoomServePids: [3075681], drmGttUsedGib: 25.21 }).ok, false);
  assert.equal(checkLocalGpuCleanForLane({ activeLoomServePids: [], drmGttUsedGib: 12.0 }).ok, false);
  assert.equal(checkLocalGpuCleanForLane({ activeLoomServePids: [], drmGttUsedGib: 0.4 }).ok, true);

  // 7. Persistence + alert routing + CLI `release-lane.mjs status` one-screen table
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-lane-"));
  const qAlert = path.join(dir, "devlab-to-beta.md");
  const routed = routeLaneAlert(LANES, "beta", "default-sampling-gates FAILED", { alertPath: qAlert });
  assert.equal(routed.target, "file");
  assert.match(fs.readFileSync(qAlert, "utf-8"), /\[release-lane beta\] default-sampling-gates FAILED/);
  assert.equal(routeLaneAlert(LANES, "beta", "configured file").writtenPath, path.join(WS, "devlab-to-beta.md"));
  assert.equal(routeLaneAlert(LANES, "alpha", "S10 SLA").target, "supervisor_pane");

  const sp = path.join(dir, "state.json");
  saveLaneStore(store, sp);
  const reloaded = loadLaneStore(sp);
  assert.equal(reloaded.candidates.length, 8);
  const table = execFileSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", path.resolve(import.meta.dirname, "..", "scripts", "release-lane.mjs"), "status", "--state", sp, "--ws", WS],
    { encoding: "utf-8" },
  );
  assert.match(table, /RELEASE LANE/);
  assert.match(table, /lanes: alpha\(b1394,<=90m\) beta\(b1371,<=45m\)/);
  assert.match(table, /S10_coldpf_v5_gate64k_linux/);
  assert.match(table, /RELEASED/);
  fs.rmSync(dir, { recursive: true, force: true });
});
