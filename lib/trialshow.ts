/**
 * A trial in full, from the harness's own records, and the champion's package and drift: Neon parsed
 * experiments.jsonl by hand six times and found the champion's package with `ls -td pkgs`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import type { Ledger, LedgerEntry } from "./ledger.ts";
import type { HarnessState } from "./state.ts";

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

export function showTrial(cfg: LoomConfig, ledger: Ledger, label: string): string {
  const row = ledger.query({ kind: "variant" }).filter((r) => r.label === label).at(-1);
  if (!row) return `No trial ${label} in the ledger (queued or running trials appear when they finish).`;
  const hash = row.conditions?.hash as string | undefined;
  const pkg = hash ? path.join(cfg.stateDir, "pkgs", hash.slice(0, 10)) : undefined;
  const rounds = row.rounds ?? [];
  const dropped = rounds.filter((r) => r.tc !== undefined && r.tt !== undefined && Math.abs(r.tc - r.tt) > cfg.measure.armDiffC).length;
  const primary = cfg.measure.primary[0] ?? Object.keys(rounds[0]?.c ?? {})[0];
  const lines = [
    `${label}${row.vs ? ` vs ${row.vs}` : ""}: ${row.verdict ?? "no verdict"}`,
    row.hypothesis ? `hypothesis: ${row.hypothesis}` : "",
    row.probe ? `mechanism: ${row.probe}` : "",
    `stages: ${(row.stages ?? []).map((s) => `${s.name}${s.ok ? "" : " FAIL"} ${Math.round(s.seconds)}s${s.detail ? ` (${s.detail.slice(0, 140)})` : ""}`).join("; ") || "none"}`,
    rounds.length ? `pairs: ${rounds.length} measured, ${dropped} dropped for thermal drift${primary && rounds.every((r) => r.c[primary] !== undefined) ? `; ${primary} champion ${mean(rounds.map((r) => r.c[primary])).toFixed(2)} vs trial ${mean(rounds.map((r) => r.t[primary])).toFixed(2)}` : ""}` : "",
    `metrics: ${Object.entries(row.metrics ?? {}).map(([k, v]) => `${k}=${typeof v === "number" ? v.toFixed(2) : v}`).join(" ") || "none"}`,
    row.kernels?.length ? `kernels: ${row.kernels.map((k) => `${k}${row.limiters?.[k] ? ` (limited by ${row.limiters[k]})` : ""}`).join(", ")}; full compile reports: loom_report ${label} <kernel>` : "",
    row.scope?.length ? `files changed: ${row.scope.slice(0, 8).join(", ")}${row.scope.length > 8 ? ` (+${row.scope.length - 8})` : ""}` : "",
    pkg ? `package: ${fs.existsSync(pkg) ? pkg : `${pkg} (collected: only the champion's and the baseline's packages are kept)`}` : "",
    `source: refs/loom-distro/trials/${label}`,
  ];
  return lines.filter(Boolean).join("\n");
}

/** The champion's package, and how far its numbers drift from what they were when it was kept: the champion arm of
 * the latest trial measured against it, on its first primary metric. */
export function championLines(cfg: LoomConfig, ledger: Ledger, st: HarnessState): string[] {
  const c = st.champion;
  if (!c) return [];
  const out = [`champion package: ${c.pkg ?? "unknown"}${c.measuredOn ? ` (kept on ${c.measuredOn})` : ""}`];
  const k = cfg.measure.primary[0] ?? Object.keys(c.metrics)[0];
  const last = ledger
    .query({ kind: "variant" })
    .filter((r: LedgerEntry) => r.vs === c.label && r.rounds?.length && r.rounds.every((x) => x.c[k] !== undefined))
    .at(-1);
  if (k && last && c.metrics[k]) {
    const now = mean(last.rounds!.map((x) => x.c[k]));
    const pct = ((now - c.metrics[k]) / c.metrics[k]) * 100;
    out.push(`drift: the champion's ${k} measured ${now.toFixed(2)} in ${last.label} against ${c.metrics[k].toFixed(2)} when kept (${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%)${Math.abs(pct) > 2 * cfg.noiseFloorPct ? ": the machine's speed moved; compare trials only with their own champion arm" : ""}`);
  }
  return out;
}
