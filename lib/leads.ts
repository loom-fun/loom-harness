/**
 * Leads: optimization ideas from other people's published or shipped work, waiting to be tried, each credited to its
 * author (docs/borrowing-ideas.md).
 *
 * Ideas only: a lead is prose (technique, mechanism, preconditions, measured effect) and its provenance. Code is
 * refused at import, so the agent works from the idea and writes its own implementation. Credit follows the result:
 * a trial that names a lead carries its provenance into the ledger, the trial commit and CREDITS.md.
 *
 * Stored as an append-only JSONL file in the state directory: `lead` rows (the cards) and `event` rows (delivered,
 * skipped, parked, kept, tried), so the store is also the record of which sources paid off.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface Provenance {
  url: string;
  /** GitHub login or name, from the source's API, not from a model. */
  author?: string;
  /** SPDX id from the source's API, or "none" when it states none. */
  license?: string;
  /** PR, commit or discussion reference, e.g. "llama.cpp#27062". */
  ref?: string;
  date?: string;
}

export interface Lead {
  id: string;
  title: string;
  /** Kernel-name pattern (regex) of the hot spot it targets, matched against the profile. */
  hotspot?: string;
  /** The technique, in prose. */
  idea: string;
  mechanism?: string;
  preconditions?: string;
  fit?: "applies" | "adapt" | "unknown";
  /** The reported effect with its conditions. */
  evidence?: string;
  credits: Provenance[];
  /** 1 (highest) to 3. */
  priority?: number;
  /**
   * The end-to-end gain its evidence suggests here, on a metric (e.g. {metric: "dec_tps", pct: 15} or pct [15, 25]):
   * for levers with no single hot spot (draft acceptance, tokens per step, skipped work), which a kernel-time ranking
   * cannot see.
   */
  expectedGain?: { metric: string; pct: number | [number, number] };
  /** The class of lever (lib/opportunity.ts): kernel, acceptance, overhead, prefill or other. */
  lever?: "kernel" | "acceptance" | "overhead" | "prefill" | "other";
  /** The research search that found it (lib/research.ts: brief id/search id), so each search's yield is known. */
  research?: string;
}

/** reject: retired by the user or supervisor (e.g. lossy for this port); never offered or ranked again. outcome: what
 * the agent learned trying it (why it did or did not work), for the research planner; the status is unchanged. */
export type LeadAction = "delivered" | "skip" | "park" | "kept" | "tried" | "reject" | "outcome";

interface Row {
  type: "lead" | "event";
  ts: string;
  lead?: Lead;
  id?: string;
  action?: LeadAction;
  reason?: string;
  trial?: string;
}

export interface LeadState {
  lead: Lead;
  status: "new" | "delivered" | "skipped" | "parked" | "kept" | "tried" | "rejected";
  reason?: string;
  trials: string[];
  /** When the card was added. */
  added?: string;
  /** What trying it taught (loom_lead action outcome), oldest first. */
  outcomes?: string[];
}

const file = (stateDir: string) => path.join(stateDir, "leads.jsonl");

function rows(stateDir: string): Row[] {
  let raw = "";
  try {
    raw = fs.readFileSync(file(stateDir), "utf-8");
  } catch {
    return [];
  }
  const out: Row[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // a torn last line is skipped
    }
  }
  return out;
}

function append(stateDir: string, row: Omit<Row, "ts">, now: () => Date): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(file(stateDir), JSON.stringify({ ...row, ts: now().toISOString() }) + "\n");
}

/** Why a card is refused, or undefined. Code in a card defeats the ideas-only rule, so it is refused, not trimmed. */
export function checkLead(l: Partial<Lead>): string | undefined {
  if (!l.id || !/^[A-Za-z0-9._-]+$/.test(l.id)) return "id missing or not [A-Za-z0-9._-]";
  if (!l.title || !l.idea) return "title and idea are required";
  if (!l.credits?.length || l.credits.some((c) => !c.url)) return "every lead needs at least one credit with a url";
  const prose = [l.idea, l.mechanism, l.preconditions, l.evidence].filter(Boolean).join("\n");
  if (/```/.test(prose)) return "contains a code block: leads carry ideas in prose, not code";
  const codeLike = prose.split("\n").filter((s) => /[;{}]\s*$/.test(s.trim()) || /^\s*(#include|template\s*<|__global__|for\s*\(|if\s*\()/.test(s)).length;
  if (codeLike >= 3) return "looks like code (3 or more code-like lines): describe the technique in prose";
  if (l.expectedGain !== undefined) {
    const g = l.expectedGain as any;
    const ok = g && typeof g.metric === "string" && (typeof g.pct === "number" || (Array.isArray(g.pct) && g.pct.length === 2 && g.pct.every((x: unknown) => typeof x === "number")));
    if (!ok) return 'expectedGain must be {"metric": "dec_tps", "pct": 15} or a [low, high] range';
  }
  if (l.hotspot) {
    try {
      new RegExp(l.hotspot);
    } catch {
      return `hotspot is not a valid regex: ${l.hotspot}`;
    }
  }
  return undefined;
}

/**
 * Add cards; returns what was added and what was refused. A known id is skipped, unless `update` is set: then the
 * newer card replaces the content (an expected gain learned later, a corrected mechanism) and its history stays.
 */
export function addLeads(stateDir: string, leads: Partial<Lead>[], now: () => Date = () => new Date(), update = false): { added: string[]; refused: string[] } {
  const known = new Set(rows(stateDir).filter((r) => r.type === "lead").map((r) => r.lead!.id));
  const added: string[] = [];
  const refused: string[] = [];
  for (const l of leads) {
    const why = checkLead(l);
    if (why) {
      refused.push(`${l.id ?? "?"}: ${why}`);
      continue;
    }
    if (known.has(l.id!) && !update) continue;
    append(stateDir, { type: "lead", lead: l as Lead }, now);
    known.add(l.id!);
    added.push(l.id!);
  }
  return { added, refused };
}

export function leadStates(stateDir: string): Map<string, LeadState> {
  const out = new Map<string, LeadState>();
  for (const r of rows(stateDir)) {
    if (r.type === "lead" && r.lead) {
      const prev = out.get(r.lead.id);
      out.set(r.lead.id, prev ? { ...prev, lead: r.lead } : { lead: r.lead, status: "new", trials: [], added: r.ts });
    }
    else if (r.type === "event" && r.id && out.has(r.id)) {
      const s = out.get(r.id)!;
      if (r.trial && !s.trials.includes(r.trial)) s.trials.push(r.trial);
      if (r.action === "outcome") {
        if (r.reason) s.outcomes = [...(s.outcomes ?? []), r.reason];
        continue;
      }
      const status = ({ delivered: "delivered", skip: "skipped", park: "parked", kept: "kept", tried: "tried", reject: "rejected" } as const)[r.action as Exclude<LeadAction, "outcome">];
      // A kept lead stays kept; delivery never downgrades an answer the agent already gave.
      if (s.status === "kept" || (r.action === "delivered" && s.status !== "new")) continue;
      s.status = status;
      if (r.reason) s.reason = r.reason;
    }
  }
  return out;
}

export function recordLead(stateDir: string, id: string, action: LeadAction, extra: { reason?: string; trial?: string } = {}, now: () => Date = () => new Date()): void {
  append(stateDir, { type: "event", id, action, ...extra }, now);
}

/**
 * The next leads to offer: not yet delivered, ranked by priority and by the share of GPU time of the hot spot they
 * target in the current profile. A lead whose hot spot is not in the profile waits behind those whose is.
 */
export function nextLeads(stateDir: string, n: number, profileTop: Array<{ name: string; sharePct: number }> = [], allow: (l: Lead) => boolean = () => true): Lead[] {
  const score = (l: Lead) => {
    let s = 4 - (l.priority ?? 2);
    if (l.hotspot) {
      const re = new RegExp(l.hotspot);
      const share = profileTop.filter((k) => re.test(k.name)).reduce((a, k) => a + k.sharePct, 0);
      s += share > 0 ? share / 10 : -1;
    }
    return s;
  };
  return [...leadStates(stateDir).values()]
    .filter((s) => s.status === "new" && allow(s.lead))
    .map((s) => s.lead)
    .sort((a, b) => score(b) - score(a))
    .slice(0, n);
}

export const creditLine = (c: Provenance) => `${c.author ?? "unknown author"}${c.ref ? ` (${c.ref})` : ""}, ${c.url}`;

/** The first sentence of a text, or its start cut at a word boundary, at most `max` characters. */
export function firstSentence(text: string, max = 160): string {
  const t = text.replace(/\s+/g, " ").trim();
  const m = /^(.+?[.!?])(\s|$)/.exec(t);
  if (m && m[1].length <= max) return m[1];
  if (t.length <= max) return t;
  // Prefer the end of a clause; fall back to a word.
  const clause = Math.max(t.lastIndexOf(";", max), t.lastIndexOf(":", max), t.lastIndexOf(",", max));
  if (clause >= max * 0.5) return `${t.slice(0, clause)}...`;
  const cut = t.slice(0, max - 3);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 1)).replace(/[,;:]$/, "")}...`;
}

/** One lead as the agent sees it. Short form (with trial results): title, the first sentence, and who to credit. */
export function formatLead(l: Lead, full = false): string {
  const head = `[${l.id}] ${l.title}${l.fit && l.fit !== "applies" ? ` (${l.fit})` : ""}`;
  if (!full) return `${head}: ${firstSentence(l.idea)} (credit: ${l.credits.map((c) => c.author ?? c.ref ?? c.url).join(", ")})`;
  const body = [l.idea, l.mechanism && `why: ${l.mechanism}`, l.preconditions && `needs: ${l.preconditions}`, l.evidence && `reported: ${l.evidence}`];
  return [head, ...body.filter(Boolean).map((s) => `  ${s}`), `  credit: ${l.credits.map(creditLine).join("; ")}`].join("\n");
}

/**
 * Offer the next leads (marking them delivered), as text to append to a trial result. Empty when there are none.
 */
export function deliverLeads(stateDir: string, n: number, profileTop: Array<{ name: string; sharePct: number }> = [], now: () => Date = () => new Date(), allow?: (l: Lead) => boolean): string {
  const next = nextLeads(stateDir, n, profileTop, allow);
  if (!next.length) return "";
  for (const l of next) recordLead(stateDir, l.id, "delivered", {}, now);
  return ["leads (ideas from others' work, not their code; loom_lead <id> for details, lead: <id> in loom_try to use one):", ...next.map((l) => `- ${formatLead(l)}`)].join("\n");
}

/**
 * Attribute trials to a lead after the fact (the agent tried it without passing lead:): each trial is recorded as a
 * try, or as kept if its ledger row was kept, so alerts, ranking and credit see it.
 */
export function linkTrials(stateDir: string, id: string, trials: Array<{ label: string; kept: boolean; verdict?: string }>, now: () => Date = () => new Date()): string {
  if (!leadStates(stateDir).has(id)) throw new Error(`no lead ${id}`);
  for (const t of trials) recordLead(stateDir, id, t.kept ? "kept" : "tried", { trial: t.label, reason: t.verdict?.slice(0, 200) }, now);
  return `${id}: linked ${trials.map((t) => `${t.label} (${t.kept ? "kept" : "tried"})`).join(", ")}`;
}

/** Retire a lead: it is never offered, announced or ranked again; the reason is kept with it. */
export function rejectLead(stateDir: string, id: string, reason: string, now: () => Date = () => new Date()): string {
  if (!leadStates(stateDir).has(id)) throw new Error(`no lead ${id}`);
  recordLead(stateDir, id, "reject", { reason }, now);
  return `${id}: rejected (${reason})`;
}

/** Credits for the commit message of a trial that used a lead. */
export function creditTrailer(stateDir: string, id: string | undefined): string {
  if (!id) return "";
  const s = leadStates(stateDir).get(id);
  return s ? `\n\nTechnique from ${s.lead.credits.map(creditLine).join("; ")} (lead ${id})` : "";
}

/** CREDITS.md: kept changes first, then leads tried without a win (also a contribution). */
export function creditsMarkdown(stateDir: string): string {
  const all = [...leadStates(stateDir).values()];
  const kept = all.filter((s) => s.status === "kept");
  const tried = all.filter((s) => s.status === "tried");
  if (!kept.length && !tried.length) return "";
  const item = (s: LeadState) => `- ${s.lead.title} (${s.trials.join(", ")}): ${s.lead.credits.map((c) => `${c.author ?? "unknown"}, [${c.ref ?? c.url}](${c.url})${c.license ? `, ${c.license}` : ""}`).join("; ")}`;
  const out = ["# Credits", "", "Techniques from other people's work that this optimization used. Ideas only: no code was copied.", ""];
  if (kept.length) out.push("## In the result", "", ...kept.map(item), "");
  if (tried.length) out.push("## Tried, not kept", "", ...tried.map(item), "");
  return out.join("\n");
}
