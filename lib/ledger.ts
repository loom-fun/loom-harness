/**
 * The experiment ledger: an append-only JSONL file of what was tried and what
 * happened, kept beside the workspace so it survives compaction, new sessions
 * and handoffs.
 *
 * Two kinds of row matter most. `variant` rows are written by the benchmark
 * tools and carry the conditions (SDK, skills, kit revision, temperature) so a
 * comparison can refuse to mix them. `lever` rows are the agent's own
 * conclusions: a lever, its outcome, the reason and the evidence. A lever is
 * only finished when it has a measured stop reason.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type Kind = "variant" | "lever" | "note" | "consult" | "lab" | "task" | "reclass" | "amend";

/** The start of the verdict of a trial the harness could not measure (no verdict on the change; it may be submitted again). */
export const UNMEASURED = "could not measure";
export type Outcome = "kept" | "rejected" | "inconclusive" | "open";
/** The idea ids a trial row tried (several when stacked; older rows have one). */
export const rowIdeas = (r: LedgerEntry): string[] => r.ideas ?? (r.idea ? [r.idea] : []);

export type NoteKind = "finding" | "gotcha" | "decision" | "handoff" | "idea" | "ceiling";

export interface Conditions {
  sdk?: string;
  skills?: string;
  rev?: string;
  gpu?: string;
  tempC?: number;
  [k: string]: unknown;
}

export interface LedgerEntry {
  id: string;
  ts: string;
  kind: Kind;
  label?: string;
  env?: Record<string, string>;
  /** The trial's own knob change against the champion's env it was merged onto (lib/envmerge.ts). */
  envDiff?: { vs?: string; set: Record<string, string>; removed: string[] };
  conditions?: Conditions;
  /** Why its conditions were corrected after the fact (Ledger.amend). */
  amended?: string;
  metrics?: Record<string, number>;
  /** Spread (MAD percent) per metric, when repeated runs exist. */
  spread?: Record<string, number>;
  stages?: Array<{ name: string; ok: boolean; seconds: number; detail?: string }>;
  /** For lever cards: what kind of idea, the prediction, and the causal explanation (from the agent). */
  principle?: string;
  hypothesis?: string;
  mechanism?: string;
  /** Effective generator knobs: env overrides on top of the build template's ${KNOB:-default} values. */
  knobs?: Record<string, string>;
  /** Source files changed against the champion. */
  scope?: string[];
  /** The candidate's top kernels from its profile: share of GPU time and ms per token. */
  profileTop?: Array<{ name: string; sharePct: number; msPerToken?: number }>;
  /** Kernels that moved outside the declared ones, or in opposite directions (lib/profile.ts sideEffects). */
  sideEffects?: string;
  /** Whether the change engaged and stayed exact (lib/mechanism.ts), as the verdict opened with it. */
  probe?: string;
  /** The champion it was measured against. */
  vs?: string;
  /** kind ceiling: the measured percent of its hardware ceiling (bandwidth or compute) the target reaches. */
  ceilingPct?: number;
  /** The trial's focus (which benchmark its paired rounds ran). */
  focus?: string;
  /** The kernels it declared, and their compile-report limiting resource. */
  kernels?: string[];
  limiters?: Record<string, string>;
  /** Fingerprint of its change (lib/creativity.ts diffSignature), for the novelty check. */
  diffSig?: string[];
  /** Each guard run: verdict, pairs and wall seconds (lib/guards.ts guardCosts orders guards cheapest first from these). */
  guards?: Array<{ name: string; verdict: string; pairs: number; seconds?: number }>;
  /** Registered generator choices the build took from the environment (lib/cleanchoices.ts). */
  dirtyChoices?: string[];
  /** Task rows (finish, release): the package (basename) they were run on; release: the published commit. */
  pkg?: string;
  sha?: string;
  /** The ids of the agent's own ideas (loom_note kind idea) it tried; several when small changes were stacked. */
  ideas?: string[];
  /** Older rows: a single idea id. */
  idea?: string;
  /** Kernel families of its profile: share of GPU time, bandwidth use where known, the kernels in them. */
  profileFamilies?: Array<{ name: string; sharePct: number; bwPct?: number; kernels: string[] }>;
  /** The share of the profiled requests' wall time the GPU was idle (host, launches), percent. */
  profileOverheadPct?: number;
  gate?: "pass" | "fail" | "not-run";
  /** A fix kept or declined under a perf exemption (lib/approval.ts): the reason, the measured deltas, who decided. */
  perfExempt?: { reason: string; deltas: string; decision: "approved" | "declined"; by: string };
  /** A clear win (lib/fasttrack.ts): the metric, its CI lower bound, the bar it cleared and the pairs it took. */
  fastTrack?: { metric: string; lowPct: number; thresholdPct: number; pairs: number };
  /** loom_try summary: one plain sentence for release notes. */
  summary?: string;
  /** A trade accepted under measure.tradeoff (lib/measure.ts decide): resolved gains and losses, percent. */
  trade?: { gains: Array<{ metric: string; pct: number }>; losses: Array<{ metric: string; pct: number }> };
  /** The lead (lib/leads.ts) a trial tried, and its credits. */
  lead?: string;
  credits?: Array<{ url: string; author?: string; license?: string; ref?: string; date?: string }>;
  /** Measured rounds: champion and trial primary metrics, start temperatures, start time. */
  rounds?: Array<{ c: Record<string, number>; t: Record<string, number>; tc?: number; tt?: number; at?: string }>;
  verdict?: string;
  noteKind?: NoteKind;
  /** For an idea: the kernel or family it targets. */
  target?: string;
  /** For an idea: the end-to-end gain the agent expects, on a metric. */
  expectedGain?: { metric: string; pct: number | [number, number] };
  /** Who wrote it: the harness (automatic trial bookkeeping) or the agent (default). */
  source?: "harness" | "agent";
  /** Id of an earlier note this one replaces; the older one is then hidden from summaries. */
  supersedes?: string;
  lever?: string;
  outcome?: Outcome;
  /** Lever notes (lib/levernotes.ts): family keys (@kernel stems, lever:prefix), source class, the target's
   * %-of-roof when recorded, the stage it died at, and the end-to-end gain of a keep, percent. */
  family?: string[];
  sourceClass?: string;
  roofPct?: number;
  stage?: string;
  gainPct?: number;
  reason?: string;
  evidence?: string;
  text?: string;
}

export type NewEntry = Omit<LedgerEntry, "id" | "ts"> & { id?: string; ts?: string };

export interface Query {
  kind?: Kind;
  label?: string;
  text?: string;
  /** Match entries whose env has this key (and, if given, this value). */
  envKey?: string;
  envValue?: string;
  lever?: string;
  limit?: number;
}

export class Ledger {
  readonly file: string;
  private readonly now: () => Date;

  constructor(file: string, now: () => Date = () => new Date()) {
    this.file = file;
    this.now = now;
  }

  append(entry: NewEntry): LedgerEntry {
    const ts = entry.ts ?? this.now().toISOString();
    const id = entry.id ?? `e${Date.parse(ts).toString(36)}${Math.random().toString(36).slice(2, 5)}`;
    const full: LedgerEntry = { ...entry, id, ts };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, JSON.stringify(full) + "\n");
    return full;
  }

  read(): LedgerEntry[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, "utf-8");
    } catch {
      return [];
    }
    const out: LedgerEntry[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // A torn final line from a killed writer is skipped, not fatal.
      }
    }
    // A reclass row (unmeasure()) turns its label's earlier variant rows into unmeasured ones, for every reader; an amend
    // row (amend()) corrects their recorded conditions and keeps the verdict.
    const fix = new Map<string, { conditions: Record<string, unknown>; reason: string }>();
    for (let i = out.length - 1; i >= 0; i--) {
      const e = out[i];
      if (e.kind === "amend" && e.label && e.conditions) {
        const later = fix.get(e.label);
        fix.set(e.label, { conditions: { ...e.conditions, ...(later?.conditions ?? {}) }, reason: later?.reason ?? e.reason ?? "amended" });
      } else if (e.kind === "variant" && e.label && fix.has(e.label)) {
        const f = fix.get(e.label)!;
        out[i] = { ...e, conditions: { ...(e.conditions ?? {}), ...f.conditions } as Conditions, amended: f.reason };
      }
    }
    const why = new Map<string, string>();
    for (let i = out.length - 1; i >= 0; i--) {
      const e = out[i];
      if (e.kind === "reclass" && e.label) why.set(e.label, e.reason ?? "reclassified");
      else if (e.kind === "variant" && e.label && why.has(e.label) && !e.verdict?.startsWith(UNMEASURED)) {
        out[i] = { ...e, verdict: `${UNMEASURED}: ${why.get(e.label)} (recorded as: ${(e.verdict ?? "").slice(0, 200)})` };
      } else if (e.kind === "lever" && e.source === "harness" && e.outcome === "rejected") {
        // The harness's own lever row for that trial ("t71 <row id>") says nothing about the idea either.
        const label = e.evidence?.split(" ")[0];
        if (label && why.has(label)) out[i] = { ...e, outcome: "inconclusive", reason: `${UNMEASURED}: ${why.get(label)} (recorded as: rejected: ${(e.reason ?? "").slice(0, 160)})` };
      }
    }
    return out;
  }

  /**
   * Record that a finished trial was not measured after all (an infrastructure failure found later, e.g. a gate that
   * crashed because the harness did not ship its files): its rows then read as unmeasured, so it counts as neither a
   * rejection nor a near-duplicate, and the same source can be submitted again. The original rows stay in the file.
   */
  unmeasure(label: string, reason: string): LedgerEntry {
    return this.append({ kind: "reclass", label, reason });
  }

  /**
   * Correct what a finished trial's rows record about its conditions, keeping its verdict (e.g. measured on hrx-loom
   * 0.2 while recorded as 0.3: both arms ran on the same SDK, so its deltas stand, but not its absolute numbers).
   */
  amend(label: string, conditions: Record<string, unknown>, reason: string): LedgerEntry {
    return this.append({ kind: "amend", label, conditions, reason } as LedgerEntry);
  }

  query(q: Query = {}): LedgerEntry[] {
    let rows = this.read().filter((e) => {
      if (q.kind && e.kind !== q.kind) return false;
      if (q.label && e.label !== q.label) return false;
      if (q.lever && e.lever !== q.lever) return false;
      if (q.envKey) {
        const v = e.env?.[q.envKey];
        if (v === undefined || (q.envValue !== undefined && v !== q.envValue)) return false;
      }
      if (q.text) {
        const hay = JSON.stringify([e.label, e.lever, e.reason, e.evidence, e.text, e.env, e.verdict]).toLowerCase();
        if (!hay.includes(q.text.toLowerCase())) return false;
      }
      return true;
    });
    if (q.limit) rows = rows.slice(-q.limit);
    return rows;
  }

  /** The newest `variant` row for a label, or undefined. */
  latest(label: string): LedgerEntry | undefined {
    return this.query({ kind: "variant", label }).at(-1);
  }

  /** Notes of the given kinds, newest first, with superseded ones removed. */
  notes(kinds?: NoteKind[]): LedgerEntry[] {
    const all = this.read().filter((e) => e.kind === "note" && e.noteKind);
    const hidden = new Set(all.map((e) => e.supersedes).filter(Boolean));
    return all
      .filter((e) => !hidden.has(e.id) && (!kinds || kinds.includes(e.noteKind!)))
      .reverse();
  }

  /**
   * Current status of every lever: the newest `lever` row for each name.
   * A lever with no row, or only `open` rows, has no stop reason yet.
   */
  levers(): Array<{ lever: string; outcome: Outcome; reason?: string; evidence?: string; ts: string }> {
    const last = new Map<string, LedgerEntry>();
    for (const e of this.read()) if (e.kind === "lever" && e.lever) last.set(e.lever, e);
    return [...last.values()].map((e) => ({
      lever: e.lever!,
      outcome: e.outcome ?? "open",
      reason: e.reason,
      evidence: e.evidence,
      ts: e.ts,
    }));
  }
}

/** Two rows are comparable only if the conditions that change numbers match. */
export function comparable(a?: Conditions, b?: Conditions): { ok: boolean; why?: string } {
  for (const k of ["sdk", "gpu"] as const) {
    if (a?.[k] && b?.[k] && a[k] !== b[k]) return { ok: false, why: `${k} differs (${a[k]} vs ${b[k]})` };
  }
  return { ok: true };
}

const fmt = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));

/** One compact line per row for tool results. */
/** Compact env diff vs champion (`+K=V` added/changed, `-K` removed); empty string if identical. */
export function formatEnvDiff(env?: Record<string, string>, championEnv?: Record<string, string>): string {
  if (!championEnv) {
    return Object.entries(env ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join(",");
  }
  const e = env ?? {};
  const parts: string[] = [];
  for (const [k, v] of Object.entries(e)) {
    if (championEnv[k] !== v) parts.push(`${k}=${v}`);
  }
  for (const k of Object.keys(championEnv)) {
    if (!(k in e)) parts.push(`-${k}`);
  }
  return parts.join(",");
}

/** Cap a verdict string to a single clean line of at most `maxChars` (no multi-line tracebacks). */
export function capVerdict(v: string | undefined, maxChars = 160): string {
  if (!v) return "";
  const oneLine = v
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" | ");
  return oneLine.length > maxChars ? `${oneLine.slice(0, Math.max(1, maxChars - 1))}…` : oneLine;
}

export function formatRow(
  e: LedgerEntry,
  opts: { championEnv?: Record<string, string>; maxVerdictChars?: number } = {},
): string {
  const t = e.ts.slice(5, 16).replace("T", " ");
  if (e.kind === "lever") return `${t} lever ${e.lever} -> ${e.outcome ?? "open"}${e.reason ? `: ${e.reason}` : ""}${e.evidence ? ` [${e.evidence}]` : ""}`;
  if (e.kind === "variant") {
    const m = Object.entries(e.metrics ?? {})
      .map(([k, v]) => `${k}=${fmt(v)}`)
      .join(" ");
    const env = formatEnvDiff(e.env, opts.championEnv);
    const verdict = opts.maxVerdictChars !== undefined ? capVerdict(e.verdict, opts.maxVerdictChars) : e.verdict;
    return `${t} ${e.label}${env ? ` {${env}}` : ""} ${m}${verdict ? ` => ${verdict}` : ""}`;
  }
  return `${t} ${e.kind}${e.label ? ` ${e.label}` : ""}: ${e.text ?? e.verdict ?? ""}`.trimEnd();
}
