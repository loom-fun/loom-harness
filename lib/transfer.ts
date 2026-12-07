/**
 * Did a change carried over from a sibling workspace reproduce the gain it had there? A trial whose lever says
 * "transfer from <workspace>/<trial>" (the auto-feed's sibling transfers do) is compared, metric by metric, with the gain
 * the sibling's kept trial measured (from its paired rounds). The result reports the share reproduced, and below
 * `transferCheck.minPct` says the gain did not carry over. A note, not a verdict: the trial is kept or rejected by its
 * own measurement as always.
 *
 * Borrowed from KernelForge's knowledge-base warm start (AMD-AGI/Hyperloom, MIT), which re-measures past solutions on
 * the new task and adopts one only when it reproduces at least 90% of its recorded speedup.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import { Ledger } from "./ledger.ts";
import { configuredSiblings } from "./siblings.ts";
import { type PairedComparison, higherIsBetter } from "./stats.ts";

/** The sibling workspace and trial a lever names ("... transfer from qwen35/t91 ..."), if any. */
export function transferSource(lever: string): { ws: string; trial: string } | undefined {
  const m = /\btransfer from ([\w.-]+)\/(t\d+)\b/i.exec(lever);
  return m ? { ws: m[1], trial: m[2] } : undefined;
}

/** Per metric, the gain in percent (positive = better) a kept trial measured: the geometric mean of its paired ratios. */
export function measuredGains(rounds: Array<{ c: Record<string, number>; t: Record<string, number> }>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of Object.keys(rounds[0]?.c ?? {})) {
    const logs = rounds.map((r) => Math.log(r.t[k] / r.c[k])).filter(Number.isFinite);
    if (!logs.length) continue;
    const ratio = Math.exp(logs.reduce((a, b) => a + b, 0) / logs.length);
    out[k] = ((higherIsBetter(k) ? ratio : 1 / ratio) - 1) * 100;
  }
  return out;
}

/** The gains the named sibling trial measured when it was kept, or undefined when it is not a known kept trial. */
export function claimedGains(cfg: LoomConfig, src: { ws: string; trial: string }): Record<string, number> | undefined {
  const sib = configuredSiblings(cfg).find((s) => path.basename(s) === src.ws);
  const file = sib && path.join(sib, ".loom-distro", "experiments.jsonl");
  if (!file || !fs.existsSync(file)) return undefined;
  const row = new Ledger(file).query({ kind: "variant" }).find((r) => r.label === src.trial && r.verdict === "better" && r.rounds?.length);
  return row ? measuredGains(row.rounds!) : undefined;
}

/** The note for a transferred trial's result: the share of each claimed gain reproduced here. */
export function reproductionNote(src: { ws: string; trial: string }, claimed: Record<string, number>, comparisons: Record<string, PairedComparison>, minPct: number): string | undefined {
  const parts: string[] = [];
  let short = false;
  for (const [k, c] of Object.entries(comparisons)) {
    const was = claimed[k];
    if (was === undefined || was <= 0) continue;
    const here = higherIsBetter(k) ? c.deltaPct : -c.deltaPct;
    const share = (here / was) * 100;
    if (share < minPct) short = true;
    parts.push(`${k} ${share.toFixed(0)}% (here ${here >= 0 ? "+" : ""}${here.toFixed(1)}%, there +${was.toFixed(1)}%)`);
  }
  if (!parts.length) return undefined;
  const head = `Transfer from ${src.ws}/${src.trial} reproduced ${parts.join("; ")}.`;
  return short ? `${head} Below ${minPct}%: the gain did not fully carry over; find out what differs here before building on it.` : head;
}
