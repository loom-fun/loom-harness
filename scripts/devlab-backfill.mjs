#!/usr/bin/env node
// Back-fill DevLab artifacts & verdicts by runId for runs already closed/cleaned (GitHub keeps artifacts
// after PR close!). Downloads missing artifacts, parses decode + prefill + c4 paired deltas, writes
// `kind: "screen"` records to experiments.jsonl, updates runs.json, and queues PASS_TO_RIG3 winners
// into rig3_confirm_queue.jsonl.
//
// Usage:
//   node --disable-warning=ExperimentalWarning scripts/devlab-backfill.mjs WORKSPACE [--min-pr 1819]

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadConfig } from "../lib/config.ts";
import { loadDevlabRuns, saveDevlabRuns } from "../lib/devlabstore.ts";
import {
  DEFAULT_CONFIRM_QUEUE_PATH,
  ingestBatchArtifacts,
  resolveLaneStateDir,
} from "../lib/devlabingest.ts";

const args = process.argv.slice(2);
const ws = path.resolve(args[0] || process.cwd());
const minPrIdx = args.indexOf("--min-pr");
const minPr = minPrIdx >= 0 ? Number.parseInt(args[minPrIdx + 1], 10) : 1819;

const cfg = loadConfig(ws);
const repo = cfg.devlab.skillsGithubRepo || "loom-fun/loom-skills";
const runs = loadDevlabRuns(cfg.stateDir);

// Fetch recent workflow runs once to resolve any missing runId or check completion status
const listRes = spawnSync("gh", [
  "run", "list", "--repo", repo, "--workflow", "devlab-experiment.yml", "--limit", "50",
  "--json", "databaseId,headBranch,status,conclusion",
], { encoding: "utf-8" });
let ghRuns = [];
try { ghRuns = JSON.parse(listRes.stdout || "[]"); } catch {}
const byId = new Map(ghRuns.map((g) => [g.databaseId, g]));
const byBranch = new Map();
for (const g of ghRuns) {
  if (!byBranch.has(g.headBranch)) byBranch.set(g.headBranch, g);
}

const table = [];
for (const rec of runs) {
  if ((rec.prNumber || 0) < minPr) continue;
  const live = (rec.runId ? byId.get(rec.runId) : undefined) ?? byBranch.get(rec.prBranch);
  if (!rec.runId && live?.databaseId) rec.runId = live.databaseId;
  const isCompleted = rec.status === "completed" || rec.status === "cleaned" || live?.status === "completed";
  if (!isCompleted || !rec.runId) continue;

  const lanes = cfg.devlab.lanes;
  const targetStateDir = resolveLaneStateDir(rec.workspace, cfg.stateDir, lanes);
  // A run of a lane with its own state directory is that workspace's: not this one's screen and confirm queues.
  const ownQueues = !(rec.workspace && lanes[rec.workspace]?.stateDir);
  const artDir = path.join(targetStateDir, "devlab", "artifacts", rec.batchId);
  fs.mkdirSync(artDir, { recursive: true });
  const hasFiles = fs.readdirSync(artDir).length > 0;
  if (!hasFiles) {
    spawnSync("gh", ["run", "download", String(rec.runId), "--repo", repo, "--dir", artDir], { encoding: "utf-8" });
  }
  const ing = ingestBatchArtifacts({
    runRec: rec,
    artDir,
    experimentsJsonlPath: path.join(targetStateDir, "experiments.jsonl"),
    screenQueuePath: ownQueues ? path.join(cfg.stateDir, "devlab", "screen_queue.json") : undefined,
    confirmQueuePath: ownQueues ? DEFAULT_CONFIRM_QUEUE_PATH : undefined,
    lanes,
    devices: cfg.devlab.devices,
  });
  for (const v of ing.verdicts) {
    const deltaStr = Object.entries(v.metrics)
      .map(([k, m]) => `${k}:${m.deltaPct >= 0 ? "+" : ""}${m.deltaPct}%`)
      .join(" ");
    table.push({
      pr: rec.prNumber,
      runId: rec.runId,
      trial: v.trialHint,
      decision: v.decision,
      runner: v.runner || "?",
      deltas: deltaStr || v.reason,
    });
  }
}

saveDevlabRuns(cfg.stateDir, runs);
console.log(JSON.stringify({ backfilled: table.length, rows: table }, null, 2));
