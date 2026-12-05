#!/usr/bin/env node
/**
 * Distill KLineage lever cards (intent, anchor, carrier, pre, effect, risk) from a workspace's verified keeps.
 * Usage: node --disable-warning=ExperimentalWarning scripts/distill-klineage.mjs <workspace> [--min 103] [--max 205] [--out file.json]
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { distillFromLedgerFile } from "../lib/klineage.ts";

const args = process.argv.slice(2);
const ws = args[0];
if (!ws) {
  console.error("Usage: distill-klineage.mjs <workspace> [--min N] [--max M] [--out path.json]");
  process.exit(2);
}
const getOpt = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const minTrial = getOpt("--min") ? Number(getOpt("--min")) : undefined;
const maxTrial = getOpt("--max") ? Number(getOpt("--max")) : undefined;
const outPath = getOpt("--out");
const expLedger = path.join(ws, ".loom-distro", "experiments.jsonl");
const ledger = fs.existsSync(expLedger) ? expLedger : path.join(ws, ".loom-distro", "ledger.jsonl");
const cards = distillFromLedgerFile(ledger, { workspace: path.basename(ws), minTrial, maxTrial });
const payload = JSON.stringify({ workspace: path.basename(ws), count: cards.length, cards }, null, 2) + "\n";
if (outPath) fs.writeFileSync(outPath, payload);
else process.stdout.write(payload);
