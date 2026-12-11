#!/usr/bin/env node
// Replay the perf screen's stop rule (lib/screen.ts) over existing trial rows before turning boxRun.screen on: which
// verdicts it would change (kept rows it would reject) and how many measured rounds it would have saved.
//
//   node tools/screen-replay.mjs [--pairs 2] [--bar 0] [--slack 1] [--json] LEDGER_OR_WORKSPACE...
//
// A workspace stands for its .loom-distro/experiments.jsonl; rows used: kind variant with at least --pairs rounds.

import * as fs from "node:fs";
import * as path from "node:path";

const { replay } = await import("../lib/screen.ts");
const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  if (i < 0) return dflt;
  const v = Number(args[i + 1]);
  args.splice(i, 2);
  if (!Number.isFinite(v)) throw new Error(`${name} takes a number`);
  return v;
};
const pairs = opt("--pairs", 2);
const barPct = opt("--bar", 0);
const slackPct = opt("--slack", 1);
const json = args.includes("--json");
const files = args.filter((a) => a !== "--json").map((a) => (fs.statSync(a).isDirectory() ? path.join(a, ".loom-distro", "experiments.jsonl") : a));
if (!files.length) {
  console.error("usage: node tools/screen-replay.mjs [--pairs 2] [--bar 0] [--slack 1] [--json] LEDGER_OR_WORKSPACE...");
  process.exit(2);
}
const rows = files.flatMap((f) =>
  fs.existsSync(f)
    ? fs.readFileSync(f, "utf-8").split("\n").flatMap((l) => {
        try {
          const r = JSON.parse(l);
          return r.kind === "variant" ? [r] : [];
        } catch {
          return [];
        }
      })
    : [],
);
const rep = replay(rows, { barPct, slackPct }, pairs);
if (json) console.log(JSON.stringify({ pairs, barPct, slackPct, ...rep }, null, 2));
else {
  console.log(`screen replay: ${pairs} pair(s), reject when best pair + ${slackPct}% < ${barPct}%`);
  console.log(`  ${rep.rows} trial rows with >= ${pairs} rounds; the screen rejects ${rep.rejects}`);
  console.log(`  verdicts it would change (kept, but screened out): ${rep.changed.length}`);
  for (const c of rep.changed) console.log(`    ${c.label ?? "?"}: bound ${c.bestUpperPct}%; was: ${c.verdict}`);
  console.log(`  rounds saved on rows not kept anyway: ${rep.roundsSaved}`);
}
