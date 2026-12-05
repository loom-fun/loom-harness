/**
 * The research loop's technique list (docs/redesign-2026-11-25.md F3, closed loop): every entry a research round adds
 * gets an id (T1, T2, ...) and lives here, with its estimates: the most it could gain end to end (gainPct), the chance it
 * does (p) and the GPU-hours of its cheapest falsification test (costGpuH). Open techniques are ranked by expected gain
 * per GPU-hour (gainPct x p / costGpuH), so the top of the list is always the best next bet. Rounds re-rate or close them;
 * trials that cite one (loom_try idea: T5) update it: kept with the gain, closed with the measured cause, or tried.
 * The list is rendered into the workspace's KNOWLEDGE.md between markers, regenerated in place: ranked open techniques,
 * kept ones, closed doors (which rounds are told never to re-propose) and facts.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface Technique {
  id: string;
  kind: "fact" | "closed-door" | "mechanism";
  title: string;
  mechanism: string;
  source: string;
  applies: string;
  bound: string;
  test: string;
  rung: number;
  metric?: string;
  gainPct?: number;
  p?: number;
  costGpuH?: number;
  status: "open" | "kept" | "closed" | "fact";
  trials: string[];
  keptGainPct?: number;
  closedReason?: string;
  added: string;
  updated: string;
}

/** GPU-hours of a falsification test by rung, when the round gave no cost: reading, a microbenchmark, a trial, a study. */
export const RUNG_COST = [0.05, 0.25, 1, 4];

const file = (stateDir: string) => path.join(stateDir, "research-techniques.json");

export function readTechniques(stateDir: string): Technique[] {
  try {
    return JSON.parse(fs.readFileSync(file(stateDir), "utf-8"));
  } catch {
    return [];
  }
}

export function writeTechniques(stateDir: string, list: Technique[]): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(`${file(stateDir)}.tmp`, JSON.stringify(list, null, 1));
  fs.renameSync(`${file(stateDir)}.tmp`, file(stateDir));
}

export const nextId = (list: Technique[]) => `T${list.reduce((m, t) => Math.max(m, Number(t.id.slice(1)) || 0), 0) + 1}`;

/** Expected gain per GPU-hour of the cheapest test; undefined without a gain. */
export function score(t: Technique): number | undefined {
  if (t.gainPct === undefined) return undefined;
  return (t.gainPct * (t.p ?? 0.2)) / Math.max(0.05, t.costGpuH ?? RUNG_COST[t.rung] ?? 1);
}

/** Open techniques, best next bet first (those without a gain estimate last, by id). */
export function ranked(list: Technique[]): Technique[] {
  return list.filter((t) => t.status === "open").sort((a, b) => (score(b) ?? -1) - (score(a) ?? -1) || Number(a.id.slice(1)) - Number(b.id.slice(1)));
}

const pct = (x: number) => `${Number.isInteger(x) ? x : x.toFixed(1)}%`;
export const oneLine = (t: Technique) =>
  `${t.id} ${t.title}: ${t.gainPct !== undefined ? `up to ${pct(t.gainPct)}${t.metric ? ` ${t.metric}` : ""}` : "no gain estimate"} (p ${t.p ?? "?"}), cheapest test rung ${t.rung}: ${t.test} (~${t.costGpuH ?? RUNG_COST[t.rung]} GPU-h)`;

const BEGIN = "<!-- loom-research:begin (maintained by research rounds and trial outcomes; edits here are overwritten) -->";
const END = "<!-- loom-research:end -->";

/** The generated block: ranked open techniques, kept, closed doors, facts. */
export function renderBlock(list: Technique[], now: Date): string {
  const open = ranked(list);
  const rows = open.map((t, i) => `| ${i + 1} | ${t.id} | ${t.title} | ${t.gainPct !== undefined ? pct(t.gainPct) : "?"} | ${t.p ?? "?"} | rung ${t.rung}: ${t.test} (~${t.costGpuH ?? RUNG_COST[t.rung]} GPU-h) | ${score(t)?.toFixed(2) ?? "-"} |`);
  const kept = list.filter((t) => t.status === "kept").map((t) => `- ${t.id} ${t.title}: kept in ${t.trials.at(-1) ?? "?"}${t.keptGainPct !== undefined ? `, ${t.keptGainPct >= 0 ? "+" : ""}${t.keptGainPct.toFixed(2)}%` : ""}`);
  const closed = list.filter((t) => t.status === "closed").map((t) => `- ${t.id} ${t.title}: ${t.closedReason ?? "closed"}`);
  const facts = list.filter((t) => t.status === "fact").map((t) => `- ${t.id} ${t.title} (${t.source})`);
  return [
    BEGIN,
    `## Research: open techniques, ranked by expected gain per GPU-hour (updated ${now.toISOString().slice(0, 16).replace("T", " ")} UTC)`,
    "",
    "Score = gain x p / GPU-hours of the cheapest test. Cite one in a trial with loom_try idea: <id>; its outcome updates it.",
    "",
    ...(rows.length ? ["| # | Id | Technique | Gain | p | Cheapest test | Score |", "|---|---|---|---|---|---|---|", ...rows] : ["No open techniques."]),
    ...(kept.length ? ["", "### Kept", ...kept] : []),
    ...(closed.length ? ["", "### Closed doors (never re-proposed)", ...closed] : []),
    ...(facts.length ? ["", "### Facts", ...facts] : []),
    END,
  ].join("\n");
}

/** Replace the generated block in the library (append it the first time). */
export function writeBlock(libFile: string, list: Technique[], now: Date): void {
  let text = "";
  try {
    text = fs.readFileSync(libFile, "utf-8");
  } catch {
    // a new library
  }
  const block = renderBlock(list, now);
  const a = text.indexOf(BEGIN.slice(0, 26));
  const b = text.indexOf(END);
  const next = a >= 0 && b > a ? `${text.slice(0, a)}${block}${text.slice(b + END.length)}` : text.trim() ? `${text.replace(/\n*$/, "\n")}\n${block}\n` : `${block}\n`;
  fs.writeFileSync(libFile, next);
}

export type Outcome = { trial: string; status: string; gainPct?: number; cause?: string };

/**
 * A trial that cited techniques (loom_try idea: T5) updates them: kept with its gain; a rejected, worse or noise result
 * closes it with the measured cause; one the harness could not measure is only recorded as tried. Returns what changed.
 */
export function applyOutcome(list: Technique[], ids: string[], o: Outcome, now: Date): string[] {
  const out: string[] = [];
  for (const id of ids) {
    const t = list.find((x) => x.id === id);
    if (!t || t.status === "fact") continue;
    if (!t.trials.includes(o.trial)) t.trials.push(o.trial);
    t.updated = now.toISOString();
    if (o.status === "kept") {
      t.status = "kept";
      t.keptGainPct = o.gainPct;
      out.push(`${id} kept in ${o.trial}${o.gainPct !== undefined ? ` (${o.gainPct >= 0 ? "+" : ""}${o.gainPct.toFixed(2)}%)` : ""}`);
    } else if (o.status === "rejected" && o.cause && !/^no-op/i.test(o.cause)) {
      t.status = "closed";
      t.closedReason = `closed by ${o.trial}: ${o.cause.slice(0, 200)}`;
      out.push(`${id} closed by ${o.trial}`);
    } else out.push(`${id} tried in ${o.trial} (${o.status})`);
  }
  return out;
}
