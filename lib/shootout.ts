/**
 * loom_shootout (docs/submit.md "Shootout"): several variants of an idea (commits, env knob sets, or both) measured
 * against the champion in one locked microbench run, then ranked. The agent gets the ranking and decides which, if any,
 * to submit to the full recipe with loom_submit; the shootout itself never keeps anything. It only rejects: a variant
 * clearly worse than the champion (a primary metric confidently down, or any metric confidently down more than
 * keep.maxRegressPct) gets a rejected lever row and a closed door, so it is not tried again by hand.
 *
 *   stage + build the champion and each variant's commit (once per commit and machine, as loom_submit does) -> check ->
 *   ONE shootout step: the recipe's microbench with {variants} (JSON: name, commit, dir, env, envWords per variant),
 *   printing `LOOM_PAIR {"variant":NAME,"order":...,"champion":{...},"candidate":{...}}` per pair and variant -> rank.
 *
 * One step means one hold of the machine's lock: every variant is measured under the same conditions. A variant whose
 * stage, build or check fails is dropped from the run (its class and log lines are in the ranking); an infra failure of
 * the run itself is retried like any recipe step, then the shootout comes back unmeasured.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import { floorsFrom, readCalibration } from "./calibrate.ts";
import { recordTrialClosedDoor } from "./closeddoors.ts";
import type { ConcludeDeps } from "./conclude.ts";
import { emitEvent } from "./events.ts";
import { type Decided, type Round, fmtPct } from "./measure.ts";
import { parseVariantPairs } from "./pairs.ts";
import { finish, type QueueItem } from "./queue.ts";
import { type Recipe, envWords, parseRecipe } from "./recipe.ts";
import { type Arm, type StepOutcome, recipeSession, waitNote } from "./recipesession.ts";
import { readState } from "./state.ts";
import { type FailureClass, relevantLines } from "./submitclass.ts";
import { benchCfg, judgeLook, upFor } from "./submitverdict.ts";
import type { SubmitRunDeps } from "./submitrun.ts";
import type { StageRecord } from "./trial.ts";

export interface VariantResult {
  name: string;
  commit: string;
  env: Record<string, string>;
  /** leads: every primary metric better; open: undecided; flat: resolved, no gain; rejected: clearly worse. */
  state: "leads" | "open" | "flat" | "rejected" | "failed" | "no-pairs";
  /** Mean primary delta, oriented so higher is better (the rank). */
  score?: number;
  why: string;
  comparisons?: Decided["comparisons"];
  pairs: number;
  cls?: FailureClass;
  logLines?: string;
}

export interface ShootoutOutcome {
  status: "ranked" | "failed" | "unmeasured";
  cls?: FailureClass;
  why: string;
  variants: VariantResult[];
  champion: { label: string; commit: string };
  recipe: string;
  /** The recipe a winner goes to (shootout.then, else default when it is a bench recipe). */
  then?: string;
  measuredOn: string;
  uncalibrated: boolean;
  retries: number;
  steps: StageRecord[];
  logLines?: string;
  /** The lock wait, when it delayed the run. */
  waited?: string;
  resultDir: string;
}

const ORDER: VariantResult["state"][] = ["leads", "open", "flat", "rejected", "failed", "no-pairs"];

/**
 * Judge and rank each variant's pairs (pure): judgeLook as at a bench's last look (95%), so the rules are loom_submit's;
 * keep becomes "leads" (the shootout never keeps). Ranked by state, then by mean primary delta.
 */
export function rankVariants(byVariant: Record<string, Round[]>, specs: Array<{ name: string; commit: string; env: Record<string, string> }>, cfg: LoomConfig, r: Recipe, floors: Record<string, number>): VariantResult[] {
  const up = upFor(r);
  const out = specs.map((v): VariantResult => {
    const rounds = byVariant[v.name] ?? [];
    if (!rounds.length) return { ...v, state: "no-pairs", why: "the microbench printed no pairs for it", pairs: 0 };
    const j = judgeLook(rounds, cfg, r, floors, true);
    const primary = r.bench.primary.length ? r.bench.primary : Object.keys(j.decided.comparisons);
    const ds = primary.map((k) => j.decided.comparisons[k]).filter(Boolean);
    const score = ds.length ? ds.reduce((a, c, i) => a + (up(primary[i]) ? c.deltaPct : -c.deltaPct), 0) / ds.length : undefined;
    const state = j.state === "keep" ? "leads" : j.state === "worse" || j.state === "regress" ? "rejected" : j.state === "noise" ? "flat" : "open";
    return { ...v, state, ...(score !== undefined ? { score } : {}), why: j.why, comparisons: j.decided.comparisons, pairs: rounds.length };
  });
  return out.sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || (b.score ?? -Infinity) - (a.score ?? -Infinity));
}

/** `{variants}`: the variants as one single-quoted JSON word (no single quote inside: submitShootout refuses them). */
export const variantsWord = (vs: Array<{ name: string; commit: string; dir: string; env: Record<string, string> }>) => `'${JSON.stringify(vs.map((v) => ({ ...v, envWords: envWords(v.env) })))}'`;

/** Run one queued shootout to an outcome (conclude: concludeShootout). */
export async function runShootout(d: SubmitRunDeps, item: QueueItem): Promise<ShootoutOutcome> {
  const { cfg, git } = d;
  const { input, frozen } = item;
  const trial = frozen.trial;
  const dir = path.join(cfg.stateDir, "submit", trial);
  fs.mkdirSync(dir, { recursive: true });
  const steps: StageRecord[] = [];
  const recipeName = input.recipe ?? "shootout";
  const base = { variants: [] as VariantResult[], champion: { label: "?", commit: "" }, recipe: recipeName, measuredOn: "?", uncalibrated: false, retries: 0, steps, resultDir: dir };
  const parsed = parseRecipe(cfg, recipeName);
  if ("errors" in parsed) return { ...base, status: "unmeasured", cls: "infra", why: `the recipe cannot run: ${parsed.errors.join("; ")}` };
  const r = parsed.recipe;
  if (r.kind !== "shootout" || !r.shootout) return { ...base, status: "unmeasured", cls: "infra", why: `recipe ${recipeName} is not a shootout recipe` };
  const champState = readState(cfg.stateDir).champion;
  const champion = champState?.commit ? { label: champState.label, commit: champState.commit } : frozen.head ? { label: `HEAD ${frozen.head.slice(0, 8)}`, commit: frozen.head } : undefined;
  if (!champion) return { ...base, status: "unmeasured", cls: "infra", why: "no champion and no parent commit to compare with" };
  const dflt = parseRecipe(cfg, "default");
  const then = r.shootout.then ?? ("recipe" in dflt && dflt.recipe.kind === "bench" ? "default" : undefined);
  const specs = (input.shootout ?? []).map((v) => ({ name: v.name, commit: v.commit ?? frozen.commit, env: { ...(champState?.env ?? {}), ...(v.env ?? {}) } }));
  const changed = [...new Set((await Promise.all([...new Set(specs.map((v) => v.commit))].map((c) => git.changedBetween(champion.commit, c).catch(() => [] as string[])))).flat())];
  const champArm: Arm = { commit: champion.commit, env: champState?.env ?? {}, champion: true };
  const ses = recipeSession(d, r, { trial, dir, lever: input.lever, champion: champArm, changed, steps });
  const done = (o: Pick<ShootoutOutcome, "status" | "why"> & Partial<ShootoutOutcome>): ShootoutOutcome => {
    const w = waitNote(ses.waits, ses.measuredOn);
    return { ...base, ...o, champion, measuredOn: ses.measuredOn, retries: ses.retries, steps, ...(then ? { then } : {}), ...(w ? { waited: w } : {}) };
  };
  const fatal = (s: Extract<StepOutcome, { ok: false }>, variants: VariantResult[] = []) =>
    done({ status: s.cls === "infra" || s.cls === "halt" ? "unmeasured" : "failed", cls: s.cls, why: s.why, logLines: relevantLines(s.tail), variants });

  // 1. The champion, then each variant's commit: staged, built and checked once; a failing commit drops its variants.
  const p = await ses.prepare(champArm);
  if (p && !p.ok) return fatal(p);
  const broken = new Map<string, Extract<StepOutcome, { ok: false }>>();
  for (const commit of [...new Set(specs.map((v) => v.commit))]) {
    const arm: Arm = { commit, env: {} };
    let x = await ses.prepare(arm);
    if ((!x || x.ok) && r.check) x = await ses.simple("check", arm, r.check);
    if (x && !x.ok) {
      if (x.cls === "infra" || x.cls === "halt") return fatal(x);
      broken.set(commit, x);
    }
  }
  const failedVariants: VariantResult[] = specs.filter((v) => broken.has(v.commit)).map((v) => ({ ...v, state: "failed", cls: broken.get(v.commit)!.cls, why: broken.get(v.commit)!.why, logLines: relevantLines(broken.get(v.commit)!.tail, { tailLines: 8, maxChars: 1200 }), pairs: 0 }));
  const live = specs.filter((v) => !broken.has(v.commit));
  if (!live.length) return done({ status: "failed", cls: failedVariants[0]?.cls ?? "compile", why: "every variant failed to stage, build or check", variants: failedVariants });

  // 2. One microbench run for all of them: one hold of the lock.
  const candArm: Arm = { commit: live[0].commit, env: live[0].env };
  const word = (vs: typeof live) => variantsWord(vs.map((v) => ({ ...v, dir: ses.dirOf(v.commit) })));
  let by: Record<string, Round[]> = {};
  let exit = 0;
  let tail = "";
  const s = await ses.settle(
    async () => {
      const res = await ses.runStep("shootout", candArm, r.shootout!.cmd, { pairs: r.shootout!.pairs, offset: 0, vars: { variants: word(live) } });
      const got = parseVariantPairs(res.tail, live.map((v) => v.name), { metrics: r.bench.metrics, at: new Date((d.now ?? Date.now)()).toISOString() });
      by = Object.fromEntries(Object.entries(got).map(([k, v]) => [k, v.rounds]));
      exit = res.rc;
      tail = res.tail;
      const any = Object.values(by).some((x) => x.length > 0);
      return { r: res, ...(any ? {} : { fail: { step: "shootout" as const, arm: "candidate" as const, rc: res.rc === 0 ? 1 : res.rc, tail: res.rc === 0 ? `${res.tail}\n(the shootout printed no LOOM_PAIR lines for its variants)` : res.tail } }) };
    },
    async () => {
      const c = await ses.runStep("shootout", champArm, r.shootout!.cmd, { pairs: 1, offset: 0, vars: { variants: variantsWord([{ name: "champion", commit: champion.commit, dir: ses.dirOf(champion.commit), env: champArm.env }]) } });
      return c.rc === 0 && (parseVariantPairs(c.tail, ["champion"]).champion?.rounds.length ?? 0) > 0;
    },
  );
  if (!s.ok) return fatal(s, failedVariants);
  const cal = readCalibration(cfg.stateDir, ses.measuredOn);
  const floors = floorsFrom(cal, benchCfg(cfg, r, false));
  const ranked = rankVariants(by, live, cfg, r, floors);
  const crashed = exit !== 0 ? relevantLines(tail, { tailLines: 8, maxChars: 1200 }) : undefined;
  for (const v of ranked) if (v.state === "no-pairs" && crashed) v.logLines = crashed;
  return done({ status: "ranked", why: exit !== 0 ? `the microbench exited ${exit}; variants without pairs are listed as such` : "ranked", variants: [...ranked, ...failedVariants], uncalibrated: !cal });
}

const showVariant = (v: VariantResult, i: number) => {
  const head = `${v.state === "rejected" || v.state === "failed" || v.state === "no-pairs" ? " -" : `${String(i + 1).padStart(2)}.`} ${v.name}`;
  const knobs = Object.keys(v.env).length ? ` env ${envWords(v.env)}` : "";
  const deltas = Object.entries(v.comparisons ?? {}).map(([k, c]) => `${k} ${fmtPct(c.deltaPct)} [${fmtPct(c.ciLowPct)}, ${fmtPct(c.ciHighPct)}]`).join(", ");
  const state = v.state === "rejected" ? "REJECTED (closed door recorded)" : v.state === "failed" ? `FAILED (${v.cls})` : v.state;
  return [`${head}: ${state}${deltas ? `: ${deltas}` : ""}${v.pairs ? `, n=${v.pairs}` : ""}  (commit ${v.commit.slice(0, 10)}${knobs})`, ...(v.state === "failed" || v.state === "no-pairs" ? [`      ${v.why}`, ...(v.logLines ? v.logLines.split("\n").map((l) => `      ${l}`) : [])] : [])].join("\n");
};

/** The message the lane gets: the ranking, and what to do next. */
export function shootoutSummary(item: QueueItem, o: ShootoutOutcome): string {
  const head = `${item.frozen.trial} shootout ${item.input.lever}`;
  const where = `on ${o.measuredOn}${o.uncalibrated ? " (uncalibrated: floor keep.noiseFloorPct)" : ""}`;
  const lines: string[] = [];
  if (o.status === "ranked") {
    const ranked = o.variants.filter((v) => v.state === "leads" || v.state === "open" || v.state === "flat");
    lines.push(`${head}: ${o.variants.length} variant(s) vs ${o.champion.label} ${where}${o.why !== "ranked" ? ` (${o.why})` : ""}:`);
    let i = 0;
    for (const v of o.variants) lines.push(showVariant(v, ranked.includes(v) ? i++ : -1));
    const best = ranked.find((v) => v.state === "leads") ?? ranked.find((v) => (v.score ?? 0) > 0);
    lines.push(best ? `Nothing was kept: the shootout only ranks. Submit what deserves a full measurement with loom_submit {commit, env}${o.then ? ` (recipe ${o.then})` : ""}; ${best.name} leads.` : "No variant beat the champion here; nothing was kept.");
  } else if (o.status === "failed") lines.push(`${head}: FAILED (${o.cls}): ${o.why}`, ...o.variants.map((v, k) => showVariant(v, k)), ...(o.logLines ? [o.logLines] : []), "Repair and run the shootout again.");
  else lines.push(`${head}: UNMEASURED${o.retries ? ` after ${o.retries} retr${o.retries === 1 ? "y" : "ies"}` : ""} (${o.cls ?? "infra"}): ${o.why}. Not a verdict on the variants; run it again as is when the machine is healthy.`, ...(o.logLines ? [o.logLines] : []));
  if (o.waited) lines.push(`note: ${o.waited}`);
  return lines.join("\n");
}

/** Record a shootout: closed doors and rejected lever rows for clearly worse variants, verdict.json, the result. */
export function concludeShootout(d: Pick<ConcludeDeps, "cfg" | "ledger" | "now">, item: QueueItem, o: ShootoutOutcome): { status: "inconclusive" | "failed" | "unmeasured"; summary: string } {
  const { cfg, ledger } = d;
  const ts = new Date((d.now ?? Date.now)()).toISOString();
  const { frozen, input } = item;
  const champEnv = readState(cfg.stateDir).champion?.env ?? {};
  for (const v of o.variants.filter((x) => x.state === "rejected")) {
    const lever = `${input.lever} [${v.name}]`;
    ledger.append({ kind: "lever", source: "harness", lever, outcome: "rejected", reason: `shootout ${frozen.trial}: ${v.why}`, evidence: `${frozen.trial} shootout` });
    const knobs = Object.fromEntries(Object.entries(v.env).filter(([k, x]) => champEnv[k] !== x));
    recordTrialClosedDoor(cfg, { trial: `${frozen.trial}/${v.name}`, lever, ...(Object.keys(knobs).length ? { knobs } : {}), outcome: "worse", cause: v.why, comparisons: v.comparisons, mechanism: [input.family, input.hypothesis].filter(Boolean).join(": ") || undefined, ts });
  }
  const summary = shootoutSummary(item, o);
  const status = o.status === "ranked" ? "inconclusive" : o.status;
  fs.mkdirSync(o.resultDir, { recursive: true });
  fs.writeFileSync(
    path.join(o.resultDir, "verdict.json"),
    `${JSON.stringify({ verdict: o.status === "ranked" ? "shootout" : o.cls === "halt" ? "halted" : o.status, summary: summary.split("\n")[0].slice(0, 300), ts, trial: frozen.trial, lever: input.lever, recipe: o.recipe, status: o.status, ...(o.cls ? { class: o.cls } : {}), why: o.why, measuredOn: o.measuredOn, uncalibrated: o.uncalibrated, champion: o.champion.label, retries: o.retries, variants: o.variants.map((v) => ({ name: v.name, state: v.state, commit: v.commit, env: v.env, ...(v.score !== undefined ? { scorePct: v.score } : {}), pairs: v.pairs })) })}\n`,
  );
  if (o.status === "unmeasured" && o.cls !== "halt") emitEvent(cfg, "infra", `${frozen.trial} shootout ${input.lever}: unmeasured: ${o.why}`.slice(0, 400), { trial: frozen.trial, recipe: o.recipe });
  else emitEvent(cfg, "result", `${frozen.trial} shootout ${input.lever}: ${o.status}: ${summary.split("\n").slice(1, 3).join("; ")}`.slice(0, 400), { trial: frozen.trial, status: o.status, recipe: o.recipe });
  finish(cfg.stateDir, frozen.trial, { trial: frozen.trial, status, summary }, new Date((d.now ?? Date.now)()));
  return { status, summary };
}
