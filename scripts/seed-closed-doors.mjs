// Seed a workspace's closed-door log (idempotent) from its existing ledger: loom_try trials (experiments.jsonl variant
// rows) and rejected lever notes (loom_note kind lever, the path lanes use since 11-30); with --rejected, also from a
// hand-kept REJECTED.md (one door per ## or ### section). Writes to closedDoors.file when set, else
// .loom-distro/closed-doors.jsonl.
//
//   node scripts/seed-closed-doors.mjs [--rejected FILE] WORKSPACE [WORKSPACE...]

import { loadConfig } from "../lib/config.ts";
import { Ledger } from "../lib/ledger.ts";
import { seedClosedDoorsFromLedger } from "../lib/closeddoors.ts";
import { seedDoorsFromLeverNotes, seedDoorsFromRejectedMd } from "../lib/levernotes.ts";

const args = process.argv.slice(2);
const at = args.indexOf("--rejected");
const rejected = at >= 0 ? args.splice(at, 2)[1] : undefined;
const workspaces = args;
if (!workspaces.length || (at >= 0 && !rejected)) {
  console.error("usage: seed-closed-doors.mjs [--rejected REJECTED.md] WORKSPACE [WORKSPACE...]");
  process.exit(2);
}
for (const ws of workspaces) {
  const cfg = loadConfig(ws);
  const ledger = new Ledger(cfg.ledgerPath);
  const res = seedClosedDoorsFromLedger(cfg, ledger);
  const notes = seedDoorsFromLeverNotes(cfg, ledger);
  const md = rejected ? seedDoorsFromRejectedMd(cfg, rejected) : 0;
  console.log(`${ws}: added ${res.added} from trials, ${notes} from lever notes${rejected ? `, ${md} from ${rejected}` : ""}`);
}
