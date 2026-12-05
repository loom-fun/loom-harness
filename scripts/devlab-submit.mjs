#!/usr/bin/env node
// Shared multi-workspace DevLab queue submitter (for `inkling2` and `qwen38` lanes).
//
// All jobs share the single DevLab window cap (18/22 overnight, 8/10 morning, 3/4 rush P0-only),
// single shared rate-limit-safe poller (1500/hr budget), and strict 40-char SHA pinning.
// `qwen38` lane is capped at P1/P2 (Inkling P0 always preempts).
//
// Usage:
//   node --disable-warning=ExperimentalWarning scripts/devlab-submit.mjs \
//     --lane qwen38|inkling2 --class P1|P2 --kind abba|gates|profile \
//     --card owner/repo@<40-hex-sha> [--base owner/repo@<40-hex-sha>] \
//     --label short-id [--source own|lead|sweep] [--sdk 0.3.0] [--steps s1,s2] [--queue PATH]
//   node --disable-warning=ExperimentalWarning scripts/devlab-submit.mjs --list [--queue PATH]

import * as fs from "node:fs";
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
if (args.includes("--help") || args.length === 0) {
  console.log([
    "usage:",
    "  devlab-submit.mjs --lane qwen4|qwen38|inkling2 [--device strix|r9700] --class P0|P1|P2|P3 --kind abba|gates|profile|correctness|kbench \\",
    "    --card owner/repo@<40-hex-sha> [--base owner/repo@<40-hex-sha>] --label NAME \\",
    "    [--evidence PATH_TO_JSON] [--kernel KERNEL_NAME --shapes s1,s2] \\",
    "    [--suite prefix_reuse|self_consistency|strict_numeric|all] [--source own|lead|sweep] [--sdk 0.3.0] [--steps step1,step2] [--dry-run] [--queue PATH]",
    "  devlab-submit.mjs --list [--queue PATH]",
    "",
    `Default shared queue: ${DEFAULT_SHARED_QUEUE_PATH}`,
    "Note: qwen4's model card defaults to the candidate card's repo, llama.cpp b1397, supports --device strix (default) or --device r9700 (gfx1201).",
    "Note: qwen38 lane is strictly capped at P1/P2 (Inkling P0 always preempts).",
    "Note: inkling2 --kind abba REQUIRES --evidence <json> with all 4 rungs (loads + pathTaken + kbench + amdahl).",
  ].join("\n"));
  process.exit(0);
}

const queuePath = argVal(args, "--queue") || DEFAULT_SHARED_QUEUE_PATH;

if (args.includes("--list")) {
  const pending = sortPendingQueue(loadDevlabQueue(queuePath));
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
  });
  if (args.includes("--dry-run")) {
    const dev = entry.device || "strix";
    const runnerLabels = dev === "r9700"
      ? ["self-hosted", "devlab-dispatch", "radeon-r9700"]
      : ["strix-halo", "devlab-dispatch", "Linux", "self-hosted"];
    console.log(JSON.stringify({ dryRun: true, queued: false, queuePath, runnerLabels, entry }, null, 2));
  } else {
    enqueueDevlabItem(entry, queuePath);
    console.log(JSON.stringify({ queued: true, queuePath, entry }, null, 2));
  }
} catch (err) {
  console.error(`devlab-submit: ${err?.message ?? err}`);
  process.exit(2);
}
