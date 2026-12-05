/**
 * E5 (Part 2): KLineage lean lever-card distiller from verified kept trials.
 *
 * Credit: KLineage (§4.1, kernel optimization lineage & transferable lever cards):
 * schema `(intent, anchor, carrier, pre, effect, risk)` distilled directly from verified git keep commits &
 * ledger rows (skipping expensive backward deoptimization).
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface KLineageCard {
  id: string;
  trial: string;
  commit?: string;
  intent: string;
  anchor: string;
  carrier: string;
  pre: string;
  effect: string;
  risk: "bitwise-exact" | "numeric-gated" | "unknown";
}

export interface LedgerKeepLike {
  kind?: string;
  label?: string;
  verdict?: string;
  lever?: string;
  principle?: string;
  hypothesis?: string;
  mechanism?: string;
  commit?: string;
  exact?: boolean;
  focus?: string;
  kernels?: string[];
  envDiff?: { set?: Record<string, string>; removed?: string[] };
  comparisons?: Record<string, { deltaPct?: number; verdict?: string }>;
}

/** Distill one KLineage lever card from a verified kept ledger entry. */
export function distillLeverCard(row: LedgerKeepLike, workspace = ""): KLineageCard | undefined {
  if (row.kind !== "variant") return undefined;
  const v = (row.verdict ?? "").toLowerCase();
  if (v !== "better" && !v.startsWith("kept")) return undefined;
  const trial = row.label ?? "unknown";
  const deltas = Object.entries(row.comparisons ?? {})
    .filter(([, c]) => typeof c?.deltaPct === "number")
    .map(([k, c]) => `${k} ${c.deltaPct! >= 0 ? "+" : ""}${c.deltaPct!.toFixed(2)}%`)
    .slice(0, 4);
  const knobs = Object.entries(row.envDiff?.set ?? {}).map(([k, val]) => `${k}=${val}`);
  const anchor = [
    ...(row.kernels ?? []),
    ...(row.focus ? [`focus:${row.focus}`] : []),
  ].join(", ") || row.lever || "model-wide";
  const carrier = [
    ...(knobs.length ? [`knobs(${knobs.join(",")})`] : []),
    ...(row.commit ? [`commit:${row.commit.slice(0, 8)}`] : []),
  ].join(" + ") || "source-diff";
  return {
    id: `${workspace ? `${workspace}:` : ""}${trial}`,
    trial,
    ...(row.commit ? { commit: row.commit } : {}),
    intent: (row.hypothesis || row.lever || row.principle || "verified optimization").slice(0, 200),
    anchor,
    carrier,
    pre: `platform=linux, device=gfx1151${row.focus ? `, focus=${row.focus}` : ""}`,
    effect: deltas.length ? deltas.join(", ") : row.verdict ?? "kept",
    risk: row.exact === true ? "bitwise-exact" : row.exact === false ? "numeric-gated" : "unknown",
  };
}

/** Distill KLineage lever cards from a workspace's `ledger.jsonl`, optionally filtered to a trial number range `[minTrial, maxTrial]`. */
export function distillFromLedgerFile(
  ledgerPath: string,
  opts: { workspace?: string; minTrial?: number; maxTrial?: number } = {},
): KLineageCard[] {
  if (!fs.existsSync(ledgerPath)) return [];
  const ws = opts.workspace ?? path.basename(path.dirname(path.dirname(ledgerPath)));
  const out: KLineageCard[] = [];
  for (const line of fs.readFileSync(ledgerPath, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    let row: LedgerKeepLike;
    try {
      row = JSON.parse(line) as LedgerKeepLike;
    } catch {
      continue;
    }
    const m = /^t(\d+)$/.exec(row.label ?? "");
    const num = m ? Number(m[1]) : undefined;
    if (opts.minTrial !== undefined && (num === undefined || num < opts.minTrial)) continue;
    if (opts.maxTrial !== undefined && (num === undefined || num > opts.maxTrial)) continue;
    const card = distillLeverCard(row, ws);
    if (card) out.push(card);
  }
  return out;
}
