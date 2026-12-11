/**
 * The output contracts of a loom_submit recipe's steps (docs/submit.md), parsed into what the harness judges with:
 *   - `LOOM_PAIR {"order":"AB"|"BA","champion":{metric: v, ...},"candidate":{...}}`, one line per pair (bench, screen),
 *     becomes the Round[] that decide() (lib/measure.ts) takes;
 *   - `LOOM_GATE {"name":"...","pass":true|false,"detail":"..."}`, one line per gate; no line means it crashed.
 * Looks run as repeated bench calls with {pairs} and {offset}: pair i of the whole bench (offset + i) should run in
 * order AB when even, BA when odd, so the ABBA alternation continues across looks.
 */

import type { Round } from "./measure.ts";

export interface ParsedPairs {
  rounds: Round[];
  /** Lines that were not valid pairs (bad JSON, no numeric metric in an arm). */
  bad: number;
  /** Pairs whose order is not the one their position asks for (the script ignores {offset}). */
  misordered: number;
}

const numeric = (o: unknown, keep?: Set<string>): Record<string, number> => {
  const out: Record<string, number> = {};
  if (!o || typeof o !== "object") return out;
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) if (typeof v === "number" && Number.isFinite(v) && (!keep || keep.has(k))) out[k] = v;
  return out;
};

/** The LOOM_PAIR lines of a step's output as rounds; `metrics` (when given) are the only ones kept. */
export function parsePairs(out: string, o: { metrics?: string[]; offset?: number; at?: string } = {}): ParsedPairs {
  const keep = o.metrics?.length ? new Set(o.metrics) : undefined;
  const rounds: Round[] = [];
  let bad = 0;
  let misordered = 0;
  for (const m of out.matchAll(/^LOOM_PAIR[ \t]+(.+)$/gm)) {
    let j: any;
    try {
      j = JSON.parse(m[1]);
    } catch {
      bad++;
      continue;
    }
    const champ = numeric(j?.champion, keep);
    const trial = numeric(j?.candidate, keep);
    if (!Object.keys(champ).length || !Object.keys(trial).length) {
      bad++;
      continue;
    }
    const want = ((o.offset ?? 0) + rounds.length) % 2 === 0 ? "AB" : "BA";
    if (j.order && j.order !== want) misordered++;
    rounds.push({ champ, trial, ...(o.at ? { at: o.at } : {}) });
  }
  return { rounds, bad, misordered };
}

export interface GateLine {
  name: string;
  pass: boolean;
  detail?: string;
}

/** The LOOM_GATE lines of a step's output (the last line per name wins). */
export function parseGates(out: string): GateLine[] {
  const by = new Map<string, GateLine>();
  for (const m of out.matchAll(/^LOOM_GATE[ \t]+(.+)$/gm)) {
    try {
      const j = JSON.parse(m[1]);
      if (typeof j?.name !== "string" || typeof j?.pass !== "boolean") continue;
      by.set(j.name, { name: j.name, pass: j.pass, ...(j.detail !== undefined ? { detail: String(j.detail).slice(0, 300) } : {}) });
    } catch {
      // not a gate line
    }
  }
  return [...by.values()];
}

/** The next look: how many pairs to ask for and the offset to continue from; undefined after the last look. */
export function nextLook(looks: number[], done: number): { pairs: number; offset: number; look: number; last: boolean } | undefined {
  const i = looks.findIndex((n) => n > done);
  if (i < 0) return undefined;
  return { pairs: looks[i] - done, offset: done, look: i + 1, last: i === looks.length - 1 };
}

/**
 * A shootout's output (lib/shootout.ts): `LOOM_PAIR {"variant":NAME,...}` lines, one per pair and variant, as rounds per
 * variant (each variant's own ABBA order from 0). Lines naming no listed variant are counted in `bad` of none.
 */
export function parseVariantPairs(out: string, names: string[], o: { metrics?: string[]; at?: string } = {}): Record<string, ParsedPairs> {
  const by: Record<string, string[]> = Object.fromEntries(names.map((n) => [n, []]));
  for (const m of out.matchAll(/^LOOM_PAIR[ \t]+(.+)$/gm)) {
    let v: unknown;
    try {
      v = JSON.parse(m[1])?.variant;
    } catch {
      continue;
    }
    if (typeof v === "string" && by[v]) by[v].push(m[0]);
  }
  return Object.fromEntries(names.map((n) => [n, parsePairs(by[n].join("\n"), o)]));
}
