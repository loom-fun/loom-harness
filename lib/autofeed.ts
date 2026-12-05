/**
 * Harness auto-feed (Item 2; self-contained, directly importable by both loom-distro and loom-lite).
 *
 * When a GPU has been idle longer than `idleMin` (default 5 min) and the queue is empty, generates one cheap,
 * deterministic candidate in fixed priority order:
 *   1. sibling-transfer: knobs kept in a sibling workspace in the last `siblingWindowH` (48 h) that exist in this kit
 *      and have not been tried or kept here yet;
 *   2. stack-remeasure: parked sub-floor stack items ready for re-measurement;
 *   3. knob-sweep: one-knob numeric neighbourhood of the last kept champion's numeric envDiff knobs;
 *   4. calibrate: A/A calibration refresh when missing or stale.
 *
 * All generated candidates are labelled `auto: true` and go through the exact same verification as any other trial.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import { Ledger, type LedgerEntry } from "./ledger.ts";
import { readState } from "./state.ts";
import { readCalibration } from "./calibrate.ts";

export interface AutoFeedConfig {
  enabled: boolean;
  /** Minimum GPU idle minutes before auto-feed fires (default 5). */
  idleMin: number;
  /** Sibling workspace directories to scan for recent kept knobs. */
  siblings: string[];
  /** Lookback window for sibling keeps in hours (default 48). */
  siblingWindowH: number;
  /** Re-calibrate when calibration is older than this many hours (default 24). */
  calMaxAgeH: number;
}

export type AutoFeedKind = "sibling-transfer" | "stack-remeasure" | "knob-sweep" | "calibrate";

export interface AutoFeedCandidate {
  kind: AutoFeedKind;
  lever: string;
  env?: Record<string, string>;
  /** Human-readable provenance (sibling workspace + trial, or champion knob). */
  source: string;
  auto: true;
}

/** Extract env knob names referenced as ${NAME:-...} or NAME= in a build template or kit files. */
export function knownKitKnobs(buildTemplate: string | undefined, extraKnobs: Iterable<string> = []): Set<string> {
  const out = new Set<string>(extraKnobs);
  for (const m of (buildTemplate ?? "").matchAll(/\$\{([A-Z][A-Z0-9_]*)(?::-[^}]*)?\}/g)) out.add(m[1]);
  for (const m of (buildTemplate ?? "").matchAll(/\b([A-Z][A-Z0-9_]{2,})=/g)) out.add(m[1]);
  return out;
}

function triedEnvKeys(rows: LedgerEntry[]): Set<string> {
  const s = new Set<string>();
  for (const r of rows) {
    if (!r.env) continue;
    for (const [k, v] of Object.entries(r.env)) s.add(`${k}=${v}`);
  }
  return s;
}

function readSiblingKeeps(siblingWs: string, cutoffMs: number): Array<{ ws: string; label: string; set: Record<string, string>; ts: string; verdict?: string }> {
  const ledgerPath = path.join(siblingWs, ".loom-distro", "experiments.jsonl");
  if (!fs.existsSync(ledgerPath)) return [];
  const rows = new Ledger(ledgerPath).query({ kind: "variant" });
  const out: Array<{ ws: string; label: string; set: Record<string, string>; ts: string; verdict?: string }> = [];
  for (const r of rows) {
    if (r.verdict !== "better") continue;
    if (Date.parse(r.ts) < cutoffMs) continue;
    const set = (r as any).envDiff?.set as Record<string, string> | undefined;
    if (!r.label || !set || !Object.keys(set).length) continue;
    out.push({ ws: path.basename(siblingWs), label: r.label, set, ts: r.ts, verdict: r.verdict });
  }
  return out.reverse(); // newest first
}

function readParkedStack(stateDir: string): Array<{ trial?: string; lever?: string; env?: Record<string, string> }> {
  const f = path.join(stateDir, "stack.json");
  try {
    const data = JSON.parse(fs.readFileSync(f, "utf-8"));
    return Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [];
  } catch {
    return [];
  }
}

function numericNeighbors(val: string): string[] {
  if (!/^\d+$/.test(val)) return [];
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 1) return [];
  const out: number[] = [];
  // Power of two -> try half and double; otherwise try +/- max(1, round(25%)).
  if ((n & (n - 1)) === 0) {
    if (n / 2 >= 1) out.push(n / 2);
    out.push(n * 2);
  } else {
    const step = Math.max(1, Math.round(n * 0.25));
    if (n - step >= 1) out.push(n - step);
    out.push(n + step);
  }
  return out.map(String);
}

/**
 * Pick one deterministic auto-feed candidate for `cfg` if idle >= `idleMin` and `autoFeed.enabled`.
 * Pure read-only inspection of ledger, sibling ledgers, stack and calibration files.
 */
export function pickAutoFeed(opts: {
  cfg: LoomConfig;
  ledger: Ledger;
  idleMs: number;
  deviceKey?: string;
  extraKnobs?: Iterable<string>;
  now?: number;
}): AutoFeedCandidate | undefined {
  const af = opts.cfg.trial.autoFeed;
  if (!af?.enabled) return undefined;
  const now = opts.now ?? Date.now();
  if (opts.idleMs < (af.idleMin ?? 5) * 60_000) return undefined;

  const rows = opts.ledger.query({ kind: "variant" });
  const tried = triedEnvKeys(rows);
  const st = readState(opts.cfg.stateDir);
  const champEnv: Record<string, string> = {};
  if (st.champion?.label) {
    const crow = rows.find((r) => r.label === st.champion!.label);
    if (crow?.env) Object.assign(champEnv, crow.env);
  }
  const kitKnobs = knownKitKnobs(opts.cfg.commands.build, [...Object.keys(champEnv), ...(opts.extraKnobs ?? [])]);

  // 1. Sibling transfer: knobs kept in a sibling workspace in the last siblingWindowH hours.
  const cutoff = now - (af.siblingWindowH ?? 48) * 3600_000;
  for (const sib of af.siblings ?? []) {
    if (path.resolve(sib) === path.resolve(opts.cfg.workspace)) continue;
    for (const k of readSiblingKeeps(sib, cutoff)) {
      const transferable: Record<string, string> = {};
      for (const [knob, val] of Object.entries(k.set)) {
        if (!kitKnobs.has(knob)) continue;
        if (champEnv[knob] === val) continue;
        if (tried.has(`${knob}=${val}`)) continue;
        transferable[knob] = val;
      }
      if (Object.keys(transferable).length) {
        const desc = Object.entries(transferable).map(([a, b]) => `${a}=${b}`).join(" ");
        return {
          kind: "sibling-transfer",
          lever: `auto: sibling transfer from ${k.ws}/${k.label} (${desc})`,
          env: transferable,
          source: `auto-feed:sibling-transfer:${k.ws}/${k.label}`,
          auto: true,
        };
      }
    }
  }

  // 2. Re-measure parked stack (if >= 2 items parked or any item ready).
  const parked = readParkedStack(opts.cfg.stateDir);
  if (parked.length >= 2) {
    const mergedEnv: Record<string, string> = {};
    for (const p of parked) if (p.env) Object.assign(mergedEnv, p.env);
    return {
      kind: "stack-remeasure",
      lever: `auto: re-measure parked stack (${parked.length} items)`,
      ...(Object.keys(mergedEnv).length ? { env: mergedEnv } : {}),
      source: `auto-feed:stack-remeasure:${parked.length}`,
      auto: true,
    };
  }

  // 3. One-knob numeric neighbourhood sweep of the last kept champion's numeric envDiff knobs.
  const lastKeep = [...rows].reverse().find((r) => r.verdict === "better" && (r as any).envDiff?.set);
  const lastSet = ((lastKeep as any)?.envDiff?.set ?? {}) as Record<string, string>;
  for (const [knob, val] of Object.entries(lastSet)) {
    for (const cand of numericNeighbors(val)) {
      if (champEnv[knob] === cand || tried.has(`${knob}=${cand}`)) continue;
      return {
        kind: "knob-sweep",
        lever: `auto: knob sweep ${knob}=${cand} (around ${lastKeep!.label} ${knob}=${val})`,
        env: { [knob]: cand },
        source: `auto-feed:knob-sweep:${lastKeep!.label}:${knob}=${cand}`,
        auto: true,
      };
    }
  }

  // 4. Calibration refresh when missing or stale (> calMaxAgeH).
  if (opts.deviceKey) {
    const cal = readCalibration(opts.cfg.stateDir, opts.deviceKey);
    const stale = !cal || (now - Date.parse(cal.at)) > (af.calMaxAgeH ?? 24) * 3600_000;
    if (stale) {
      return {
        kind: "calibrate",
        lever: `auto: A/A calibration refresh (${opts.deviceKey})`,
        source: `auto-feed:calibrate:${opts.deviceKey}`,
        auto: true,
      };
    }
  }
  return undefined;
}
