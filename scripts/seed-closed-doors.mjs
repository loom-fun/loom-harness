// Seed a workspace's .loom-distro/closed-doors.jsonl from its existing experiments.jsonl ledger (idempotent).
//
//   node scripts/seed-closed-doors.mjs WORKSPACE [WORKSPACE...]

import { loadConfig } from "../lib/config.ts";
import { Ledger } from "../lib/ledger.ts";
import { seedClosedDoorsFromLedger } from "../lib/closeddoors.ts";

const workspaces = process.argv.slice(2);
if (!workspaces.length) {
  console.error("usage: seed-closed-doors.mjs WORKSPACE [WORKSPACE...]");
  process.exit(2);
}
for (const ws of workspaces) {
  const cfg = loadConfig(ws);
  const res = seedClosedDoorsFromLedger(cfg, new Ledger(cfg.ledgerPath));
  console.log(`${ws}: added ${res.added}, total ${res.total}`);
}
