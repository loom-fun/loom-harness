#!/usr/bin/env node
/**
 * Daily harness canary CLI (Prevention Part 3):
 *   node --disable-warning=ExperimentalWarning scripts/canary.mjs [workspace] [--force]
 */

import * as path from "node:path";
import { loadConfig } from "../lib/config.ts";
import { canaryDue, readCanary, runCanaries } from "../lib/canary.ts";

const args = process.argv.slice(2);
const force = args.includes("--force");
const ws = args.find((a) => !a.startsWith("--"));
const hostCfg = ws ? loadConfig(path.resolve(ws)) : undefined;

if (hostCfg && !force && !canaryDue(hostCfg.stateDir)) {
  const prev = readCanary(hostCfg.stateDir);
  console.log(JSON.stringify({ skipped: true, reason: "canary ran within 24h", last: prev }, null, 2));
  process.exit(prev?.ok ? 0 : 1);
}

const report = await runCanaries({ hostCfg });
console.log(JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
