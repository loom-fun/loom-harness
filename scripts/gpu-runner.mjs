#!/usr/bin/env node
/**
 * Single-GPU fleet trial runner (Item 2): one runner per GPU serving ALL listed workspaces by weighted fairness,
 * with pre-lock CPU phase (Item 3) and optional idle > 5 min auto-feed (lib/autofeed.ts).
 *
 * Usage:
 *   node --disable-warning=ExperimentalWarning scripts/gpu-runner.mjs <gpuName> <ws1> [ws2 ...] [--once]
 *   node --disable-warning=ExperimentalWarning scripts/gpu-runner.mjs --detach <box> <ws> [--stop-at ISO | --max-min N]
 *   node --disable-warning=ExperimentalWarning scripts/gpu-runner.mjs --status <box> <ws> [batchId]
 *   node --disable-warning=ExperimentalWarning scripts/gpu-runner.mjs --ingest <box> <ws> [batchId]
 *   node --disable-warning=ExperimentalWarning scripts/gpu-runner.mjs --cancel <box> <ws> <batchId>
 */

import * as path from "node:path";
import { loadConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { systemProbe } from "../lib/gpu.ts";
import { acquire as gpuAcquire } from "../lib/gpulock.ts";
import { Ledger } from "../lib/ledger.ts";
import { workspaceTag } from "../lib/lockroot.ts";
import { finish, queued, takeNext } from "../lib/queue.ts";
import { loadWorkspaceViews, pickNextAcrossWorkspaces } from "../lib/fleetrunner.ts";
import { pickAutoFeed } from "../lib/autofeed.ts";
import { cancelBatch, ingestBatch, launchBatch, listBatchRecords, pollBatch, stageBatch } from "../lib/boxasync.ts";
import { deviceKey } from "../lib/calibrate.ts";
import { sdkVersion } from "../lib/conditions.ts";
import { submitTrial } from "../lib/submit.ts";
import { runFrozen } from "../lib/trial.ts";
import { boxConfig, boxProbe } from "../lib/box.ts";

const args = process.argv.slice(2);
const flagVal = (f: string) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : undefined;
};

if (args[0] === "--detach" || args[0] === "--status" || args[0] === "--ingest" || args[0] === "--cancel") {
  const mode = args[0];
  const boxName = args[1];
  const wsPath = args[2];
  if (!boxName || !wsPath) {
    console.error(`usage: gpu-runner.mjs ${mode} <box> <ws> [batchId] [--stop-at ISO | --max-min N]`);
    process.exit(2);
  }
  const cfg = loadConfig(path.resolve(wsPath));
  const ledger = new Ledger(cfg.ledgerPath);
  if (mode === "--detach") {
    const git = new Git(defaultRunner, cfg.workspace, cfg.source, cfg.sourceIgnore);
    const items = queued(cfg.stateDir);
    const stopAt = flagVal("--stop-at");
    const maxMin = flagVal("--max-min") ? Number(flagVal("--max-min")) : undefined;
    const staged = await stageBatch({ cfg, boxName, items, git, run: defaultRunner, stopAt, maxMinutes: maxMin });
    if (!staged.manifest.trials.length) {
      console.log(`no eligible trials staged (${staged.skipped.length} skipped)`);
      process.exit(0);
    }
    const rec = await launchBatch({ cfg, boxName, stageDir: staged.stageDir, remoteDir: staged.remoteDir, manifest: staged.manifest, run: defaultRunner });
    console.log(JSON.stringify({ launched: rec.batchId, box: rec.box, pid: rec.workerPid, trials: rec.trials.map((t) => t.trial), stopAt: rec.stopAt, skipped: staged.skipped }, null, 2));
    process.exit(0);
  }
  const batchId = (args[3] && !args[3].startsWith("--") ? args[3] : undefined) ?? listBatchRecords(cfg.stateDir, boxName).at(-1)?.batchId;
  if (!batchId) {
    console.log(`no async batch found for ${boxName}`);
    process.exit(0);
  }
  if (mode === "--status") {
    console.log(JSON.stringify(await pollBatch({ cfg, batchId, run: defaultRunner }), null, 2));
    process.exit(0);
  }
  if (mode === "--ingest") {
    console.log(JSON.stringify(await ingestBatch({ cfg, batchId, ledger, run: defaultRunner }), null, 2));
    process.exit(0);
  }
  if (mode === "--cancel") {
    await cancelBatch({ cfg, batchId, run: defaultRunner });
    console.log(`cancelled ${batchId} on ${boxName}`);
    process.exit(0);
  }
}

const once = args.includes("--once");
const pos = args.filter((a) => a !== "--once");
const [gpuName, ...wsPaths] = pos;
if (!gpuName || !wsPaths.length) {
  console.error("usage: gpu-runner.mjs <local|rig2|rig3> <ws1> [ws2 ...] [--once]");
  process.exit(2);
}

const isBox = gpuName !== "local";
const configs = wsPaths.map((w) => loadConfig(path.resolve(w)));
let idleSince = Date.now();

for (;;) {
  const views = loadWorkspaceViews(configs);
  const pick = pickNextAcrossWorkspaces(views, gpuName, Date.now());
  if (!pick) {
    // When idle > idleMin and autoFeed is enabled on any non-paused workspace, enqueue one deterministic candidate.
    const idleMs = Date.now() - idleSince;
    let fed = false;
    for (const v of views) {
      if (v.paused || !v.cfg.trial.autoFeed?.enabled) continue;
      const ledger = new Ledger(v.cfg.ledgerPath);
      const dk = deviceKey(sdkVersion(v.cfg.venv), isBox ? gpuName : undefined);
      const cand = pickAutoFeed({ cfg: v.cfg, ledger, idleMs, deviceKey: dk });
      if (!cand || cand.kind === "calibrate") continue;
      const git = new Git(defaultRunner, v.cfg.workspace, v.cfg.source, v.cfg.sourceIgnore);
      const sub = await submitTrial(
        { cfg: v.cfg, ledger, git, probe: systemProbe(v.cfg), startRunner: () => {} },
        { lever: cand.lever, env: cand.env, auto: true } as any,
      );
      if (sub.kind === "queued") {
        console.log(`fleet[${gpuName}] auto-fed ${v.workspace}: ${cand.lever} (${cand.source})`);
        fed = true;
        break;
      }
    }
    if (fed) continue;
    if (once) break;
    await new Promise((r) => setTimeout(r, 5000));
    continue;
  }

  const cfg = isBox ? boxConfig(pick.cfg, gpuName) : pick.cfg;
  const item = takeNext(cfg.stateDir, process.pid, (it) => it.frozen.trial === pick.item.frozen.trial);
  if (!item) continue;

  const git = new Git(defaultRunner, cfg.workspace, cfg.source, cfg.sourceIgnore);
  const ledger = new Ledger(cfg.ledgerPath);
  const probe = isBox ? boxProbe(pick.cfg, gpuName, defaultRunner) : systemProbe(cfg);
  const wsTag = workspaceTag(cfg.workspace);
  let held;
  const takeGpu = async () => {
    if (!cfg.gpuLocks.enabled || held) return;
    held = await gpuAcquire(
      cfg.stateDir,
      gpuName,
      { who: `fleet-${gpuName}`, purpose: `${item.frozen.trial} ${item.input.lever}`, priority: "trial", timing: true, ws: wsTag, weight: pick.cfg.gpuShare },
      { share: cfg.gpuLocks.share, maxWaitMin: cfg.gpuLocks.maxWaitMin, pollMs: 5000 },
    );
  };
  const dropGpu = () => {
    held?.release();
    held = undefined;
  };

  console.log(`fleet[${gpuName}] running ${wsTag}/${item.frozen.trial} (${pick.reason}): ${item.input.lever}`);
  let report;
  try {
    report = await runFrozen(
      { cfg, run: defaultRunner, ledger, git, probe, ...(isBox ? { box: gpuName } : {}), beforeGpu: async () => { await takeGpu(); return dropGpu; } },
      item.input,
      item.frozen,
    );
  } catch (e) {
    report = { trial: item.frozen.trial, status: "unmeasured", summary: `${item.frozen.trial}: fleet runner failed: ${(e as Error).message}` };
  } finally {
    dropGpu();
  }
  finish(cfg.stateDir, item.frozen.trial, { trial: report.trial, status: report.status, summary: report.summary });
  console.log(`fleet[${gpuName}] ${wsTag}/${item.frozen.trial}: ${report.status}`);
  idleSince = Date.now();
  if (once) break;
}
