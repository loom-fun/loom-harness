/**
 * First-class idea sources: sibling workspace transfers & algorithmic lever checklist
 * (Item 5; self-contained, directly importable by both loom-distro and loom-lite).
 *
 * Evidence from the 2026-11-26..30 fleet review: 3 of the top 5 keeps (making up 62% of total gain) were
 * transfers between sibling ports, while 137 scout/lead cards produced 0 trials.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import { Ledger } from "./ledger.ts";

export interface SiblingKeep {
  ws: string;
  trial: string;
  lever: string;
  knobs: Record<string, string>;
  gainText: string;
  ts: string;
}

/** Collect sibling workspace paths from top-level `siblings`, `trial.autoFeed.siblings`, and `closedDoors.siblings`. */
export function configuredSiblings(cfg: LoomConfig): string[] {
  const seen = new Set<string>();
  const self = path.resolve(cfg.workspace);
  const out: string[] = [];
  for (const s of [...(cfg.siblings ?? []), ...(cfg.trial.autoFeed?.siblings ?? []), ...(cfg.closedDoors?.siblings ?? [])]) {
    if (!s) continue;
    const abs = path.resolve(cfg.workspace, s);
    if (abs === self || seen.has(abs)) continue;
    seen.add(abs);
    out.push(abs);
  }
  return out;
}

/** Keeps in sibling workspaces newer than `sinceTs` (ISO string or epoch ms; default last 72h), newest first. */
export function siblingKeepsSince(
  cfg: LoomConfig,
  sinceTs?: string | number,
  now = Date.now(),
  limit = 8,
): SiblingKeep[] {
  const cutoff = sinceTs === undefined ? now - 72 * 3600_000 : (typeof sinceTs === "number" ? sinceTs : Date.parse(sinceTs));
  const out: SiblingKeep[] = [];
  for (const sib of configuredSiblings(cfg)) {
    const ledgerPath = path.join(sib, ".loom-distro", "experiments.jsonl");
    if (!fs.existsSync(ledgerPath)) continue;
    const rows = new Ledger(ledgerPath).query({ kind: "variant" });
    for (const r of rows) {
      if (r.verdict !== "better") continue;
      if (Number.isFinite(cutoff) && Date.parse(r.ts) <= cutoff) continue;
      const set = ((r as any).envDiff?.set ?? {}) as Record<string, string>;
      const m = r.metrics ?? {};
      const metricStr = Object.entries(m)
        .filter(([, v]) => typeof v === "number")
        .slice(0, 3)
        .map(([k, v]) => `${k}=${v.toFixed(1)}`)
        .join(" ");
      out.push({
        ws: path.basename(sib),
        trial: r.label ?? "?",
        lever: (r.summary || (r as any).mechanism || r.text || "").slice(0, 90) || r.label || "keep",
        knobs: set,
        gainText: metricStr,
        ts: r.ts,
      });
    }
  }
  out.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  return out.slice(0, limit);
}

/** One-line-per-keep summary for loom_status. */
export function formatSiblingLedger(keeps: SiblingKeep[]): string[] {
  return keeps.map((k) => {
    const knobStr = Object.entries(k.knobs).map(([a, b]) => `${a}=${b}`).join(" ");
    return `${k.ws}/${k.trial} (${k.ts.slice(5, 16).replace("T", " ")}): ${knobStr ? `[${knobStr}] ` : ""}${k.lever}${k.gainText ? ` (${k.gainText})` : ""}`;
  });
}

export interface AlgorithmicLever {
  axis: "speculation" | "skipped-work" | "layout" | "scheduling";
  title: string;
  e2eEstimatePct: number;
  why: string;
}

/**
 * Algorithmic lever checklist ranked by end-to-end estimate (NOT kernel time share), appended to profile output.
 * Surfaces speculation acceptance / tokens-per-step, skipped work, layout, and scheduling/chunking levers that
 * kernel-share ranking hides.
 */
export function algorithmicChecklist(opts: {
  scenario: string;
  championMetrics?: Record<string, number>;
  draftDepth?: number;
  busyPct?: number;
}): AlgorithmicLever[] {
  const m = opts.championMetrics ?? {};
  const isPrefill = opts.scenario.startsWith("pf");
  const acc = typeof m.dec_acc === "number" ? m.dec_acc : (typeof m.code_acc === "number" ? m.code_acc : undefined);
  const depth = opts.draftDepth ?? 3;
  const items: AlgorithmicLever[] = [];

  if (!isPrefill) {
    // Tokens per step = 1 + depth * acc; raising acceptance by +0.15 or cutting draft cost yields large e2e wins.
    const tpsPerStep = acc !== undefined ? 1 + depth * acc : undefined;
    const specEst = acc !== undefined ? Math.max(4, Math.round(((1 + depth * Math.min(0.95, acc + 0.15)) / (tpsPerStep!) - 1) * 100)) : 12;
    items.push({
      axis: "speculation",
      title: "Speculation acceptance & tokens/step (drafter quality, adaptive width/depth, verify step cost)",
      e2eEstimatePct: specEst,
      why: acc !== undefined
        ? `current acc=${acc.toFixed(3)} (~${tpsPerStep!.toFixed(2)} tok/step at d=${depth}); +0.15 acc or better drafter ≈ +${specEst}% e2e decode`
        : "drafter acceptance & tokens/step multiply EVERY decode kernel uniformly",
    });
  }

  items.push({
    axis: "skipped-work",
    title: "Skipped work & algorithmic elimination (empty-bucket skip, zero-work tiles, redundant norms/copies/barriers)",
    e2eEstimatePct: isPrefill ? 10 : 7,
    why: isPrefill
      ? "prefill MoE routing/empty-expert skip and chunk-level fusion remove whole dispatches rather than tuning inner loops"
      : "skipping inactive experts, empty KV spans, or unnecessary syncs removes full dispatch latency",
  });

  items.push({
    axis: "layout",
    title: "Memory & state layout (contiguous KV/K-page layout, workspace aliasing, coalesced weight/activation reads)",
    e2eEstimatePct: isPrefill ? 9 : 6,
    why: "layout changes cut DRAM round-trips across all layers (e.g. contiguous K-page & workspace aliasing enabled larger prefill chunks)",
  });

  items.push({
    axis: "scheduling",
    title: "Scheduling & chunk/batch capacity (prefill chunk size, concurrent independent dispatches, overlap)",
    e2eEstimatePct: isPrefill ? 12 : 4,
    why: isPrefill
      ? "raising prefill chunk capacity & concurrent independent passes amortizes weight reads across more tokens"
      : "overlapping independent projections/state updates hides per-dispatch latency between memory-bound kernels",
  });

  return items.sort((a, b) => b.e2eEstimatePct - a.e2eEstimatePct);
}

export function formatAlgorithmicChecklist(items: AlgorithmicLever[]): string {
  return [
    "algorithmic lever checklist (ranked by end-to-end estimate, not kernel share):",
    ...items.map((x, i) => `  ${i + 1}. [${x.axis}] ~+${x.e2eEstimatePct}% e2e — ${x.title}\n     ${x.why}`),
  ].join("\n");
}
