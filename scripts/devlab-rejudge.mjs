#!/usr/bin/env node
// Re-judge ALL downloaded DevLab screen artifacts under the current noise-band + CI-clear-below-0
// rule (using calibrated 8-runner A/A bands from aa_calibration.json when present, else PR #1813 bands).
// Appends `kind: "screen_rejudge"` entries to experiments.jsonl and queues any new PASS_TO_RIG3
// candidates (not already confirmed on rig3) into rig3_confirm_queue.jsonl.
//
// Usage:
//   node --disable-warning=ExperimentalWarning scripts/devlab-rejudge.mjs WORKSPACE [--dry-run] [--scratch DIR]
//
// --scratch DIR: a campaign's scratch directory whose pkg_<name> packages are the screened candidates (source "sweep").

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { defaultDevlabLane, loadConfig } from "../lib/config.ts";
import { loadDevlabRuns } from "../lib/devlabstore.ts";
import { TRADE_REBUILD_INSTRUCTION } from "../lib/devlab.ts";
import { DEFAULT_CONFIRM_QUEUE_PATH, DEFAULT_TRADE_REBUILDS_PATH, parseDevlabArtifactsDir } from "../lib/devlabingest.ts";
import { loadJsonlFile, slugifyCandidate } from "../lib/rig3worker.ts";

const args = process.argv.slice(2);
const ws = path.resolve(args[0] || process.cwd());
const dryRun = args.includes("--dry-run");
const cfg = loadConfig(ws);

const artsRoot = path.join(cfg.stateDir, "devlab", "artifacts");
const expPath = path.join(cfg.stateDir, "experiments.jsonl");
const sqPath = path.join(cfg.stateDir, "devlab", "screen_queue.json");
const directResPath = path.join(os.homedir(), ".cache", "loom-harness", "devlab", "rig3_direct_results.jsonl");
const scratchIdx = args.indexOf("--scratch");
const ovScratch = scratchIdx >= 0 && args[scratchIdx + 1] ? path.resolve(args[scratchIdx + 1]) : "";

// Build lookup for local pkg_dir + source tag (screen_queue.json and the --scratch campaign's packages)
const pkgLookup = new Map();
if (fs.existsSync(sqPath)) {
  try {
    const sq = JSON.parse(fs.readFileSync(sqPath, "utf-8"));
    for (const c of sq.candidates || []) {
      if (c?.name && c?.pkg_dir) pkgLookup.set(slugifyCandidate(c.name), { name: c.name, pkgDir: c.pkg_dir, focus: c.focus || "general", source: c.source || "own" });
    }
  } catch {}
}
if (ovScratch && fs.existsSync(ovScratch)) {
  for (const d of fs.readdirSync(ovScratch)) {
    if (d.startsWith("pkg_")) {
      const shortName = d.slice(4);
      const full = path.join(ovScratch, d);
      for (const prefix of ["", "b1-", "b2-", "b3-", "b4-", "b5-"]) {
        pkgLookup.set(slugifyCandidate(`${prefix}${shortName}`), { name: `${prefix}${shortName}`, pkgDir: full, focus: "long", source: "sweep" });
      }
    }
  }
}

const alreadyConfirmed = new Set(loadJsonlFile(directResPath).map((r) => slugifyCandidate(r.name)));
const existingConfirms = new Set(loadJsonlFile(DEFAULT_CONFIRM_QUEUE_PATH).map((r) => slugifyCandidate(r.name)));
const runsByBatch = new Map(loadDevlabRuns(cfg.stateDir).map((r) => [r.batchId, r]));

const rows = [];
const newlyQueued = [];
const tradeList = [];

if (fs.existsSync(artsRoot)) {
  for (const batchId of fs.readdirSync(artsRoot).sort()) {
    // Skip non-screen A/A calibration or B7/bisect gate batches
    if (batchId.includes("aa-cal") || batchId.startsWith("dev-") || batchId.startsWith("b7-")) continue;
    const artDir = path.join(artsRoot, batchId);
    if (!fs.statSync(artDir).isDirectory()) continue;
    const runRec = runsByBatch.get(batchId);
    const parsed = parseDevlabArtifactsDir(artDir, { lanes: cfg.devlab.lanes, devices: cfg.devlab.devices, laneHint: runRec?.workspace });
    for (const v of parsed) {
      if (v.kind !== "screen") continue;
      const slug = slugifyCandidate(v.trialHint);
      const meta = pkgLookup.get(slug);
      const deltaStr = Object.entries(v.metrics).map(([k, m]) => `${k}:${m.deltaPct >= 0 ? "+" : ""}${m.deltaPct}%[${m.ciLowPct},${m.ciHighPct}]`).join(" ");
      rows.push({
        batchId, pr: runRec?.prNumber || null, trial: v.trialHint,
        decision: v.decision, winners: v.winners, regressions: v.regressions, deltas: deltaStr || v.reason,
      });

      if (!dryRun && (v.decision === "PASS_TO_RIG3" || v.decision === "TRADE")) {
        const gated = meta?.gated === "yes" || Boolean(meta?.gateCondition) ? "yes" : "no";
        const gateCondition = meta?.gateCondition ?? null;
        fs.appendFileSync(expPath, JSON.stringify({
          ts: new Date().toISOString(),
          kind: "screen",
          rejudged: true,
          backend: "devlab",
          lane: runRec?.workspace ?? defaultDevlabLane(cfg.devlab.lanes),
          label: v.trialHint,
          batchId,
          prNumber: runRec?.prNumber,
          runId: runRec?.runId,
          source: meta?.source || "sweep",
          gated,
          gateCondition,
          verdict: v.decision,
          winners: v.winners,
          regressions: v.regressions,
          metrics: v.metrics,
          reason: v.reason,
        }) + "\n");

        if (v.decision === "TRADE") {
          fs.mkdirSync(path.dirname(DEFAULT_TRADE_REBUILDS_PATH), { recursive: true });
          fs.appendFileSync(DEFAULT_TRADE_REBUILDS_PATH, JSON.stringify({
            ts: new Date().toISOString(),
            name: meta?.name || v.trialHint,
            batchId,
            prNumber: runRec?.prNumber,
            runId: runRec?.runId,
            source: meta?.source || "sweep",
            gated,
            gateCondition,
            winners: v.winners,
            regressions: v.regressions,
            instruction: TRADE_REBUILD_INSTRUCTION,
            reason: v.reason,
          }) + "\n");
          tradeList.push(v.trialHint);
        } else if (meta?.pkgDir && !alreadyConfirmed.has(slug) && !existingConfirms.has(slug)) {
          fs.mkdirSync(path.dirname(DEFAULT_CONFIRM_QUEUE_PATH), { recursive: true });
          fs.appendFileSync(DEFAULT_CONFIRM_QUEUE_PATH, JSON.stringify({
            id: `cf-rejudge-${runRec?.runId || batchId}-${slug}`,
            name: meta.name || v.trialHint,
            pkgDir: meta.pkgDir,
            focus: meta.focus || "general",
            source: meta.source || "sweep",
            devlabBatchId: batchId,
            devlabGainNote: v.reason,
            status: "pending",
          }) + "\n");
          existingConfirms.add(slug);
          newlyQueued.push(v.trialHint);
        }
      }
    }
  }
}

console.log(JSON.stringify({ rejudged: rows.length, newlyQueuedForRig3: newlyQueued, tradeRebuilds: tradeList, rows }, null, 2));
