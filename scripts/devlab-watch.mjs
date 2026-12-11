#!/usr/bin/env node
// Background watcher for one DevLab Dispatch run (zero polling loops!).
//
// Usage:
//   node --disable-warning=ExperimentalWarning scripts/devlab-watch.mjs WORKSPACE --batch BATCH_ID [--dry-run]
//
// Behaviour:
//  1. Blocks on a single `gh run watch <runId>` subprocess (zero polling).
//  2. Runs one scheduled timer at poolDownMin (30m) and one at pickupDeadlineMin[priority] (60/120/240m):
//     if still queued with no runner started, calls evaluateQueueHealth() -> cancels queued run,
//     records QUEUE_TIMEOUT / DEVLAB_POOL_DOWN (never a verdict) in devlab/runs.json, and emits a fallback event.
//  3. When `gh run watch` finishes: downloads small artifacts (<1 MiB JSON/logs), marks ingestedAt in runs.json,
//     and runs mandatory ownership-gated cleanup (close own PR + delete loom-skills branch + delete non-champion
//     HF candidate branch via scripts/devlab-push-candidate.py delete-branch).

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { HARNESS_ROOT, loadConfig } from "../lib/config.ts";
import { evaluateQueueHealth, pickupDeadlineMs } from "../lib/devlab.ts";
import { loadDevlabRuns, planBatchCleanup, saveDevlabRuns } from "../lib/devlabstore.ts";

function argVal(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.length < 1) {
  console.log("usage: devlab-watch.mjs WORKSPACE --batch BATCH_ID [--dry-run] [--auth-user USER]");
  process.exit(0);
}

const ws = path.resolve(args[0]);
const batchId = argVal(args, "--batch");
const dryRun = args.includes("--dry-run");
const authUserArg = argVal(args, "--auth-user");
if (!batchId) {
  console.error("devlab-watch: --batch BATCH_ID is required");
  process.exit(2);
}

const cfg = loadConfig(ws);
const runs = loadDevlabRuns(cfg.stateDir);
const rec = runs.find((r) => r.batchId === batchId);
if (!rec) {
  console.error(`devlab-watch: batch ${batchId} not found in ${cfg.stateDir}/devlab/runs.json`);
  process.exit(2);
}
if (!rec.runId) {
  console.error(`devlab-watch: batch ${batchId} has no runId`);
  process.exit(2);
}

const repo = cfg.devlab.skillsGithubRepo || "loom-fun/loom-skills";
const gh = (ghArgs) => spawnSync("gh", ghArgs, { encoding: "utf-8" });
const authUser = authUserArg || gh(["api", "user", "--jq", ".login"]).stdout.trim();
if (!authUser) {
  console.error("devlab-watch: no GitHub user (pass --auth-user or log in with gh auth login)");
  process.exit(2);
}

if (dryRun) {
  const dlMs = pickupDeadlineMs(cfg.devlab, rec.priority ?? "perf");
  console.log(JSON.stringify({
    dryRun: true,
    batchId: rec.batchId,
    runId: rec.runId,
    prNumber: rec.prNumber,
    prBranch: rec.prBranch,
    priority: rec.priority ?? "perf",
    pickupDeadlineMin: dlMs === null ? null : dlMs / 60_000,
    poolDownMin: cfg.devlab.poolDownMin,
    authUser,
  }, null, 2));
  process.exit(0);
}

function logEvent(type, text, data = {}) {
  const ep = path.join(cfg.stateDir, "events.jsonl");
  fs.mkdirSync(path.dirname(ep), { recursive: true });
  fs.appendFileSync(ep, JSON.stringify({ ts: new Date().toISOString(), type, text, data }) + "\n");
}

function queryJobState() {
  const r = gh(["api", `repos/${repo}/actions/runs/${rec.runId}/jobs`, "--jq", ".jobs"]);
  let jobs = [];
  try { jobs = JSON.parse(r.stdout || "[]"); } catch {}
  const started = jobs.find((j) => j.status === "in_progress" || j.status === "completed" || j.runner_name);
  const allCompleted = jobs.length > 0 && jobs.every((j) => j.status === "completed");
  const strixActive = gh(["run", "list", "--repo", repo, "--status", "in_progress", "--json", "databaseId", "--jq", "length"]);
  const repoStrixInProgress = Number.parseInt((strixActive.stdout || "0").trim(), 10) || 0;
  return { jobs, started, allCompleted, repoStrixInProgress };
}

function checkDeadlineOrPoolDown(watchChild) {
  const curRuns = loadDevlabRuns(cfg.stateDir);
  const cur = curRuns.find((r) => r.batchId === batchId);
  if (!cur || cur.status === "completed" || cur.status === "cleaned") return;
  const st = queryJobState();
  if (st.started) {
    cur.status = "in_progress";
    cur.runnerName = st.started.runner_name || cur.runnerName;
    cur.startedAt = st.started.started_at || cur.startedAt || new Date().toISOString();
    saveDevlabRuns(cfg.stateDir, curRuns);
    return;
  }
  const qh = evaluateQueueHealth(cur, Date.now(), cfg.devlab, {
    repoStrixInProgress: st.repoStrixInProgress,
    // The box a fallback runs on (devlab.fallbackBox); none configured: no box fallback.
    boxFree: !!cfg.devlab.fallbackBox && (!fs.existsSync(path.join(cfg.stateDir, "gpu", cfg.devlab.fallbackBox, "holders")) ||
      fs.readdirSync(path.join(cfg.stateDir, "gpu", cfg.devlab.fallbackBox, "holders")).length === 0),
  });
  if (qh.action === "start_fallback_and_race") {
    // Queue-position preservation rule: NEVER cancel the still-queued DevLab job on pick-up deadline!
    // Start fallback & race it; cancel DevLab only if fallback finishes first (resolveCriticalPathRace).
    cur.status = qh.status;
    cur.fallbackStartedAt = cur.fallbackStartedAt || new Date().toISOString();
    cur.fallbackTarget = qh.fallbackTarget;
    saveDevlabRuns(cfg.stateDir, curRuns);
    logEvent("devlab_fallback_race", `${batchId}: ${qh.reason}`, {
      batchId, runId: cur.runId, status: qh.status, fallbackTarget: qh.fallbackTarget, devlabKeptQueued: true,
    });
  }
}

const watchChild = spawn("gh", ["run", "watch", String(rec.runId), "--repo", repo], {
  stdio: "inherit",
});

// Schedule at most two discrete timer checks (poolDownMin + pickupDeadlineMin when set) — zero polling!
const createdMs = Date.parse(rec.createdAt);
const poolDelay = Math.max(1000, createdMs + (cfg.devlab.poolDownMin + 0.5) * 60_000 - Date.now());
const dlMs = pickupDeadlineMs(cfg.devlab, rec.priority ?? "perf");
const tPool = setTimeout(() => checkDeadlineOrPoolDown(watchChild), poolDelay);
const tDl = dlMs === null ? null : setTimeout(() => checkDeadlineOrPoolDown(watchChild), Math.max(1000, createdMs + dlMs + 15_000 - Date.now()));

watchChild.on("exit", () => {
  clearTimeout(tPool);
  if (tDl) clearTimeout(tDl);

  const curRuns = loadDevlabRuns(cfg.stateDir);
  const cur = curRuns.find((r) => r.batchId === batchId);
  if (!cur || cur.status === "QUEUE_TIMEOUT" || cur.status === "DEVLAB_POOL_DOWN") {
    process.exit(0);
  }

  const artDir = path.join(cfg.stateDir, "devlab", "artifacts", batchId);
  fs.mkdirSync(artDir, { recursive: true });
  gh(["run", "download", String(cur.runId), "--repo", repo, "--dir", artDir]);

  const st = queryJobState();
  const completedAt = new Date().toISOString();
  cur.status = "completed";
  cur.ingestedAt = completedAt;
  if (st.started?.started_at) {
    const waitMin = Math.max(0, (Date.parse(st.started.started_at) - Date.parse(cur.createdAt)) / 60_000);
    const runMin = Math.max(0, (Date.parse(completedAt) - Date.parse(st.started.started_at)) / 60_000);
    cur.queueSamples = [...(cur.queueSamples ?? []), {
      jobName: st.started.name || batchId,
      priority: cur.priority ?? "perf",
      dispatchedAt: cur.createdAt,
      startedAt: st.started.started_at,
      completedAt,
      waitMin: Math.round(waitMin * 10) / 10,
      runMin: Math.round(runMin * 10) / 10,
      timeOfDayUtc: new Date(cur.createdAt).getUTCHours(),
    }];
  }
  saveDevlabRuns(cfg.stateDir, curRuns);
  logEvent("devlab_ingested", `${batchId}: artifacts downloaded to ${artDir}`, { batchId, runId: cur.runId, artDir });

  // Mandatory ownership-gated cleanup (close own PR + delete loom-skills branch + delete non-champion HF branch)
  const prRaw = gh(["pr", "view", String(cur.prNumber), "--repo", repo, "--json", "number,author,headRefName,state"]);
  if (prRaw.status === 0) {
    const p = JSON.parse(prRaw.stdout);
    const prInfo = {
      number: p.number,
      authorLogin: p.author?.login || "",
      headRefName: p.headRefName || "",
      state: p.state || "",
      allJobsCompleted: st.allCompleted,
    };
    const champBranches = cur.trials.filter((t) => t.verdict === "kept").map((t) => t.candidateBranch);
    const plan = planBatchCleanup(cfg.devlab, cur, prInfo, authUser, champBranches);
    if (plan.closePr) {
      gh(["pr", "close", String(plan.closePr.prNumber), "--repo", plan.closePr.repo, "--delete-branch",
          "--comment", `Auto-cleaned by loom-distro after all jobs completed and artifacts were ingested into ${artDir}.`]);
    }
    const pushScript = path.join(HARNESS_ROOT, "scripts", "devlab-push-candidate.py");
    for (const del of plan.deleteBranches) {
      spawnSync("python3", [pushScript, "delete-branch", "--repo", del.repo, "--branch", del.branch,
        "--baseline-repo", cfg.devlab.baselineRepo || "loom-fun/unsloth-Inkling-2-Mini-loom"], { encoding: "utf-8" });
    }
    if (plan.closePr) {
      cur.status = "cleaned";
      cur.cleanedAt = new Date().toISOString();
      saveDevlabRuns(cfg.stateDir, curRuns);
      logEvent("devlab_cleaned", `${batchId}: closed PR #${cur.prNumber} & deleted ${plan.deleteBranches.length} non-champion HF branch(es)`, {
        batchId, prNumber: cur.prNumber, deletedBranches: plan.deleteBranches.map((d) => d.branch), keptBranches: plan.keptBranches,
      });
    }
  }
});
