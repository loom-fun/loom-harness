#!/usr/bin/env node
// Shared multi-workspace DevLab queue submitter for the lanes of devlab.lanes (loom-distro.json of the workspace it runs
// in, or --ws DIR).
//
// All jobs share the single DevLab window cap, the single shared rate-limit-safe poller and strict 40-char SHA pinning.
// Each lane's job classes, caps, closed doors, evidence ladder and model card come from its config.
//
// Usage:
//   node --disable-warning=ExperimentalWarning scripts/devlab-submit.mjs \
//     --lane NAME [--device NAME] --class P0|P1|P2|P3 --kind abba|gates|profile|correctness|kbench \
//     --card owner/repo@<40-hex-sha> [--base owner/repo@<40-hex-sha>] \
//     --label short-id [--source own|lead|sweep] [--sdk 0.3.0] [--steps s1,s2] [--queue PATH] [--ws DIR]
//   node --disable-warning=ExperimentalWarning scripts/devlab-submit.mjs --list [--queue PATH] [--ws DIR]

import * as fs from "node:fs";
import * as path from "node:path";
import { loadConfig } from "../lib/config.ts";
import {
  DEFAULT_SHARED_QUEUE_PATH,
  enqueueDevlabItem,
  loadDevlabQueue,
  sortPendingQueue,
  validateQueueSubmission,
} from "../lib/devlabqueue.ts";

function argVal(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

const args = process.argv.slice(2);
const devlab = loadConfig(path.resolve(argVal(args, "--ws") || process.cwd())).devlab;
if (args.includes("--help") || args.length === 0) {
  const lanes = Object.entries(devlab.lanes);
  console.log([
    "usage:",
    "  devlab-submit.mjs --lane NAME [--device NAME] --class P0|P1|P2|P3 --kind abba|gates|profile|correctness|kbench \\",
    "    --card owner/repo@<40-hex-sha> [--base owner/repo@<40-hex-sha>] --label NAME \\",
    "    [--evidence PATH_TO_JSON] [--kernel KERNEL_NAME --shapes s1,s2] \\",
    "    [--suite prefix_reuse|self_consistency|strict_numeric|all] [--source own|lead|sweep] [--sdk 0.3.0] [--steps step1,step2] [--dry-run] [--queue PATH] [--ws DIR]",
    "  devlab-submit.mjs --list [--queue PATH] [--ws DIR]",
    "",
    `Default shared queue: ${DEFAULT_SHARED_QUEUE_PATH}`,
    lanes.length ? "Lanes (devlab.lanes):" : "No lanes configured (devlab.lanes in loom-distro.json): every submission is refused.",
    ...lanes.map(([n, l]) => `  ${n}: ${l.role}${l.classes.length ? `, classes ${l.classes.join("/")}` : ""}${l.evidenceLadder ? ", abba needs --evidence (all 4 rungs)" : ""}${l.modelCard ? `, model card ${l.modelCard}` : ""}`),
    Object.keys(devlab.devices).length ? `Devices: ${Object.entries(devlab.devices).map(([n, d]) => [n, ...d.aliases].join(" / ")).join(", ")} (first is the default)` : "",
  ].join("\n"));
  process.exit(0);
}

const queuePath = argVal(args, "--queue") || DEFAULT_SHARED_QUEUE_PATH;

if (args.includes("--list")) {
  const pending = sortPendingQueue(loadDevlabQueue(queuePath), devlab.lanes);
  console.log(JSON.stringify({ queuePath, pendingCount: pending.length, pending }, null, 2));
  process.exit(0);
}

try {
  const stepsRaw = argVal(args, "--steps");
  const shapesRaw = argVal(args, "--shapes");
  const evPath = argVal(args, "--evidence");
  const evidence = evPath ? JSON.parse(fs.readFileSync(evPath, "utf-8")) : undefined;
  const shapes = shapesRaw
    ? (shapesRaw.trim().startsWith("[") ? JSON.parse(shapesRaw) : shapesRaw.split(",").map((s) => s.trim()).filter(Boolean))
    : undefined;
  const entry = validateQueueSubmission({
    lane: argVal(args, "--lane") || "",
    device: argVal(args, "--device"),
    jobClass: argVal(args, "--class") || "P1",
    kind: argVal(args, "--kind") || "abba",
    suite: argVal(args, "--suite"),
    kernelName: argVal(args, "--kernel"),
    shapes,
    evidence,
    card: argVal(args, "--card") || "",
    baseCard: argVal(args, "--base"),
    sdk: argVal(args, "--sdk") || "0.3.0",
    source: argVal(args, "--source") || "own",
    label: argVal(args, "--label") || "",
    steps: stepsRaw ? stepsRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
    modelCard: argVal(args, "--model-card"),
  }, devlab);
  if (args.includes("--dry-run")) {
    const dev = entry.device || Object.keys(devlab.devices)[0];
    const runnerLabels = dev ? devlab.devices[dev].runnerLabels : [];
    console.log(JSON.stringify({ dryRun: true, queued: false, queuePath, runnerLabels, entry }, null, 2));
  } else {
    enqueueDevlabItem(entry, queuePath, devlab.lanes[entry.lane]);
    console.log(JSON.stringify({ queued: true, queuePath, entry }, null, 2));
  }
} catch (err) {
  console.error(`devlab-submit: ${err?.message ?? err}`);
  process.exit(2);
}
