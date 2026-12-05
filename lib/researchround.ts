/**
 * Research rounds (docs/redesign-2026-11-25.md F3): instead of scouts feeding a lead pool that a ranker sorts and the
 * worker is told about, a round is one Opus call that reads what we know and writes at most a few entries to the
 * workspace's KNOWLEDGE.md: a fact, a closed door or a mechanism, each with its source, why it applies to this hardware
 * and model, a bound from our own profile and the cheapest test that would falsify it. No code and no kernel designs:
 * what to try stays the worker's call.
 *
 * A round runs on a schedule (researchRounds.everyH) or for a question (`loom-pi research --question`). It is one
 * `claude -p` call: a fixed prefix (the charter and KNOWLEDGE.md, byte-identical while unchanged, so it stays in the
 * 1-hour prompt cache), then on stdin the champion's profile top, recent outcomes and the questions. It may search and
 * read the web (WebFetch reads a page through a small model, which keeps the Opus context small) and read the
 * workspace; it cannot write anything. The harness checks each entry and appends the good ones; a strategy-level lever
 * with a gain of researchRounds.autoGoalPct or more becomes a `proposal` event with its queue command, which the
 * orchestrator (F2) may add as a goal on its own; every entry becomes a ranked technique (lib/techniques.ts).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import { emitEvent } from "./events.ts";
import { type Runner, tailText } from "./exec.ts";
import { Ledger } from "./ledger.ts";
import { holdsWork } from "./pause.ts";
import { readState } from "./state.ts";
import { post } from "./inbox.ts";
import { cachedReport } from "./loomreport.ts";
import { analyzeProfile, kernelVerdict, loadFamilies, mergeProfiles, parseHalStats, parseProfileMeta, parseTimeline, readRoofline, type Families, type Profile } from "./profile.ts";
import { items as queueItems } from "./workqueue.ts";
import { type Technique, nextId, oneLine, ranked, readTechniques, writeBlock, writeTechniques } from "./techniques.ts";
import { readWorkspaceMemory } from "./workspacemem.ts";

export const KINDS = ["fact", "closed-door", "mechanism"] as const;

export interface Entry {
  kind: (typeof KINDS)[number];
  title: string;
  source: string;
  applies: string;
  bound: string;
  rung: number;
  test: string;
  /** The most it could gain end to end, percent (gain:, or the older lever:); with p and cost it ranks the technique. */
  leverPct?: number;
  metric?: string;
  p?: number;
  costGpuH?: number;
  body: string;
}

interface RoundState {
  lastRoundAt?: string;
  /** Questions already given to a round. */
  questionsSeen?: number;
  rounds?: string[];
}

const stateFile = (cfg: LoomConfig) => path.join(cfg.stateDir, "research-rounds.json");
const questionsFile = (cfg: LoomConfig) => path.join(cfg.stateDir, "research-questions.jsonl");
const logFile = (cfg: LoomConfig) => path.join(cfg.stateDir, "research-rounds.log");

function readRS(cfg: LoomConfig): RoundState {
  try {
    return JSON.parse(fs.readFileSync(stateFile(cfg), "utf-8"));
  } catch {
    return {};
  }
}
function writeRS(cfg: LoomConfig, s: RoundState): void {
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  fs.writeFileSync(`${stateFile(cfg)}.tmp`, JSON.stringify(s));
  fs.renameSync(`${stateFile(cfg)}.tmp`, stateFile(cfg));
}

/** A question for the next round (loom-pi research --question, or the worker's request). */
export function askResearch(cfg: LoomConfig, question: string, who = "user", now = new Date()): void {
  if (!question.trim()) throw new Error("empty question");
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  fs.appendFileSync(questionsFile(cfg), `${JSON.stringify({ ts: now.toISOString(), who, question: question.trim().slice(0, 1000) })}\n`);
}

export function readQuestions(cfg: LoomConfig): Array<{ ts: string; who: string; question: string }> {
  try {
    return fs.readFileSync(questionsFile(cfg), "utf-8").split("\n").filter(Boolean).flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

const CHARTER = `You run one research round for an optimization effort: a model running on Loom on one GPU. You do not
write code, kernels or plans, and you change no files. You read what is already known (the knowledge library below and
the state on stdin), search and read outside sources where they help, and return at most MAX entries that add something
new and checkable. An entry is one of:
- fact: something true of this hardware, toolchain or model that bounds what can work;
- closed-door: a direction that cannot pay here, with the measurement or source that closes it;
- mechanism: how an outside technique gets its gain, described as a mechanism, not as a recipe.
Each entry needs a source (a URL, or a workspace file and line), why it applies to this hardware and model, a bound from
our own profile (what share of the step it could touch, at most), and the cheapest test that would falsify it, with its
rung: 0 reading or arithmetic, 1 a microbenchmark, 2 a trial, 3 a multi-trial study. A technique also gets its estimates:
the most it could gain end to end (gain, with its metric), the chance it does (p) and the GPU-hours of that cheapest test
(cost); the open techniques are ranked by gain x p / cost. Prefer entries that close doors or give bounds. Never repeat
what the library already says and never re-propose a closed door. Nothing worth adding is a fine answer.

Re-rank the open techniques listed on stdin as well: re-estimate any whose numbers the recent outcomes or your sources
change, as <rate id="T3" gain="6%" p="0.2" cost="0.5"/>, and close any that cannot pay, as
<close id="T3">the measurement or source that closes it</close>.

Answer with the entries in exactly this form, nothing between them but blank lines:
<entry kind="fact|closed-door|mechanism" title="one line">
source: ...
applies: ...
bound: ...
test: rung N: ...
gain: none | N% [metric] (the most it could gain end to end)
p: 0.N (the chance it does)
cost: N GPU-h (the cheapest test)
Up to 8 lines of plain prose: the finding, with numbers. No code, no code blocks, no step-by-step instructions.
</entry>
Then one closing paragraph: what you looked at and why these entries.`;

/** The fixed prefix: the charter and the knowledge library, rewritten only when it changes. */
export function writePrefix(cfg: LoomConfig): string {
  let knowledge = "";
  try {
    knowledge = fs.readFileSync(path.resolve(cfg.workspace, cfg.researchRounds.knowledge), "utf-8");
  } catch {
    // no library yet
  }
  const memory = readWorkspaceMemory(cfg.workspace);
  const text = [CHARTER.replace("MAX", String(cfg.researchRounds.maxEntries)), knowledge && `# The knowledge library (${cfg.researchRounds.knowledge})\n\n${knowledge}`, memory].filter(Boolean).join("\n\n");
  const file = path.join(cfg.stateDir, "research-prefix.md");
  let cur: string | undefined;
  try {
    cur = fs.readFileSync(file, "utf-8");
  } catch {
    // first round
  }
  if (cur !== text) {
    fs.mkdirSync(cfg.stateDir, { recursive: true });
    fs.writeFileSync(file, text);
  }
  return file;
}

/** Locate pi-deep-research's extension.ts for `web_search` and `web_extract` under `pi -ne`. */
export function resolveDeepResearchExt(): string | undefined {
  if (process.env.LOOM_PI_DEEP_RESEARCH_EXT) return process.env.LOOM_PI_DEEP_RESEARCH_EXT;
  const agentDir = process.env.PI_CODING_AGENT_DIR
    ? process.env.PI_CODING_AGENT_DIR.replace(/^~(?=$|[\\/])/, os.homedir())
    : path.join(os.homedir(), ".pi", "agent");
  const candidate = path.join(agentDir, "npm", "node_modules", "pi-deep-research", "extension.ts");
  return fs.existsSync(candidate) ? candidate : undefined;
}

/** The command of one round: read-only tools and the web, nothing that writes (`pi` for `provider/id`, else `claude -p`). */
export function roundCommand(cfg: LoomConfig, prefixFile: string): { cmd: string; args: string[]; env: Record<string, string> } {
  const r = cfg.researchRounds;
  if (!r.model) throw new Error("set piModel (or researchRounds.model) in loom-distro.json");
  if (r.model.includes("/")) {
    const webExt = resolveDeepResearchExt();
    const args = ["--print", "--no-session", "-ne", "-nc", "-ns", "--no-mcp"];
    if (webExt) args.push("-e", webExt);
    args.push("--model", r.model);
    if (r.effort) args.push("--thinking", r.effort);
    args.push(
      "--tools",
      webExt ? "read,grep,find,ls,web_search,web_extract" : "read,grep,find,ls",
      "--append-system-prompt",
      prefixFile,
      "Run this research round.",
    );
    return { cmd: "pi", args, env: { PI_SUBAGENT_DEPTH: "1" } };
  }
  const args = ["-p", "--model", r.model];
  if (r.effort) args.push("--effort", r.effort);
  args.push("--no-session-persistence", "--output-format", "text", "--tools", "Read,Grep,Glob,WebSearch,WebFetch", "--allowedTools", "Read,Grep,Glob,WebSearch,WebFetch", "--permission-prompts", "none", "--exclude-dynamic-system-prompt-sections", "--append-system-prompt", fs.readFileSync(prefixFile, "utf-8"));
  return { cmd: "claude", args, env: { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" } };
}

/** Scenario -> [champion metric, roofline.json metric] for a scenario-level roofline fraction (when no family has its own). */
const SCENARIO_METRIC: Record<string, [string, string]> = {
  pf2k: ["pf2k_tps", "prefill_2000"],
  pf8k: ["pf8k_tps", "prefill_8000"],
  pf32k: ["pf32k_tps", "prefill_32000"],
  long32k: ["dec32k_tps", "decode_tps_32k"],
  long64k: ["dec64k_tps", "decode_tps_64k"],
};
/** How much more a prefill scenario's help score weighs while the active queue item is about prefill (the prefill lane). */
export const PREFILL_LANE_WEIGHT = 1.5;

export interface HelpRow {
  scenario: string;
  family: string;
  sharePct: number;
  /** 0..1, or undefined when neither the family nor the scenario has a roofline. */
  roof?: number;
  basis: string;
  score: number;
  verdicts: string[];
}

/**
 * What the profiles say needs help (user request 2026-11-28): the champion's latest cached loom_profile of each scenario
 * (per-family share of the step, roofline fraction, the timeline verdict per hot kernel), the families ranked by
 * share x (1 - roofline fraction) (prefill weighted while the queue is on the prefill lane), the top families as the
 * round's default questions, and KNOWLEDGE.md's closed doors for them. Empty when the champion has no cached profile.
 */
export function profileFocus(cfg: LoomConfig): { text: string; questions: string[]; rows: HelpRow[] } {
  // An unknown roofline fraction counts as all headroom (shown as "1 - ?").
  const none = { text: "", questions: [], rows: [] };
  const champ = readState(cfg.stateDir).champion;
  if (!champ?.pkg) return none;
  const dir = path.join(cfg.stateDir, "profiles");
  let all: string[] = [];
  try {
    all = fs.readdirSync(dir).filter((f) => /^[0-9a-f]{10}\./.test(f) && f.endsWith(".json") && !f.endsWith(".trace.json"));
  } catch {
    return none;
  }
  // Per scenario (dec and dec-timeline are one scenario): the champion's newest profile; with none of the champion's,
  // the newest of any package (an earlier build, named on its line).
  const mine = path.basename(champ.pkg);
  const latest = new Map<string, { file: string; mtime: number; pkg: string }>();
  for (const f of all) {
    const pkg = f.slice(0, 10);
    const scen = f.slice(11, -".json".length).replace(/-timeline$/, "");
    const mtime = fs.statSync(path.join(dir, f)).mtimeMs;
    const cur = latest.get(scen);
    const better = !cur || (pkg === mine && cur.pkg !== mine) || ((pkg === mine) === (cur.pkg === mine) && mtime > cur.mtime);
    if (better) latest.set(scen, { file: f, mtime, pkg });
  }
  if (!latest.size) return none;
  // The champion's metrics: its ledger rows (perf, long, focus parts) and the state's, newest last; a metric it never
  // measured (a long-lane champion has no pf8k) comes from the newest kept champion that did, named.
  const metrics: Record<string, number> = {};
  const from: Record<string, string> = {};
  const vrows = new Ledger(cfg.ledgerPath).query({ kind: "variant" }) as any[];
  for (const r of vrows.filter((x) => /^(better|baseline)/.test(String(x.verdict ?? "")))) for (const [k, v] of Object.entries(r.metrics ?? {})) if (typeof v === "number") [metrics[k], from[k]] = [v, r.label];
  for (const r of vrows.filter((x) => x.label === champ.label)) for (const [k, v] of Object.entries(r.metrics ?? {})) if (typeof v === "number") [metrics[k], from[k]] = [v, champ.label];
  for (const [k, v] of Object.entries(champ.metrics ?? {})) [metrics[k], from[k]] = [v, champ.label];
  const families: Families = loadFamilies(cfg.profile.families, cfg.workspace);
  const rooflineFile = cfg.profile.roofline ? path.resolve(cfg.workspace, cfg.profile.roofline) : undefined;
  const roofline = rooflineFile ? readRoofline(rooflineFile) : undefined;
  let ceilings: Record<string, number> = {};
  try {
    ceilings = Object.fromEntries((JSON.parse(fs.readFileSync(rooflineFile ?? "", "utf-8")).metrics ?? []).filter((m: any) => typeof m.ceiling === "number").map((m: any) => [m.metric, m.ceiling]));
  } catch {
    // no roofline file: no scenario-level fraction
  }
  const active = queueItems(cfg.stateDir).find((i) => i.status === "active");
  const prefillLane = !!active && /prefill|\bpf\d+k/i.test([active.title, active.goal, active.metric].filter(Boolean).join(" "));
  const familyOf = (k: string) => families.find(([, rx]) => rx.test(k))?.[0] ?? k;
  const rows: HelpRow[] = [];
  const L: string[] = [];
  const analyses = new Map<string, { a: ReturnType<typeof analyzeProfile>; texts: string[]; pkg: string }>();
  for (const [scen, { file, pkg }] of [...latest.entries()].sort()) {
    let texts: string[] = [];
    try {
      texts = JSON.parse(fs.readFileSync(path.join(dir, file), "utf-8")).texts ?? [];
    } catch {
      continue;
    }
    const runs = texts.map(parseHalStats).filter((x): x is Profile => !!x);
    if (runs.length) analyses.set(scen, { a: analyzeProfile(mergeProfiles(runs), parseProfileMeta(texts[0]), { families, roofline, familyKinds: cfg.profile.familyKinds }), texts, pkg });
  }
  // Undrafted decode measures each family's bandwidth; drafted decode and c4 read the same weights with the same kernels,
  // so they borrow it (a lower bound on their use of the roofline).
  const d0 = new Map((analyses.get("dec-d0")?.a.families ?? []).filter((f) => f.bwPct !== undefined).map((f) => [f.name, Math.min(1, f.bwPct! / 100)]));
  for (const [scen, { a, texts, pkg }] of analyses) {
    const [metric, ceilingKey] = SCENARIO_METRIC[scen] ?? [];
    const value = metric ? metrics[metric] : undefined;
    const scenRoof = value !== undefined && ceilings[ceilingKey] ? Math.min(1, value / ceilings[ceilingKey]) : undefined;
    const tl = parseTimeline(texts.at(-1) ?? "");
    const verdicts = new Map<string, string[]>();
    for (const k of tl?.top.slice(0, 4) ?? []) {
      const fam = a.families.find((f) => f.kernels.includes(k.name));
      const v = kernelVerdict(k, pkg === mine ? cachedReport(cfg.stateDir, champ, k.name) : undefined, fam?.bwPct);
      if (!v) continue;
      const name = fam?.name ?? familyOf(k.name);
      verdicts.set(name, [...(verdicts.get(name) ?? []), `${k.name}: ${v}`]);
    }
    L.push(`${scen}${pkg === mine ? "" : ` (package ${pkg}: champion ${champ.label} has no ${scen} profile yet)`} (${a.runs} run${a.runs > 1 ? "s" : ""}${tl ? ", timeline" : ""}${a.msPerStep ? `, ${a.msPerStep.toFixed(2)} ms/step` : ""}${scenRoof !== undefined ? `; ${metric} ${value!.toFixed(1)}${from[metric] !== champ.label ? ` (${from[metric]})` : ""} = ${(scenRoof * 100).toFixed(0)}% of its ${ceilingKey} ceiling` : ""}):`);
    for (const f of a.families.slice(0, 6)) {
      const borrowed = f.bwPct === undefined && (scen === "dec" || scen === "c4") ? d0.get(f.name) : undefined;
      const roof = f.bwPct !== undefined ? Math.min(1, f.bwPct / 100) : (borrowed ?? scenRoof);
      const basis = f.bwPct !== undefined ? "family bandwidth" : borrowed !== undefined ? "family bandwidth in dec-d0" : scenRoof !== undefined ? "scenario ceiling" : "roofline unknown";
      const w = prefillLane && scen.startsWith("pf") ? PREFILL_LANE_WEIGHT : 1;
      const v = verdicts.get(f.name) ?? [];
      rows.push({ scenario: scen, family: f.name, sharePct: f.sharePct, ...(roof !== undefined ? { roof } : {}), basis, score: f.sharePct * (1 - (roof ?? 0)) * w, verdicts: v });
      L.push(`  ${f.name}: ${f.sharePct.toFixed(1)}% of the step, roofline ${roof !== undefined ? `${(roof * 100).toFixed(0)}% (${basis})` : "unknown"}${v.map((x) => `\n    -> ${x}`).join("")}`);
    }
  }
  if (!rows.length) return none;
  rows.sort((x, y) => y.score - x.score);
  const ranked = rows.slice(0, 8).map((r, i) => `${i + 1}. ${r.family} in ${r.scenario}: ${r.sharePct.toFixed(1)}% x (1 - ${r.roof !== undefined ? r.roof.toFixed(2) : "?"})${prefillLane && r.scenario.startsWith("pf") ? ` x ${PREFILL_LANE_WEIGHT}` : ""} = ${r.score.toFixed(1)}`);
  const top: HelpRow[] = [];
  for (const r of rows) if (r.score > 0 && !top.some((t) => t.family === r.family) && top.length < 3) top.push(r);
  const doors = closedDoors(cfg, top.map((t) => t.family), families);
  const questions = top.map((t) => `Where help is needed (#${rows.indexOf(t) + 1}): ${t.family} is ${t.sharePct.toFixed(1)}% of ${t.scenario} at ${t.roof !== undefined ? `${(t.roof * 100).toFixed(0)}% of its roofline (${t.basis})` : "an unknown share of its roofline"}${t.verdicts.length ? `; ${t.verdicts[0]}` : ""}. What published work (engines, papers, PRs) cuts this family's time on gfx11-class hardware with these formats, what bounds it here, and which of it is not already a closed door below?`);
  const text = [
    `## Where the time goes (champion ${champ.label}'s latest profile per scenario: per-family share of the step, roofline fraction, timeline verdict per hot kernel)\n${L.join("\n")}`,
    `## Where help is needed (share x (1 - roofline fraction)${prefillLane ? `; the queue is on the prefill lane (${active!.id}), prefill weighted x ${PREFILL_LANE_WEIGHT}` : ""})\n${ranked.join("\n")}`,
    `## Closed doors in ${cfg.researchRounds.knowledge} for these families (never re-propose)\n${top.map((t) => `${t.family}:${(doors.get(t.family) ?? []).map((d) => `\n- ${d}`).join("") || " none recorded"}`).join("\n")}`,
  ].join("\n\n");
  return { text, questions, rows };
}

/**
 * KNOWLEDGE.md's closed doors (a research round's "### Tn closed-door: ..." block, or a bullet under a heading that says
 * closed doors) that name a family: one of its kernels (a g_ name its regex matches) or its name stem (the literal after
 * ^g_ in its regex, at least 3 letters, or a plain-word regex such as "attention").
 */
export function closedDoors(cfg: LoomConfig, names: string[], families: Families): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let text = "";
  try {
    text = fs.readFileSync(path.resolve(cfg.workspace, cfg.researchRounds.knowledge), "utf-8");
  } catch {
    return out;
  }
  const doors: string[] = [];
  let block: string[] | undefined;
  let under = false;
  const flush = () => {
    if (block?.length) doors.push(block.join(" ").replace(/\s+/g, " ").trim());
    block = undefined;
  };
  for (const line of text.split("\n")) {
    if (/^#{1,4} /.test(line) || /^\*\*.*\*\*\s*(\(|$)/.test(line)) {
      flush();
      under = /closed doors?/i.test(line) && !/closed-door:/i.test(line);
      if (/^#{1,4} .*closed-door:/i.test(line)) block = [line.replace(/^#+ /, "")];
      continue;
    }
    if (block) block.push(line);
    else if (under && /^- /.test(line)) doors.push(line.slice(2).trim());
  }
  flush();
  for (const name of names) {
    const rx = families.find(([n]) => n === name)?.[1];
    const stem = rx ? (/^\^?g_([a-z]{3,})/.exec(rx.source)?.[1] ?? (/^[a-z]{4,}$/i.test(rx.source) ? rx.source : undefined)) : undefined;
    const hits = doors.filter((d) => (rx && (d.match(/\bg_[a-z0-9_]+/gi) ?? []).some((k) => rx.test(k))) || (stem && new RegExp(`\\b${stem}`, "i").test(d)));
    if (hits.length) out.set(name, [...new Set(hits)].slice(0, 4).map((d) => (d.length > 260 ? `${d.slice(0, 257)}...` : d)));
  }
  return out;
}

/** The variable part: where the time goes and where help is needed (profileFocus), recent outcomes, and the questions. */
export function roundBrief(cfg: LoomConfig, questions: string[], now: Date, scheduled: boolean): string {
  const ledger = new Ledger(cfg.ledgerPath);
  const champ = readState(cfg.stateDir).champion;
  const rows = ledger.query({ kind: "variant", limit: 15 }) as any[];
  const top = rows.filter((r) => r.label === champ?.label && r.profileTop?.length).at(-1)?.profileTop ?? rows.filter((r) => r.profileTop?.length).at(-1)?.profileTop;
  const outcomes = rows.map((r) => `${r.label} ${r.lever ?? ""}: ${String(r.verdict ?? "").slice(0, 160)}`.trim());
  const focus = profileFocus(cfg);
  // User (and plateau) questions come first; with none pending, the families that need the most help are the questions.
  const qs = questions.length ? questions : focus.questions;
  return [
    `Research round at ${now.toISOString()}${scheduled ? " (scheduled)" : ""}.`,
    `## Champion\n${champ ? `${champ.label}: ${Object.entries(champ.metrics ?? {}).map(([k, v]) => `${k} ${Number(v).toFixed(2)}`).join(", ")}` : "none yet"}`,
    focus.text || `## Where the time goes (profile top of the latest profiled trial)\n${top?.length ? top.map((k: any) => `${k.name} ${Number(k.sharePct).toFixed(1)}%`).join("\n") : "no profile yet"}`,
    `## Recent outcomes (newest last)\n${outcomes.join("\n") || "none"}`,
    `## Questions${!questions.length && qs.length ? " (none asked: where the profiles say help is needed)" : ""}\n${qs.length ? qs.map((q) => `- ${q}`).join("\n") : "none asked: pick what the library and the profile leave most open"}`,
    `## Open techniques, ranked (re-rate or close them)\n${ranked(readTechniques(cfg.stateDir)).map(oneLine).join("\n") || "none yet"}`,
    `## Closed doors (never re-propose)\n${readTechniques(cfg.stateDir).filter((t) => t.status === "closed").map((t) => `${t.id} ${t.title}: ${t.closedReason ?? ""}`).join("\n") || "none"}`,
  ].join("\n\n");
}

/** Entries from the answer, checked: the good ones, and why each other one was refused. */
export function parseEntries(answer: string, max: number): { entries: Entry[]; refused: string[] } {
  const entries: Entry[] = [];
  const refused: string[] = [];
  for (const m of answer.matchAll(/<entry\s+kind="([^"]*)"\s+title="([^"]*)"\s*>([\s\S]*?)<\/entry>/g)) {
    const [, kind, title, inner] = m;
    const field = (k: string) => new RegExp(`^${k}:\\s*(.+)$`, "mi").exec(inner)?.[1]?.trim() ?? "";
    const body = inner.split("\n").filter((l) => l.trim() && !/^(source|applies|bound|test|lever|gain|p|cost):/i.test(l.trim())).join("\n").trim();
    const test = field("test");
    const rung = Number(/rung\s*([0-3])\b/i.exec(test)?.[1] ?? NaN);
    const gainField = field("gain") || field("lever");
    const lever = /(\d+(?:\.\d+)?)\s*%/.exec(gainField)?.[1];
    const metric = /%\s*([a-z][\w]*_tps|[a-z][\w]*)/i.exec(gainField)?.[1];
    const pv = Number(/([01](?:\.\d+)?|\.\d+)/.exec(field("p"))?.[1] ?? NaN);
    const cv = Number(/(\d+(?:\.\d+)?)/.exec(field("cost"))?.[1] ?? NaN);
    const why = !(KINDS as readonly string[]).includes(kind)
      ? `kind ${kind} is not one of ${KINDS.join(", ")}`
      : !title.trim()
        ? "no title"
        : !/https?:\/\/\S+|\b[\w./-]+\.(md|py|ts|json|jsonl|loom)\b|\bxp:\w+|\bt\d+\b/.test(field("source"))
          ? "no checkable source (a URL, a file, an xp: note or a trial)"
          : !field("applies")
            ? "no reason it applies here"
            : !field("bound")
              ? "no bound from our profile"
              : !Number.isFinite(rung)
                ? "no falsification test with a rung 0-3"
                : /```|^\s*(def |for |if |#include|func\.|kernel\b|\d+\.\s+\w+)/m.test(body)
                  ? "it reads as code or a recipe: entries describe, they do not prescribe"
                  : body.length > 1500
                    ? "longer than 8 lines"
                    : undefined;
    if (why) {
      refused.push(`${kind} "${title.slice(0, 80)}": ${why}`);
      continue;
    }
    if (entries.length >= max) {
      refused.push(`${kind} "${title.slice(0, 80)}": over the limit of ${max} entries per round`);
      continue;
    }
    entries.push({ kind: kind as Entry["kind"], title: title.trim(), source: field("source"), applies: field("applies"), bound: field("bound"), rung, test: test.replace(/^rung\s*[0-3]\s*:\s*/i, ""), ...(lever ? { leverPct: Number(lever) } : {}), ...(metric ? { metric } : {}), ...(pv > 0 && pv <= 1 ? { p: pv } : {}), ...(cv > 0 ? { costGpuH: cv } : {}), body });
  }
  return { entries, refused };
}

/** The entries as markdown under the library's research section (created at its end the first time). */
/** The round's entries as a dated section of the library, each under its technique id. */
export function appendEntries(file: string, entries: Array<Entry & { id?: string }>, now: Date): void {
  if (!entries.length) return;
  let text = "";
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch {
    // a new library
  }
  const blocks = entries.map((e) => [`### ${e.id ? `${e.id} ` : ""}${e.kind}: ${e.title}`, `- Source: ${e.source}`, `- Applies: ${e.applies}`, `- Bound: ${e.bound}`, `- Falsify (rung ${e.rung}): ${e.test}`, ...(e.leverPct !== undefined ? [`- Gain: up to ${e.leverPct}%${e.metric ? ` ${e.metric}` : ""}${e.p !== undefined ? `, p ${e.p}` : ""}${e.costGpuH !== undefined ? `, test ~${e.costGpuH} GPU-h` : ""}`] : []), "", e.body].join("\n"));
  fs.writeFileSync(file, `${text.replace(/\n*$/, "\n")}\n## Research round ${now.toISOString().slice(0, 16).replace("T", " ")} UTC\n\n${blocks.join("\n\n")}\n`);
}

/** Re-ratings and closures of listed techniques in a round's answer. */
export function parseRatings(answer: string): { rates: Array<{ id: string; gainPct?: number; p?: number; costGpuH?: number }>; closes: Array<{ id: string; reason: string }> } {
  const num = (v: string | undefined) => (v === undefined ? undefined : Number(/(\d+(?:\.\d+)?)/.exec(v)?.[1] ?? NaN));
  const rates = [...answer.matchAll(/<rate\s+([^>]*?)\/?>/g)].flatMap((m) => {
    const attr = (k: string) => new RegExp(`${k}="([^"]*)"`).exec(m[1])?.[1];
    const id = attr("id");
    if (!id || !/^T\d+$/.test(id)) return [];
    const g = num(attr("gain"));
    const pv = num(attr("p"));
    const c = num(attr("cost"));
    return [{ id, ...(g !== undefined && Number.isFinite(g) ? { gainPct: g } : {}), ...(pv !== undefined && pv > 0 && pv <= 1 ? { p: pv } : {}), ...(c !== undefined && c > 0 ? { costGpuH: c } : {}) }];
  });
  const closes = [...answer.matchAll(/<close\s+id="(T\d+)"\s*>([\s\S]*?)<\/close>/g)].map((m) => ({ id: m[1], reason: m[2].replace(/\s+/g, " ").trim().slice(0, 300) })).filter((c) => c.reason);
  return { rates, closes };
}

/**
 * A plateau: researchRounds.plateauTrials trials or more since the last kept champion, and no round since the trial that
 * made it one. Returns what to tell the round, or undefined.
 */
export function plateauSince(cfg: LoomConfig, lastRoundMs: number | undefined): string | undefined {
  const n = cfg.researchRounds.plateauTrials;
  const champ = readState(cfg.stateDir).champion;
  if (!(n > 0) || !champ?.ts) return undefined;
  const since = (new Ledger(cfg.ledgerPath).query({ kind: "variant" }) as Array<{ ts: string; label?: string }>).filter((r) => Date.parse(r.ts) > Date.parse(champ.ts) && r.label !== champ.label);
  if (since.length < n) return undefined;
  if (lastRoundMs !== undefined && lastRoundMs >= Date.parse(since[n - 1].ts)) return undefined;
  return `${since.length} trials since ${champ.label} was kept (${since.slice(-3).map((r) => r.label).join(", ")} the latest), none kept`;
}

export interface RoundResult {
  ran: boolean;
  why: string;
  entries?: Entry[];
  refused?: string[];
}

/** One round, if one is due (the schedule, or questions waiting) and the day's cap allows it. */
export async function roundOnce(d: { cfg: LoomConfig; run: Runner; now?: () => Date; force?: boolean }): Promise<RoundResult> {
  const { cfg } = d;
  const r = cfg.researchRounds;
  const now = (d.now ?? (() => new Date()))();
  if (!r.enabled) return { ran: false, why: "research rounds are off (researchRounds.enabled)" };
  if (holdsWork(cfg.stateDir)) return { ran: false, why: "the run is paused" };
  const st = readRS(cfg);
  const questions = readQuestions(cfg).slice(st.questionsSeen ?? 0);
  const last = st.lastRoundAt ? Date.parse(st.lastRoundAt) : undefined;
  const scheduled = last === undefined || now.getTime() - last >= r.everyH * 3_600_000;
  const plateau = plateauSince(cfg, last);
  if (!d.force && !questions.length && !scheduled && !plateau) return { ran: false, why: "nothing due" };
  const today = (st.rounds ?? []).filter((t) => now.getTime() - Date.parse(t) < 86_400_000);
  if (today.length >= r.maxPerDay) return { ran: false, why: `${today.length} rounds in the last 24 h (researchRounds.maxPerDay)` };
  const spec = roundCommand(cfg, writePrefix(cfg));
  const qs = [...questions.map((q) => `${q.question} (${q.who})`), ...(plateau ? [`The run is on a plateau: ${plateau}. What bounds or closed doors explain it, and which directions are still open?`] : [])];
  const res = await d.run(spec.cmd, spec.args, { input: roundBrief(cfg, qs, now, scheduled && !qs.length), cwd: cfg.workspace, env: spec.env, timeoutMs: r.timeoutS * 1000 });
  const ok = res.code === 0 && !res.timedOut && res.stdout.trim().length > 0;
  const parsed = ok ? parseEntries(res.stdout, r.maxEntries) : { entries: [], refused: [] };
  if (ok) funnel(cfg, res.stdout, parsed.entries, now);
  const summary = ok ? `${parsed.entries.length} entr${parsed.entries.length === 1 ? "y" : "ies"} added${parsed.entries.length ? `: ${parsed.entries.map((e) => e.title).join("; ")}` : ""}${parsed.refused.length ? `; refused ${parsed.refused.join("; ")}` : ""}` : `failed (${res.timedOut ? "timed out" : `exit ${res.code}`}): ${tailText(res.stderr || res.stdout, 300).replace(/\s+/g, " ")}`;
  fs.appendFileSync(logFile(cfg), `${now.toISOString()} [${questions.length ? `${questions.length} question(s)` : plateau ? "plateau" : scheduled ? "scheduled" : "forced"}] ${summary}\n`);
  writeRS(cfg, { ...st, rounds: [...today, now.toISOString()], ...(ok ? { lastRoundAt: now.toISOString(), questionsSeen: (st.questionsSeen ?? 0) + questions.length } : {}) });
  return { ran: true, why: ok ? "done" : "failed", entries: parsed.entries, refused: parsed.refused };
}

/**
 * Everything a round's answer feeds, with no human step: new entries become techniques (ids T1, T2, ...); re-ratings and
 * closures update the list; the library gets the dated section and the regenerated ranking; the worker is told the new
 * entries and the top 3 bets (researchRounds.tell); a research event lets the orchestrator see it; a new technique whose
 * gain is at least researchRounds.autoGoalPct is a proposal event with the queue command the orchestrator may run.
 */
export function funnel(cfg: LoomConfig, answer: string, entries: Entry[], now: Date): Technique[] {
  const r = cfg.researchRounds;
  const list = readTechniques(cfg.stateDir);
  const added: Technique[] = [];
  for (const e of entries) {
    const t: Technique = {
      id: nextId(list), kind: e.kind, title: e.title, mechanism: e.body, source: e.source, applies: e.applies, bound: e.bound, test: e.test, rung: e.rung,
      ...(e.metric ? { metric: e.metric } : {}), ...(e.leverPct !== undefined ? { gainPct: e.leverPct } : {}), ...(e.p !== undefined ? { p: e.p } : {}), ...(e.costGpuH !== undefined ? { costGpuH: e.costGpuH } : {}),
      status: e.kind === "fact" ? "fact" : e.kind === "closed-door" ? "closed" : "open",
      ...(e.kind === "closed-door" ? { closedReason: `closed door: ${e.bound} (${e.source})` } : {}),
      trials: [], added: now.toISOString(), updated: now.toISOString(),
    };
    list.push(t);
    added.push(t);
  }
  const { rates, closes } = parseRatings(answer);
  for (const x of rates) {
    const t = list.find((y) => y.id === x.id && y.status === "open");
    if (t) Object.assign(t, x, { id: t.id, updated: now.toISOString() });
  }
  for (const x of closes) {
    const t = list.find((y) => y.id === x.id && y.status === "open");
    if (t) Object.assign(t, { status: "closed", closedReason: `closed by a research round: ${x.reason}`, updated: now.toISOString() });
  }
  writeTechniques(cfg.stateDir, list);
  const lib = path.resolve(cfg.workspace, r.knowledge);
  appendEntries(lib, entries.map((e, i) => ({ ...e, id: added[i].id })), now);
  writeBlock(lib, list, now);
  const top = ranked(list).slice(0, 3);
  const news = `${added.length ? `${added.length} new: ${added.map((t) => `${t.id} ${t.title}`).join("; ")}` : "no new entries"}${rates.length ? `; re-rated ${rates.map((x) => x.id).join(", ")}` : ""}${closes.length ? `; closed ${closes.map((x) => x.id).join(", ")}` : ""}`;
  if (added.length || rates.length || closes.length) {
    emitEvent(cfg, "research", `research round: ${news}. Top: ${top.map((t) => t.id).join(", ") || "none"}`.slice(0, 1000));
    if (r.tell) post(cfg.stateDir, `Research round (${r.knowledge} updated): ${news}.${top.length ? ` Best next bets by expected gain per GPU-hour:\n${top.map((t, i) => `${i + 1}. ${oneLine(t)}`).join("\n")}\nCite one with loom_try idea: <id>; its outcome updates the library.` : ""}`, { from: "research round" });
  }
  for (const t of added) {
    if (t.status !== "open" || (t.gainPct ?? 0) < r.autoGoalPct) continue;
    const q = (x: string) => `'${x.replace(/'/g, "'\\''")}'`;
    const cmd = `loom-pi queue add ${q(t.title)} --goal ${q(t.mechanism.split(/(?<=\.)\s/)[0].slice(0, 200))} --metric ${t.metric ?? "dec_tps"} --bound ${q(`up to ${t.gainPct}% (p ${t.p ?? "?"})`)} --detail ${q(`From research ${t.id}; cheapest test rung ${t.rung}: ${t.test}. Cite it: loom_try idea: ${t.id}.`)}`;
    emitEvent(cfg, "proposal", `research ${t.id}: ${t.title}, up to ${t.gainPct}% (p ${t.p ?? "?"}); as a goal: ${cmd}`.slice(0, 1500), { technique: t.id, gainPct: t.gainPct, command: cmd });
  }
  return added;
}

/** The loop of scripts/research-rounds.mjs: a round whenever one is due; it only reads small files in between. */
export async function roundLoop(d: { cfg: LoomConfig; run: Runner; sleep?: (ms: number) => Promise<void>; log?: (s: string) => void }): Promise<void> {
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (;;) {
    const r = await roundOnce(d);
    if (r.ran) d.log?.(`${new Date().toISOString()} ${r.why}: ${(r.entries ?? []).map((e) => e.title).join("; ") || "no entries"}`);
    await sleep(r.why === "failed" ? 1_800_000 : 60_000);
  }
}
