/**
 * Shadow mode for loom_submit's verdict (docs/submit.md; tools/submit-shadow.mjs). Before a lane is switched to a
 * recipe, replay the recipe's keep rule over the lane's own past A/B results, without running anything, and compare
 * with what the lane decided by hand (its `loom_note kind:lever` rows). Every disagreement is read before switching.
 *
 * The core is project-neutral: a lever row names its evidence files; per-project converters (pluggable, e.g.
 * templates/recipes/qwen4/shadow-converters.mjs) turn a result file into pairs or a gate result; the verdict is decide()
 * (lib/measure.ts) plus the recipe's keep rule: recipeVerdict calls loom_submit's own judgeLook (lib/submitverdict.ts)
 * as at the last look, so the replay and the runner cannot disagree.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveConfig } from "./config.ts";
import { type Decided, decide, fmtPct } from "./measure.ts";
import { higherIsBetter } from "./stats.ts";
import type { Recipe } from "./recipe.ts";
import { judgeLook } from "./submitverdict.ts";

export interface Pair {
  order?: "AB" | "BA";
  champion: Record<string, number>;
  candidate: Record<string, number>;
}

export interface GateResult {
  name: string;
  pass: boolean;
  detail?: string;
}

/** Reads one project's result files. Each hook returns undefined for a file that is not its shape. */
export interface Converter {
  name: string;
  pairs?: (json: unknown, file: string) => Pair[] | undefined;
  gate?: (json: unknown, file: string) => GateResult | undefined;
  /** Files next to a named one that belong to the same measurement (a gate report beside its A/B), read after it. */
  related?: (file: string) => string[];
}

export interface KeepRule {
  primary: string[];
  /** bench.lowerIsBetter. The replay also reads names the trial runner reads as lower-is-better (_ms, ...): past files declare nothing. */
  lowerIsBetter?: string[];
  noiseFloorPct: number;
  maxRegressPct: number;
  requireGates: string[];
}

export type Outcome = "kept" | "rejected" | "inconclusive";

export interface RecipeVerdict {
  verdict: Outcome;
  reason: string;
  /** The primary metrics used: the recipe's that the file has, else (none of them measured) every metric of the file. */
  primary: string[];
  primaryFrom: "recipe" | "file";
  /** The required gates: all passed, one failed, or not all on record. */
  gate: "pass" | "fail" | "n/a";
  pairs: number;
  decided: Decided;
}

/** The keep rule of a recipe (docs/submit.md `bench.primary` and `keep`). */
export function ruleFromRecipe(recipe: any): KeepRule {
  return {
    primary: [...(recipe?.bench?.primary ?? [])],
    lowerIsBetter: [...(recipe?.bench?.lowerIsBetter ?? [])],
    noiseFloorPct: recipe?.keep?.noiseFloorPct ?? 0.5,
    maxRegressPct: recipe?.keep?.maxRegressPct ?? 2,
    requireGates: [...(recipe?.keep?.requireGates ?? [])],
  };
}

/** Mean paired change of a metric in percent, positive is better (geometric mean of the pair ratios). */
export function meanGainPct(pairs: Pair[], k: string): number {
  const logs = pairs.filter((p) => p.champion[k] > 0 && p.candidate[k] > 0).map((p) => Math.log(p.candidate[k] / p.champion[k]));
  if (!logs.length) return NaN;
  const pct = (Math.exp(logs.reduce((a, b) => a + b, 0) / logs.length) - 1) * 100;
  return higherIsBetter(k) ? pct : -pct;
}

/**
 * The recipe's verdict over pairs: reject on a failed required gate; otherwise loom_submit's judgeLook at the last look
 * (keep when every primary metric is resolved better; reject a worse primary, a confident regression of any metric
 * beyond maxRegressPct, or no gain; inconclusive when it cannot resolve). allPrimary false: decide()'s own rule (one
 * primary better is enough), for comparison. A keep whose required gates are not on record says so (gate "n/a").
 */
export function recipeVerdict(pairs: Pair[], rule: KeepRule, gates: GateResult[] = [], opts: { allPrimary?: boolean } = {}): RecipeVerdict {
  const allPrimary = opts.allPrimary ?? true;
  const present = new Set<string>();
  for (const p of pairs) for (const k of Object.keys(p.candidate)) if (k in p.champion) present.add(k);
  const fromRecipe = rule.primary.filter((k) => present.has(k));
  const primary = fromRecipe.length ? fromRecipe : [...present].sort();
  const cfg = resolveConfig({ noiseFloorPct: rule.noiseFloorPct, measure: { primary } }, { cwd: os.tmpdir() });
  const rounds = pairs.map((p) => ({ champ: p.champion, trial: p.candidate }));
  const lower = [...new Set([...(rule.lowerIsBetter ?? []), ...[...present].filter((k) => !higherIsBetter(k))])];
  const recipe = { bench: { primary, lowerIsBetter: lower, looks: [Math.max(1, pairs.length)], metrics: [], cmd: "" }, keep: { noiseFloorPct: rule.noiseFloorPct, maxRegressPct: rule.maxRegressPct, requireGates: rule.requireGates } } as unknown as Recipe;
  const lenient = decide(rounds, cfg, 0.95, {}, (k) => !lower.includes(k));
  const j = allPrimary ? judgeLook(rounds, cfg, recipe, {}, true) : undefined;
  const decided = j?.decided ?? lenient;
  const required = rule.requireGates.map((n) => gates.find((g) => g.name === n));
  const gate: RecipeVerdict["gate"] = required.some((g) => g && !g.pass) ? "fail" : required.every((g) => g?.pass) ? "pass" : "n/a";
  const base = { primary, primaryFrom: fromRecipe.length ? ("recipe" as const) : ("file" as const), gate, pairs: decided.pairs, decided };
  const failed = required.find((g) => g && !g.pass);
  if (failed) return { ...base, verdict: "rejected", reason: `gate ${failed.name} failed${failed.detail ? ` (${failed.detail})` : ""}` };
  const gatesNote = gate === "n/a" ? `; gates ${rule.requireGates.join(", ")} not on record` : "";
  if (j) {
    if (j.state === "keep") return { ...base, verdict: "kept", reason: j.why + gatesNote };
    if (j.state === "inconclusive" || j.state === "continue") return { ...base, verdict: "inconclusive", reason: j.why };
    return { ...base, verdict: "rejected", reason: j.why };
  }
  if (lenient.verdict === "worse") return { ...base, verdict: "rejected", reason: lenient.reason };
  if (lenient.verdict === "inconclusive") return { ...base, verdict: "inconclusive", reason: lenient.reason };
  if (lenient.verdict === "noise") return { ...base, verdict: "rejected", reason: `no gain: ${lenient.reason}` };
  return { ...base, verdict: "kept", reason: lenient.reason + gatesNote };
}

export interface LeverRow {
  workspace: string;
  lever: string;
  outcome: string;
  ts?: string;
  /** Local files the row names (artifact, evidence, reason), in the order named. */
  files: string[];
}

/** A workspace's lever rows (.loom-distro/experiments.jsonl kind lever) and the local JSON files each names. */
export function leverRows(workspace: string): LeverRow[] {
  const ledger = path.join(workspace, ".loom-distro", "experiments.jsonl");
  if (!fs.existsSync(ledger)) return [];
  const out: LeverRow[] = [];
  for (const line of fs.readFileSync(ledger, "utf-8").split("\n")) {
    let r: any;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r?.kind !== "lever" || !r.lever) continue;
    const named = [r.artifact?.path, ...`${r.evidence ?? ""} ${r.reason ?? ""}`.matchAll(/(?<![:\w])[\w./~-]+\.json\b/g)].flatMap((m) => (m ? [typeof m === "string" ? m : m[0]] : []));
    const files: string[] = [];
    for (const n of named) {
      const p = n.startsWith("~/") ? path.join(os.homedir(), n.slice(2)) : path.isAbsolute(n) ? n : path.join(workspace, n);
      if (fs.existsSync(p) && fs.statSync(p).isFile() && !files.includes(p)) files.push(p);
    }
    out.push({ workspace, lever: String(r.lever), outcome: String(r.outcome ?? ""), ts: r.ts, files });
  }
  return out;
}

export interface ShadowItem {
  row: LeverRow;
  /** The file the pairs came from, and the converter that read it. */
  source?: string;
  converter?: string;
  pairs: Pair[];
  gates: GateResult[];
  strict?: RecipeVerdict;
  /** decide()'s own rule (one primary resolved better is enough), for comparison. */
  lenient?: RecipeVerdict;
  /** The lanes' rule of thumb (every primary metric up in every pair, nothing down more than maxRegressPct). */
  signs?: Outcome;
}

/** The lanes' rule of thumb, for comparison: keep when every primary metric is up in every pair and no metric is down
 * more than maxRegressPct (and no required gate failed); reject otherwise. No confidence interval, no noise floor. */
export function signVerdict(pairs: Pair[], rule: KeepRule, gates: GateResult[] = []): Outcome {
  if (rule.requireGates.some((n) => gates.find((g) => g.name === n && !g.pass))) return "rejected";
  const present = new Set<string>();
  for (const p of pairs) for (const k of Object.keys(p.candidate)) if (k in p.champion) present.add(k);
  if ([...present].some((k) => meanGainPct(pairs, k) < -rule.maxRegressPct)) return "rejected";
  const fromRecipe = rule.primary.filter((k) => present.has(k));
  const primary = fromRecipe.length ? fromRecipe : [...present];
  const up = (p: Pair, k: string) => !(k in p.champion && k in p.candidate) || (higherIsBetter(k) ? p.candidate[k] > p.champion[k] : p.candidate[k] < p.champion[k]);
  return pairs.every((p) => primary.every((k) => up(p, k))) ? "kept" : "rejected";
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return undefined;
  }
}

/** Each lever row with its pairs (the first named file a converter reads pairs from) and gates (every file read as one). */
export function shadowItems(workspaces: string[], converters: Converter[], rule: KeepRule): ShadowItem[] {
  const items: ShadowItem[] = [];
  const seen = new Set<string>();
  for (const ws of workspaces) {
    for (const row of leverRows(ws)) {
      const item: ShadowItem = { row, pairs: [], gates: [] };
      const files = [...row.files];
      for (const f of row.files) for (const c of converters) for (const r of c.related?.(f) ?? []) if (!files.includes(r) && fs.existsSync(r)) files.push(r);
      for (const f of files) {
        const j = readJson(f);
        if (j === undefined) continue;
        for (const c of converters) {
          const g = c.gate?.(j, f);
          if (g && !item.gates.some((x) => x.name === g.name)) item.gates.push(g);
          if (item.pairs.length) continue;
          const p = c.pairs?.(j, f);
          if (p?.length) Object.assign(item, { pairs: p, source: f, converter: c.name });
        }
      }
      const key = `${ws}\0${row.lever}\0${row.outcome}\0${item.source ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (item.pairs.length) {
        item.strict = recipeVerdict(item.pairs, rule, item.gates);
        item.lenient = recipeVerdict(item.pairs, rule, item.gates, { allPrimary: false });
        item.signs = signVerdict(item.pairs, rule, item.gates);
      }
      items.push(item);
    }
  }
  return items;
}

export interface ShadowCounts {
  levers: number;
  /** Lever rows with machine-readable A/B output (pairs). */
  replayed: number;
  agree: number;
  disagree: number;
  /** The recipe would not have decided (more pairs, or the agent). */
  recipeInconclusive: number;
  /** The lane itself did not decide (inconclusive, open). */
  laneUndecided: number;
}

const laneOutcome = (o: string): Outcome | undefined => (o === "kept" || o === "rejected" || o === "inconclusive" ? o : undefined);

export function shadowCounts(items: ShadowItem[], which: "strict" | "lenient" | "signs" = "strict"): ShadowCounts {
  const c: ShadowCounts = { levers: items.length, replayed: 0, agree: 0, disagree: 0, recipeInconclusive: 0, laneUndecided: 0 };
  for (const it of items) {
    const v = which === "signs" ? (it.signs ? { verdict: it.signs } : undefined) : it[which];
    if (!v) continue;
    c.replayed++;
    const lane = laneOutcome(it.row.outcome);
    if (lane !== "kept" && lane !== "rejected") c.laneUndecided++;
    else if (v.verdict === "inconclusive") c.recipeInconclusive++;
    else if (v.verdict === lane) c.agree++;
    else c.disagree++;
  }
  return c;
}

const rel = (f: string) => f.replace(os.homedir(), "~");
const evidence = (it: ShadowItem, v: RecipeVerdict) => {
  const pp = v.primary.slice(0, 6).map((k) => {
    const c = v.decided.comparisons[k];
    return c ? `${k} ${fmtPct(c.deltaPct)} [${fmtPct(c.ciLowPct)}, ${fmtPct(c.ciHighPct)}]` : k;
  });
  return `${v.pairs} pairs; primary (${v.primaryFrom}): ${pp.join("; ")}${v.primary.length > 6 ? "; ..." : ""}; gates ${it.gates.map((g) => `${g.name} ${g.pass ? "pass" : "FAIL"}`).join(", ") || "none on record"}`;
};

/** The report: counts under the recipe's rule and decide()'s, then every disagreement and every undecided item. */
export function shadowReport(items: ShadowItem[], opts: { title?: string; rule: KeepRule }): string {
  const s = shadowCounts(items, "strict");
  const l = shadowCounts(items, "lenient");
  const g = shadowCounts(items, "signs");
  const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "n/a");
  const lines = [
    `# ${opts.title ?? "loom_submit shadow replay"}`,
    "",
    `Keep rule: primary ${opts.rule.primary.join(", ") || "(file's metrics)"}; noise floor ${opts.rule.noiseFloorPct}%; reject below -${opts.rule.maxRegressPct}%; gates ${opts.rule.requireGates.join(", ") || "none"}.`,
    "",
    "| | recipe rule (every primary better) | decide() (one primary better) | lanes' rule of thumb (signs, no CI) |",
    "|---|---:|---:|---:|",
    `| lever rows | ${s.levers} | ${l.levers} | ${g.levers} |`,
    `| with A/B pairs on record | ${s.replayed} | ${l.replayed} | ${g.replayed} |`,
    `| agree with the lane | ${s.agree} | ${l.agree} | ${g.agree} |`,
    `| disagree | ${s.disagree} | ${l.disagree} | ${g.disagree} |`,
    `| rule inconclusive (more pairs or the agent) | ${s.recipeInconclusive} | ${l.recipeInconclusive} | ${g.recipeInconclusive} |`,
    `| lane itself undecided | ${s.laneUndecided} | ${l.laneUndecided} | ${g.laneUndecided} |`,
    `| agreement where both decided | ${pct(s.agree, s.agree + s.disagree)} | ${pct(l.agree, l.agree + l.disagree)} | ${pct(g.agree, g.agree + g.disagree)} |`,
    "",
  ];
  const section = (title: string, pick: (it: ShadowItem) => boolean) => {
    const its = items.filter((it) => it.strict && pick(it));
    lines.push(`## ${title} (${its.length})`, "");
    for (const it of its) {
      const v = it.strict!;
      lines.push(`- **${path.basename(it.row.workspace)} / ${it.row.lever}**: lane ${it.row.outcome}, recipe ${v.verdict} (decide() alone: ${it.lenient?.verdict}; signs: ${it.signs}). ${v.reason}`);
      lines.push(`  - ${evidence(it, v)}; from ${rel(it.source!)} (${it.converter})`);
    }
    lines.push("");
  };
  section("Disagreements", (it) => (it.row.outcome === "kept" || it.row.outcome === "rejected") && it.strict!.verdict !== "inconclusive" && it.strict!.verdict !== it.row.outcome);
  section("Recipe inconclusive where the lane decided", (it) => (it.row.outcome === "kept" || it.row.outcome === "rejected") && it.strict!.verdict === "inconclusive");
  section("Agreements", (it) => (it.row.outcome === "kept" || it.row.outcome === "rejected") && it.strict!.verdict === it.row.outcome);
  section("Lane undecided", (it) => it.row.outcome !== "kept" && it.row.outcome !== "rejected");
  const none = items.filter((it) => !it.pairs.length);
  lines.push(`## Lever rows without machine-readable A/B output (${none.length})`, "", ...none.map((it) => `- ${path.basename(it.row.workspace)} / ${it.row.lever} (${it.row.outcome})${it.row.files.length ? `: ${it.row.files.map((f) => path.basename(f)).join(", ")} not read as pairs` : ""}`), "");
  return lines.join("\n");
}
