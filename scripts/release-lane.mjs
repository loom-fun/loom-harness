#!/usr/bin/env node
// Unified Release Lane CLI & Daemon (Pipeline Cleanup Phase 1 — DEV ONLY, 60-min SLA).
//
// Usage:
//   node --disable-warning=ExperimentalWarning scripts/release-lane.mjs status [--state PATH]
//   node --disable-warning=ExperimentalWarning scripts/release-lane.mjs enqueue --name NAME --pkg DIR [--lane NAME] [--twin DIR] [--source own|lead|sweep] [--delta k=v]
//   node --disable-warning=ExperimentalWarning scripts/release-lane.mjs transition --name NAME --to STATE [--reason TEXT] [--sha SHA] [--pid PID]
//   node --disable-warning=ExperimentalWarning scripts/release-lane.mjs audit [--state PATH] [--ping-pane PANE]
//   node --disable-warning=ExperimentalWarning scripts/release-lane.mjs daemon [--interval-sec 60] [--ping-pane PANE]
//
// The lanes are releaseLanes in the loom-distro.json of the current directory (or --ws DIR); none: enqueue refuses.

import * as path from "node:path";
import { loadConfig } from "../lib/config.ts";
import { ping } from "../lib/mux.ts";
import {
  auditLaneHealth,
  DEFAULT_LANE_STATE_PATH,
  enqueueLaneCandidate,
  handoffCandidatePid,
  loadLaneStore,
  renderLaneStatusTable,
  saveLaneStore,
  transitionCandidate,
} from "../lib/releaselane.ts";

const args = process.argv.slice(2);
const cmd = args[0] || "status";
function flag(name, def = "") {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
const statePath = flag("--state", DEFAULT_LANE_STATE_PATH);
const pingPane = flag("--ping-pane", "");
const lanes = loadConfig(path.resolve(flag("--ws", process.cwd()))).releaseLanes;

/** Ping the supervisor's pane (tmux %N, or a herdr pane id or agent name): never over a draft or a blocking dialog. */
async function sendPing(msg) {
  if (!pingPane) return;
  const err = await ping(pingPane, msg);
  if (err) console.error(`release-lane: ping ${pingPane} failed: ${err}`);
}

if (cmd === "status") {
  const store = loadLaneStore(statePath);
  console.log(renderLaneStatusTable(store, Date.now(), lanes));
  process.exit(0);
}

if (cmd === "pause") {
  const store = loadLaneStore(statePath);
  const reason = flag("--reason", "paused by supervisor");
  store.paused = true;
  store.pauseReason = reason;
  saveLaneStore(store, statePath);
  console.log(renderLaneStatusTable(store, Date.now(), lanes));
  process.exit(0);
}

if (cmd === "resume") {
  const store = loadLaneStore(statePath);
  store.paused = false;
  store.pauseReason = undefined;
  saveLaneStore(store, statePath);
  console.log(renderLaneStatusTable(store, Date.now(), lanes));
  process.exit(0);
}

if (cmd === "enqueue") {
  const store = loadLaneStore(statePath);
  const name = flag("--name");
  const pkgDir = flag("--pkg");
  const twinDir = flag("--twin") || undefined;
  const source = flag("--source", "own");
  const isControl = args.includes("--control");
  const deltas = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--delta" && args[i + 1]) {
      const [k, v] = args[i + 1].split("=");
      if (k && v) deltas[k] = Number(v);
    }
  }
  const lane = flag("--lane") || undefined;
  const cand = enqueueLaneCandidate(store, lanes, { lane, name, pkgDir, twinDir, source, headlineDeltasPct: deltas, isControl });
  saveLaneStore(store, statePath);
  console.log(JSON.stringify({ enqueued: true, candidate: cand }, null, 2));
  process.exit(0);
}

if (cmd === "handoff") {
  const store = loadLaneStore(statePath);
  const name = flag("--name");
  const newPid = Number(flag("--pid"));
  const restoreState = flag("--state-restore") || undefined;
  const reason = flag("--reason") || undefined;
  const cand = [...store.candidates].reverse().find((c) => c.name === name);
  if (!cand || !Number.isFinite(newPid) || newPid <= 0) {
    console.error(`handoff requires valid --name and --pid`);
    process.exit(1);
  }
  handoffCandidatePid(cand, newPid, { restoreState, reason });
  saveLaneStore(store, statePath);
  console.log(renderLaneStatusTable(store, Date.now(), lanes));
  process.exit(0);
}

if (cmd === "transition") {
  const store = loadLaneStore(statePath);
  const name = flag("--name");
  const to = flag("--to");
  const reason = flag("--reason") || undefined;
  const hfDevSha = flag("--sha") || undefined;
  const activePid = flag("--pid") ? Number(flag("--pid")) : undefined;
  const cand = [...store.candidates].reverse().find((c) => c.name === name);
  if (!cand) {
    console.error(`Candidate not found in lane: ${name}`);
    process.exit(1);
  }
  transitionCandidate(cand, to, { reason, hfDevSha, activePid });
  if (to === "RELEASED" && hfDevSha) {
    store.currentChampion = {
      name: cand.name,
      hfDevSha,
      programsSha256: flag("--prog-sha", store.currentChampion.programsSha256),
      commit: flag("--commit", cand.name),
    };
  }
  saveLaneStore(store, statePath);
  if (to === "FAILED" || to === "INFRA") {
    await sendPing(`HARNESS: alert (RELEASE LANE ${to}: ${cand.name}): ${cand.failureReason}`);
  }
  console.log(renderLaneStatusTable(store, Date.now(), lanes));
  process.exit(0);
}

if (cmd === "audit") {
  const store = loadLaneStore(statePath);
  const res = auditLaneHealth(store, Date.now());
  saveLaneStore(store, statePath);
  for (const a of res.alerts) await sendPing(`HARNESS: alert (${a})`);
  console.log(JSON.stringify(res, null, 2));
  process.exit(0);
}

if (cmd === "daemon") {
  const intervalMs = Math.max(15, Number(flag("--interval-sec", "60"))) * 1000;
  console.log(`[release-lane] daemon started (state=${statePath}, interval=${intervalMs / 1000}s)`);
  const tick = async () => {
    const store = loadLaneStore(statePath);
    const res = auditLaneHealth(store, Date.now());
    if (res.alerts.length > 0) {
      saveLaneStore(store, statePath);
      for (const a of res.alerts) {
        console.log(`[release-lane] ALERT: ${a}`);
        await sendPing(`HARNESS: alert (${a})`);
      }
    }
  };
  tick();
  setInterval(tick, intervalMs);
}
