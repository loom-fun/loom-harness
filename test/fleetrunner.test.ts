// Item 2: Per-GPU fleet scheduler (lib/fleetrunner.ts) and idle auto-feed (lib/autofeed.ts).
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/fleetrunner.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { pickAutoFeed } from "../lib/autofeed.ts";
import { writeCalibration } from "../lib/calibrate.ts";
import { resolveConfig } from "../lib/config.ts";
import { fleetEligible, formatQueueDepth, pickNextAcrossWorkspaces, queueDepthPerGpu } from "../lib/fleetrunner.ts";
import { acceptSpreadTask, eligible } from "../lib/runnerfair.ts";
import { Ledger } from "../lib/ledger.ts";
import { updateState } from "../lib/state.ts";
import { tmp } from "./helpers.ts";

const mkItem = (trial: string, opts: { submittedAt?: string; box?: string; pinBox?: boolean; focus?: string; auto?: boolean; front?: string } = {}): any => ({
  frozen: { trial, hash: trial, commit: "abc", env: {}, submittedAt: opts.submittedAt ?? "2026-11-30T10:00:00Z" },
  input: { lever: trial, box: opts.box, pinBox: opts.pinBox, focus: opts.focus, auto: opts.auto },
  ...(opts.front ? { front: opts.front } : {}),
});

test("fleetEligible treats box as soft preference unless pinBox=true, while still honoring focusBoxes", () => {
  const cfg = resolveConfig({
    boxes: [{ name: "rig2", host: "u@h2" }, { name: "rig3", host: "u@h3" }],
    trial: { focusBoxes: { long: ["rig2", "rig3"] } },
  }, { cwd: tmp("fe-") });
  // Unpinned box: rig3 is preferred, but local is ALSO eligible so trials never strand when rig3 is busy!
  assert.equal(fleetEligible(cfg, { box: "rig3" }, "rig3"), true);
  assert.equal(fleetEligible(cfg, { box: "rig3" }, "local"), true);
  // Hard pin: only rig3.
  assert.equal(fleetEligible(cfg, { box: "rig3", pinBox: true }, "local"), false);
  assert.equal(fleetEligible(cfg, { box: "rig3", pinBox: true }, "rig3"), true);
  // focusBoxes remains a hard environment constraint.
  assert.equal(fleetEligible(cfg, { focus: "long" }, "local"), false);
  assert.equal(fleetEligible(cfg, { focus: "long" }, "rig2"), true);
});

test("queueDepthPerGpu and formatQueueDepth report per-GPU backlog and flag empty GPUs", () => {
  const cfg = resolveConfig({
    boxes: [{ name: "rig2", host: "u@h2" }, { name: "rig3", host: "u@h3" }],
    trial: { focusBoxes: { long: ["rig2", "rig3"] } },
  }, { cwd: tmp("qd-") });
  const depths = queueDepthPerGpu(cfg, [mkItem("t1", { focus: "long" })], []);
  assert.deepEqual(depths, [
    { gpu: "local", queued: 0, running: 0 },
    { gpu: "rig2", queued: 1, running: 0 },
    { gpu: "rig3", queued: 1, running: 0 },
  ]);
  const line = formatQueueDepth(depths);
  assert.match(line, /backlog per GPU: local 0q, rig2 1q, rig3 1q/);
  assert.match(line, /empty: local/);
});

test("pickNextAcrossWorkspaces serves all workspaces on one GPU: agent preempts auto, respects paused, box preference, and gpuShare fairness", () => {
  const now = Date.parse("2026-11-30T10:20:00Z");
  const cfgA = resolveConfig({ gpuShare: 1 }, { cwd: tmp("wsA-") });
  const cfgB = resolveConfig({ gpuShare: 2 }, { cwd: tmp("wsB-") });
  const cfgPaused = resolveConfig({ gpuShare: 5 }, { cwd: tmp("wsP-") });

  // 1. Agent trial in wsA preempts older auto trial in higher-weight wsB.
  const p1 = pickNextAcrossWorkspaces([
    { workspace: cfgA.workspace, cfg: cfgA, paused: false, queued: [mkItem("tA1", { submittedAt: "2026-11-30T10:19:00Z" })] },
    { workspace: cfgB.workspace, cfg: cfgB, paused: false, queued: [mkItem("tB_auto", { submittedAt: "2026-11-30T10:00:00Z", auto: true })] },
    { workspace: cfgPaused.workspace, cfg: cfgPaused, paused: true, queued: [mkItem("tP1", { submittedAt: "2026-11-30T09:00:00Z" })] },
  ], "local", now);
  assert.equal(p1?.item.frozen.trial, "tA1", "agent submission preempts auto and ignores paused workspace");

  // 2. Soft box preference wins on its preferred GPU, while still runnable on local when that GPU is busy.
  const p2 = pickNextAcrossWorkspaces([
    { workspace: cfgA.workspace, cfg: cfgA, paused: false, queued: [mkItem("tA1", { submittedAt: "2026-11-30T10:15:00Z" })] },
    { workspace: cfgB.workspace, cfg: cfgB, paused: false, queued: [mkItem("tB_h3", { submittedAt: "2026-11-30T10:18:00Z", box: "rig3" })] },
  ], "rig3", now);
  assert.equal(p2?.item.frozen.trial, "tB_h3", "preferred rig3 bonus wins on rig3");

  // 3. Weighted fairness: wsB (gpuShare 2, waiting 10 min -> score 20) beats wsA (gpuShare 1, waiting 15 min -> score 15).
  const p3 = pickNextAcrossWorkspaces([
    { workspace: cfgA.workspace, cfg: cfgA, paused: false, queued: [mkItem("tA1", { submittedAt: "2026-11-30T10:05:00Z" })] },
    { workspace: cfgB.workspace, cfg: cfgB, paused: false, queued: [mkItem("tB1", { submittedAt: "2026-11-30T10:10:00Z" })] },
  ], "local", now);
  assert.equal(p3?.item.frozen.trial, "tB1", "higher gpuShare weighted wait wins");
});

test("pickAutoFeed follows deterministic 4-tier priority only after idleMin and respects disabled switch", () => {
  const now = Date.parse("2026-11-30T12:00:00Z");
  const sibWs = tmp("sib-");
  const ws = tmp("mainws-");
  const sibCfg = resolveConfig({}, { cwd: sibWs });
  const sibLedger = new Ledger(sibCfg.ledgerPath);
  sibLedger.append({
    kind: "variant",
    label: "t153",
    verdict: "better",
    env: { WARM_TAIL: "1" },
    envDiff: { vs: "t150", set: { WARM_TAIL: "1" }, removed: [] },
    ts: "2026-11-30T08:00:00Z",
  } as any);

  const cfgOff = resolveConfig({ commands: { build: "WARM_TAIL=${WARM_TAIL:-0} TILE_N=${TILE_N:-64} true" } }, { cwd: ws });
  const ledger = new Ledger(cfgOff.ledgerPath);
  // Default off -> returns undefined.
  assert.equal(pickAutoFeed({ cfg: cfgOff, ledger, idleMs: 10 * 60_000, now }), undefined);

  const cfg = resolveConfig({
    commands: { build: "WARM_TAIL=${WARM_TAIL:-0} TILE_N=${TILE_N:-64} true" },
    trial: { autoFeed: { enabled: true, idleMin: 5, siblings: [sibWs], siblingWindowH: 48, calMaxAgeH: 24 } },
  }, { cwd: ws });

  // Under 5 min idle -> undefined.
  assert.equal(pickAutoFeed({ cfg, ledger, idleMs: 4 * 60_000, now }), undefined);

  // Tier 1: sibling transfer picks WARM_TAIL=1 kept in sibWs within 48h!
  const c1 = pickAutoFeed({ cfg, ledger, idleMs: 6 * 60_000, deviceKey: "gfx1151-0.3.0", now });
  assert.equal(c1?.kind, "sibling-transfer");
  assert.deepEqual(c1?.env, { WARM_TAIL: "1" });
  assert.equal(c1?.auto, true);

  // Once WARM_TAIL=1 is tried here, Tier 2 fires when >= 2 stack items are parked.
  ledger.append({ kind: "variant", label: "t2", verdict: "better", env: { WARM_TAIL: "1", TILE_N: "64" }, envDiff: { vs: "t1", set: { TILE_N: "64" }, removed: [] } } as any);
  updateState(cfg.stateDir, (s) => { s.champion = { label: "t2", commit: "c2", hash: "h2", metrics: {}, ts: "2026-11-30T09:00:00Z" }; });
  fs.writeFileSync(path.join(cfg.stateDir, "stack.json"), JSON.stringify([{ trial: "t3", env: { A: "1" } }, { trial: "t4", env: { B: "1" } }]));
  const c2 = pickAutoFeed({ cfg, ledger, idleMs: 6 * 60_000, deviceKey: "gfx1151-0.3.0", now });
  assert.equal(c2?.kind, "stack-remeasure");

  // Remove stack -> Tier 3 fires one-knob numeric sweep around champion's TILE_N=64 -> 32!
  fs.rmSync(path.join(cfg.stateDir, "stack.json"));
  const c3 = pickAutoFeed({ cfg, ledger, idleMs: 6 * 60_000, deviceKey: "gfx1151-0.3.0", now });
  assert.equal(c3?.kind, "knob-sweep");
  assert.deepEqual(c3?.env, { TILE_N: "32" });

  // Mark 32 and 128 tried -> Tier 4 fires calibration refresh when missing, then stops once fresh!
  ledger.append({ kind: "variant", label: "t5", verdict: "rejected", env: { TILE_N: "32" } } as any);
  ledger.append({ kind: "variant", label: "t6", verdict: "rejected", env: { TILE_N: "128" } } as any);
  const c4 = pickAutoFeed({ cfg, ledger, idleMs: 6 * 60_000, deviceKey: "gfx1151-0.3.0", now });
  assert.equal(c4?.kind, "calibrate");

  writeCalibration(cfg.stateDir, { device: "gfx1151-0.3.0", at: "2026-11-30T11:00:00Z", pairs: 6, metrics: {} } as any);
  assert.equal(pickAutoFeed({ cfg, ledger, idleMs: 6 * 60_000, deviceKey: "gfx1151-0.3.0", now }), undefined);
});

test("fix:true and perfExemptReason trials never run on local when quiet boxes are enabled", async () => {
  const { allowedBoxes, eligible, requiresQuietBox } = await import("../lib/runnerfair.ts");
  const ws = tmp("quiet-box-");
  const cfg = resolveConfig({
    trial: { softBoxPreference: true },
    boxes: [
      { name: "rig2", host: "h2", enabled: true },
      { name: "rig3", host: "h3", enabled: true },
    ],
  }, { cwd: ws });

  assert.equal(requiresQuietBox({ fix: true }), true);
  assert.equal(requiresQuietBox({ perfExemptReason: "within noise of champion" }), true);
  assert.equal(requiresQuietBox({}), false);

  // fix:true and perfExemptReason must NEVER run on local (even if box="local" or softBoxPreference=true).
  assert.equal(eligible(cfg, { fix: true }, "local"), false);
  assert.equal(eligible(cfg, { fix: true, box: "local" }, "local"), false);
  assert.equal(eligible(cfg, { perfExemptReason: "noise proof" }, "local"), false);
  assert.equal(eligible(cfg, { fix: true }, "rig2"), true);
  assert.equal(eligible(cfg, { fix: true }, "rig3"), true);
  assert.deepEqual(allowedBoxes(cfg, { fix: true }), ["rig2", "rig3"]);
  assert.deepEqual(allowedBoxes(cfg, { fix: true, box: "rig3" }), ["rig3"]);

  // Normal non-fix trials can still run on local.
  assert.equal(eligible(cfg, {}, "local"), true);

  // Single-machine setup with no enabled boxes falls back to local cleanly.
  const localOnly = resolveConfig({ boxes: [] }, { cwd: ws });
  assert.equal(eligible(localOnly, { fix: true }, "local"), true);
});

test("queued trial for local restarts stopped local runner (after linger), and disabled box (e.g. ...-rig2) still places on enabled machines", async () => {
  const { allowedBoxes, eligible, placementError, stripDisabledBox } = await import("../lib/runnerfair.ts");
  const { ensureRunners, runnersToStart, startRunners } = await import("../lib/pause.ts");
  const ws = tmp("local-restart-disabled-");
  const staleRaw = {
    boxes: [
      { name: "rig2", host: "h2", enabled: true },
      { name: "rig3", host: "h3", enabled: true },
    ],
  };
  const diskRaw = {
    boxes: [
      { name: "rig2", host: "h2", enabled: false },
      { name: "rig3", host: "h3", enabled: true },
    ],
  };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(diskRaw));
  const staleCfg = resolveConfig(staleRaw, { cwd: ws });

  // 1. Trial whose slug & box mention disabled rig2: stripDisabledBox drops box:"rig2" so it places cleanly!
  const submitted = stripDisabledBox(staleCfg, { lever: "q33-accept-d3-gsurv-a3830-rig2", box: "rig2", focus: "decode" });
  assert.equal(submitted.strippedBox, "rig2");
  assert.equal(submitted.input.box, undefined);
  assert.equal(placementError(staleCfg, submitted.input), undefined);

  // Unknown box typos still fail placementError.
  assert.match(placementError(staleCfg, { box: "nonexistent" }) ?? "", /Unknown box nonexistent/);

  // 2. Even an ALREADY-QUEUED trial with box:"rig2" (e.g. t221) is eligible on local & rig3, NEVER rig2!
  const queuedRig2 = { lever: "q33-accept-d3-gsurv-a3830-rig2", box: "rig2", focus: "decode" };
  assert.equal(eligible(staleCfg, queuedRig2, "local"), true);
  assert.equal(eligible(staleCfg, queuedRig2, "rig3"), true);
  assert.equal(eligible(staleCfg, queuedRig2, "rig2"), false);
  assert.equal(allowedBoxes(staleCfg, queuedRig2), undefined);

  // 3. When local runner exited (done after runnerLingerMin) while rig3 is still running:
  //    ensureRunners / runnersToStart (keepFed & tick) AND startRunners (submit) MUST restart loom-trials (local)!
  const started: string[] = [];
  const mockStore = {
    status: (name: string) =>
      name === "loom-trials-rig3"
        ? { name, state: "running", startedAt: new Date().toISOString(), seconds: 100 }
        : { name, state: "done", exitCode: 0, startedAt: new Date().toISOString(), seconds: 60 },
    start: (o: { name: string }) => { started.push(o.name); },
  } as any;
  assert.deepEqual(runnersToStart(staleCfg, mockStore, [queuedRig2]).map((j) => j.name), ["loom-trials"]);
  assert.deepEqual(ensureRunners(staleCfg, mockStore, [queuedRig2]), ["loom-trials"]);
  assert.deepEqual(started, ["loom-trials"]);

  // Also restarts local immediately even after a transient exitCode=3 once a trial is queued for local.
  started.length = 0;
  const mockExit3 = {
    status: (name: string) => ({ name, state: "failed", exitCode: 3, startedAt: new Date().toISOString(), seconds: 1 }),
    start: (o: { name: string }) => { started.push(o.name); },
  } as any;
  assert.deepEqual(ensureRunners(staleCfg, mockExit3, [{ focus: "decode" }]), ["loom-trials"]);
  assert.deepEqual(started, ["loom-trials"]);

  // And startRunners (submit) restarts local without starting disabled rig2.
  started.length = 0;
  startRunners(staleCfg, mockStore);
  assert.deepEqual(started, ["loom-trials"]);
});

test("trial.localTimed=false keeps timed trials & guards off local (rig3 only) while allowing timing-free spread gate tasks on local", async () => {
  const { acceptSpreadTask, allowedBoxes, eligible, idleMachines, localTimedAllowed, stripDisabledBox } = await import("../lib/runnerfair.ts");
  const { runnersToStart } = await import("../lib/pause.ts");
  const ws = tmp("local-notimed-");
  const raw = {
    trial: { localTimed: false, spread: { enabled: true } },
    boxes: [
      { name: "rig2", host: "h2", enabled: false },
      { name: "rig3", host: "h3", enabled: true },
    ],
  };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
  const cfg = resolveConfig(raw, { cwd: ws });

  assert.equal(localTimedAllowed(cfg), false);
  assert.deepEqual(allowedBoxes(cfg, {}), ["rig3"]);
  assert.deepEqual(allowedBoxes(cfg, { box: "local" }), ["rig3"]);
  assert.equal(eligible(cfg, {}, "local"), false);
  assert.equal(eligible(cfg, { box: "local" }, "local"), false);
  assert.equal(eligible(cfg, {}, "rig3"), true);
  assert.equal(stripDisabledBox(cfg, { box: "local" }).strippedBox, "local");

  // Timing-free spread gate tasks ARE still accepted on local; timed guards are NOT.
  assert.equal(acceptSpreadTask(cfg, { kind: "gate", owner: "rig3" }, "local"), true);
  assert.equal(acceptSpreadTask(cfg, { kind: "guard", owner: "rig3" }, "local"), false);
  assert.equal(acceptSpreadTask(cfg, { kind: "guard", owner: "local" }, "rig3"), true);

  // idleMachines counts only timed machines (rig3), not local.
  assert.deepEqual(idleMachines(cfg).idle, ["rig3"]);
  assert.equal(idleMachines(cfg).machines, 1);

  // runnersToStart starts rig3 only for timed trials (never local).
  const emptyStore = { status: () => undefined } as any;
  assert.deepEqual(runnersToStart(cfg, emptyStore, [{}]).map((j) => j.name), ["loom-trials-rig3"]);

  // Single-machine fallback: if zero boxes are enabled, local remains allowed.
  const noBoxes = resolveConfig({ trial: { localTimed: false }, boxes: [] }, { cwd: tmp("nobox-") });
  assert.equal(localTimedAllowed(noBoxes), true);
  assert.equal(eligible(noBoxes, {}, "local"), true);
});

test("trial.localTimed=false blocks local from taking ANY focus trial (including focus=prefill) or timed guard, allowing only timing-free gate spread tasks", () => {
  const cfg = {
    workspace: "/nonexistent/ws-localtimed-test",
    boxes: [{ name: "rig3", enabled: true }],
    trial: { localTimed: false, spread: { enabled: true }, focusBoxes: { long: ["rig3"], longprefill: ["rig3"] } },
  } as any;
  for (const focus of ["prefill", "decode", "conc", "long", "longprefill", undefined]) {
    assert.equal(eligible(cfg, { focus }, "local"), false, `local must never run timed trial for focus=${focus}`);
    assert.equal(eligible(cfg, { focus }, "rig3"), true, `rig3 must accept focus=${focus}`);
  }
  assert.equal(acceptSpreadTask(cfg, { kind: "guard", owner: "rig3", focus: "prefill" }, "local"), false, "local must never take timed guard spread task");
  assert.equal(acceptSpreadTask(cfg, { kind: "gate", owner: "rig3", focus: "prefill" }, "local"), true, "local MAY take timing-free gate spread task");
});
