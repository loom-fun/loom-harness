/**
 * The research planner: before a scheduled search, a strong model reads the optimization run and writes the brief the
 * scouts execute (lib/scout.ts). Without it the scouts search from the profile and the opportunity map alone, so
 * nothing the run learned (a lead that did not engage and why, a forecast that missed, a search that found nothing)
 * changed where they looked.
 *
 * The planner sees: the opportunity map, progress against targets, recent trials with their verdicts and hypotheses,
 * the leads tried, skipped, parked or rejected with the agent's reasons and outcomes, the agent's own notes, the
 * ranker's calibration and current top candidates, and each earlier search with its yield (leads added, tried, kept).
 * It answers with up to research.maxSearches searches. A search can be anchored on a technique rather than a
 * kernel: "the fastest open implementations of X on any model" with the repositories and files to read, so ideas
 * proven elsewhere (another model's drafter, another engine's adaptive depth) reach this run.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import { formatCandidates, rankCandidates } from "./creativity.ts";
import { leadStates } from "./leads.ts";
import { type Ledger, rowIdeas } from "./ledger.ts";
import { type LeverClass, formatOpportunities, opportunityMap } from "./opportunity.ts";
import { calibration, formatCalibration } from "./ranker.ts";
import { progressMetrics, readState } from "./state.ts";

export interface Search {
  id: string;
  /** What to find out, in a sentence. */
  question: string;
  /** Why now: what in the run points here. */
  why: string;
  lever: LeverClass;
  /** Short search terms, as people title such work. */
  terms: string[];
  /** Repositories to search and read (owner/name): reference implementations of the technique. */
  repos: string[];
  /** Specific files to read, as owner/name:path. */
  paths: string[];
}

export interface Brief {
  id: string;
  ts: string;
  searches: Search[];
  /** What not to search for again (exhausted, lossy, already tried here). */
  avoid: string[];
}

export const PLANNER_ROLE =
  "You direct the research for an LLM inference optimization run: you decide what other people's work the scouts should look for next. You can read the workspace (kernels, generators, notes). Aim at the largest lever that is still open, at what blocked the last attempts, and at techniques proven elsewhere: the fastest open implementations of the same technique on other models and engines are the best source. Do not repeat a search that found nothing unless you change it. Only lossless techniques: the model's weights and outputs must not change.";

const LEVERS = new Set(["kernel", "acceptance", "overhead", "prefill", "other"]);
const file = (cfg: LoomConfig) => path.join(cfg.stateDir, "scout", "briefs.jsonl");

export function readBriefs(cfg: LoomConfig): Brief[] {
  try {
    return fs
      .readFileSync(file(cfg), "utf-8")
      .split("\n")
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as Brief];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

export function storeBrief(cfg: LoomConfig, b: Brief): void {
  fs.mkdirSync(path.dirname(file(cfg)), { recursive: true });
  fs.appendFileSync(file(cfg), `${JSON.stringify(b)}\n`);
}

/** What each earlier search yielded: leads added, tried here, kept. */
export function searchYield(cfg: LoomConfig): Array<{ ref: string; search: Search; added: number; tried: number; kept: number; outcomes: string[] }> {
  const leads = [...leadStates(cfg.stateDir).values()];
  return readBriefs(cfg).flatMap((b) =>
    b.searches.map((s) => {
      const ref = `${b.id}/${s.id}`;
      const mine = leads.filter((l) => l.lead.research === ref);
      return {
        ref,
        search: s,
        added: mine.length,
        tried: mine.filter((l) => l.status === "tried" || l.status === "kept").length,
        kept: mine.filter((l) => l.status === "kept").length,
        outcomes: mine.flatMap((l) => (l.outcomes ?? []).map((o) => `${l.lead.id}: ${o}`)),
      };
    }),
  );
}

/** Parse and check the planner's answer. Malformed searches are refused one by one; the rest stand. */
export function parseBrief(answer: string, cfg: LoomConfig, now = new Date()): { brief?: Brief; refused: string[] } {
  const refused: string[] = [];
  const m = /\{[\s\S]*\}/.exec(answer);
  let j: any;
  try {
    j = m ? JSON.parse(m[0]) : undefined;
  } catch {
    j = undefined;
  }
  if (!j || !Array.isArray(j.searches)) return { refused: ["no JSON with a searches array"] };
  const searches: Search[] = [];
  for (const [i, s] of j.searches.entries()) {
    const id = `s${i + 1}`;
    const terms = (Array.isArray(s?.terms) ? s.terms : []).map(String).map((t: string) => t.trim()).filter((t: string) => t && t.length <= 60).slice(0, 4);
    const repos = (Array.isArray(s?.repos) ? s.repos : []).map(String).filter((r: string) => /^[\w.-]+\/[\w.-]+$/.test(r)).slice(0, 6);
    const paths = (Array.isArray(s?.paths) ? s.paths : []).map(String).filter((p: string) => /^[\w.-]+\/[\w.-]+:[^\s:]+$/.test(p) && !p.includes("..")).slice(0, 4);
    if (!s?.question || (!terms.length && !paths.length)) {
      refused.push(`search ${i + 1}: needs a question and terms or paths`);
      continue;
    }
    searches.push({ id, question: String(s.question).slice(0, 300), why: String(s.why ?? "").slice(0, 400), lever: LEVERS.has(s.lever) ? s.lever : "other", terms, repos, paths });
    if (searches.length >= cfg.research.maxSearches) break;
  }
  if (!searches.length) return { refused };
  const avoid = (Array.isArray(j.avoid) ? j.avoid : []).map(String).slice(0, 10);
  return { brief: { id: `b${now.toISOString().replace(/[-:T]/g, "").slice(0, 12)}`, ts: now.toISOString(), searches, avoid }, refused };
}

export function researchQuestion(cfg: LoomConfig, ledger: Ledger): string {
  const st = readState(cfg.stateDir);
  const pm = progressMetrics(st);
  const progress = Object.entries(st.targets ?? {}).map(([k, t]) => `${k} ${pm[k]?.toFixed(2) ?? "?"} of target ${t}`);
  const trials = ledger.query({ kind: "variant", limit: 20 }).map((r) => {
    const tags = [r.lead ? `lead ${r.lead}` : "", rowIdeas(r).length ? `ideas ${rowIdeas(r).join(",")}` : "", r.focus ? `focus ${r.focus}` : ""].filter(Boolean).join("; ");
    return `- ${r.label}: ${(r.verdict ?? "").slice(0, 160)}${tags ? ` [${tags}]` : ""}${r.hypothesis ? `\n    hypothesis: ${r.hypothesis.slice(0, 200)}` : ""}`;
  });
  const leads = [...leadStates(cfg.stateDir).values()].filter((s) => s.status !== "new" || s.outcomes?.length);
  const leadLines = leads.slice(-25).map((s) => `- ${s.lead.id} [${s.lead.lever ?? "?"}] ${s.lead.title}: ${s.status}${s.reason ? ` (${s.reason.slice(0, 160)})` : ""}${s.outcomes?.length ? `\n    learned: ${s.outcomes.slice(-2).join(" | ").slice(0, 300)}` : ""}`);
  // notes() is newest first: the 15 most recent, oldest of them first.
  const notes = ledger.notes(["finding", "gotcha", "decision", "idea"]).slice(0, 15).reverse().map((n) => `- ${n.noteKind}: ${(n.text ?? "").slice(0, 220)}`);
  const yieldLines = searchYield(cfg).slice(-12).map((y) => `- ${y.search.question} (terms ${y.search.terms.join(", ")}${y.search.repos.length ? `; repos ${y.search.repos.join(", ")}` : ""}): ${y.added} leads, ${y.tried} tried, ${y.kept} kept${y.outcomes.length ? `; learned: ${y.outcomes.slice(-2).join(" | ").slice(0, 200)}` : ""}`);
  const lastAvoid = readBriefs(cfg).at(-1)?.avoid ?? [];
  return [
    `Model: ${cfg.model}. Device: ${cfg.scout.deviceTerms.join(", ") || "unknown"}.${cfg.scout.deviceFacts ? `\nDevice facts: ${cfg.scout.deviceFacts}` : ""}`,
    "",
    formatOpportunities(opportunityMap(cfg, ledger), 8),
    "",
    `Progress (chained same-session gains): ${progress.join("; ") || "no targets set"}`,
    "",
    "Recent trials (newest last):",
    ...(trials.length ? trials : ["- none yet"]),
    "",
    "Leads answered or tried here, with the agent's reasons and what it learned:",
    ...(leadLines.length ? leadLines : ["- none yet"]),
    "",
    "The agent's recent notes:",
    ...(notes.length ? notes : ["- none"]),
    "",
    formatCalibration(calibration(ledger, cfg.stateDir)),
    formatCandidates(rankCandidates(cfg.stateDir, ledger, cfg, st.champion?.label).filter((c) => !c.masked), 6),
    "",
    "Earlier searches and what they yielded:",
    ...(yieldLines.length ? yieldLines : ["- none yet"]),
    ...(lastAvoid.length ? ["", `Last brief said to avoid: ${lastAvoid.join("; ")}`] : []),
    "",
    `Write the research brief: up to ${cfg.research.maxSearches} searches, most valuable first. For each, the question, why the`,
    "run points there now, the lever, 1-4 short search terms (as people title pull requests: \"draft acceptance\",",
    "\"adaptive draft length\", \"moe gemv\"), and, when you know them, the repositories (owner/name) with the fastest",
    "implementations of the technique on any model, and specific files to read (owner/name:path). Prefer a technique",
    "proven elsewhere to a kernel micro-tweak when the map says its lever is larger. Say what to avoid. JSON only:",
    '{"searches": [{"question": "...", "why": "...", "lever": "kernel|acceptance|overhead|prefill|other", "terms": ["..."], "repos": ["owner/name"], "paths": ["owner/name:docs/file.md"]}], "avoid": ["..."]}',
  ].join("\n");
}
