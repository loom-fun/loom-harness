/**
 * The loom_submit runner's core (docs/submit.md): one queued candidate, from staging to verdict, every step through a
 * transport (lib/transport.ts), every judgment in code. scripts/submit-run.mjs drains the queue with it.
 *
 *   stage (this machine; champion once per commit) -> build (the recipe's machine; champion once) -> check (this
 *   machine) -> screen (reject-only) -> bench looks, decide() between looks -> gates (only when the bench says keep)
 *   -> profile (after a keep) -> conclude (lib/conclude.ts).
 *
 * A failed step is classified by lib/submitclass.ts; a bench, screen or gate that fails on the candidate is run once on
 * the champion first (the control). Infra failures run the step again, up to recipe.retries per submission, waiting
 * retryWaitS x the retry number between; a halt is never retried. Floors come from the A/A calibration of the
 * recipe's machine (box or box:device; `loom-pi submit calibrate`), else keep.noiseFloorPct and the verdict says so.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import type { Git } from "./git.ts";
import type { Ledger } from "./ledger.ts";
import { type Calibration, computeCalibration, floorsFrom, readCalibration, writeCalibration } from "./calibrate.ts";
import { type Decided, type Round, decide, fmtPct } from "./measure.ts";
import { screenVerdict } from "./screen.ts";
import { workspaceTag } from "./lockroot.ts";
import { readState } from "./state.ts";
import { rebaseOntoChampion } from "./trial.ts";
import type { QueueItem } from "./queue.ts";
import { type Recipe, type StepName, calibrationKey, envWords, fillStep, machineVars, parseRecipe } from "./recipe.ts";
import { type GateLine, nextLook, parseGates, parsePairs } from "./pairs.ts";
import { type FailureClass, type StepFailure, classify, relevantLines } from "./submitclass.ts";
import { type SpawnFn, type StepResult, type Transport, type TransportName, getTransport } from "./transport.ts";
import { type SubmitOutcome, conclude } from "./conclude.ts";
import type { StageRecord } from "./trial.ts";

export interface SubmitRunDeps {
  cfg: LoomConfig;
  ledger: Ledger;
  git: Git;
  /** Which transport runs a step (default: the registry; tests inject fakes). */
  transport?: (name: TransportName) => Transport;
  spawn?: SpawnFn;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Progress lines (the runner job's log). */
  log?: (s: string) => void;
}

/** The result directory of a submission: step logs, profile output, verdict.json. */
export const resultDir = (cfg: Pick<LoomConfig, "stateDir">, trial: string) => path.join(cfg.stateDir, "submit", trial);

/**
 * Is a metric better higher, for this recipe: yes unless bench.lowerIsBetter names it. Never guessed from the name (the
 * trial runner's suffix rule would read tok_s as seconds): a recipe's metrics are the project's own words.
 */
export const upFor = (r: Recipe) => (k: string) => !r.bench.lowerIsBetter.includes(k);

/** The configuration decide() judges a recipe's pairs under: its primary metrics and noise floor, nothing else. */
export function benchCfg(cfg: LoomConfig, r: Recipe, primaryOnly: boolean): LoomConfig {
  return {
    ...cfg,
    noiseFloorPct: r.keep.noiseFloorPct,
    measure: { ...cfg.measure, looks: r.bench.looks, primary: primaryOnly ? r.bench.primary : [], ignore: [], tradeoff: undefined, approvedTrade: undefined, anyPrimaryWins: false },
  } as LoomConfig;
}

const onlyMetrics = (rounds: Round[], keep: string[]) => (keep.length ? rounds.map((r) => ({ ...r, champ: pick(r.champ, keep), trial: pick(r.trial, keep) })) : rounds);
const pick = (m: Record<string, number>, keys: string[]) => Object.fromEntries(Object.entries(m).filter(([k]) => keys.includes(k)));

export interface LookJudgment {
  state: "keep" | "worse" | "regress" | "noise" | "continue" | "inconclusive";
  /** Every metric's comparison (for the report and the regression check). */
  decided: Decided;
  why: string;
}

/**
 * What the pairs so far say (pure). Keep needs every primary metric better (its interval above the floor); a primary
 * worse, or any metric confidently down more than maxRegressPct, rejects; every primary resolved but
 * not all better rejects as noise; anything open continues to the next look, and is inconclusive after the last.
 * maxRegressPct vetoes only a confident regression (the interval's best end below -maxRegressPct), never one noisy row.
 */
export function judgeLook(rounds: Round[], cfg: LoomConfig, r: Recipe, floors: Record<string, number>, last: boolean): LookJudgment {
  const up = upFor(r);
  const conf = last ? 0.95 : 0.99;
  const all = decide(rounds, benchCfg(cfg, r, false), conf, floors, up);
  const primary = r.bench.primary.length ? r.bench.primary : Object.keys(all.comparisons);
  const p = decide(onlyMetrics(rounds, primary), benchCfg(cfg, r, true), conf, floors, up);
  const pc = primary.map((k) => [k, all.comparisons[k]] as const).filter(([, c]) => !!c);
  const oriented = (k: string, x: number) => (up(k) ? x : -x);
  if (!pc.length) return { state: last ? "inconclusive" : "continue", decided: all, why: `none of the primary metrics (${primary.join(", ")}) was in the bench's pairs` };
  const worse = pc.find(([, c]) => c.verdict === "worse");
  if (worse) return { state: "worse", decided: all, why: `worse: ${worse[0]} ${fmtPct(worse[1].deltaPct)} [${fmtPct(worse[1].ciLowPct)}, ${fmtPct(worse[1].ciHighPct)}]` };
  // A confident regression only: even the interval's best end is down more than maxRegressPct (one noisy row is not).
  const regress = Object.entries(all.comparisons).find(([k, c]) => Number.isFinite(c.ciHighPct) && oriented(k, up(k) ? c.ciHighPct : c.ciLowPct) < -r.keep.maxRegressPct);
  if (regress) return { state: "regress", decided: all, why: `${regress[0]} down ${fmtPct(regress[1].deltaPct)} [${fmtPct(regress[1].ciLowPct)}, ${fmtPct(regress[1].ciHighPct)}], confidently more than keep.maxRegressPct ${r.keep.maxRegressPct}%` };
  if (rounds.length < 3) return { state: last ? "inconclusive" : "continue", decided: all, why: `only ${rounds.length} pair(s)` };
  if (pc.every(([, c]) => c.verdict === "better")) return { state: "keep", decided: all, why: pc.map(([k, c]) => `${k} ${fmtPct(c.deltaPct)} [${fmtPct(c.ciLowPct)}, ${fmtPct(c.ciHighPct)}]`).join(", ") };
  const open = pc.find(([, c]) => c.verdict === "inconclusive");
  if (open) return { state: last ? "inconclusive" : "continue", decided: all, why: p.reason };
  const flat = pc.filter(([, c]) => c.verdict === "noise").map(([k, c]) => `${k} ${fmtPct(c.deltaPct)}`);
  return { state: "noise", decided: all, why: `no gain beyond the floor on ${flat.join(", ")}` };
}

type StepOutcome = { ok: true; r: StepResult } | { ok: false; cls: FailureClass; why: string; tail: string };

/** Run one queued candidate to an outcome (nothing recorded yet: conclude() does that). */
export async function runSubmission(d: SubmitRunDeps, item: QueueItem): Promise<SubmitOutcome> {
  const { cfg, ledger, git } = d;
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise((res) => setTimeout(res, ms)));
  const log = d.log ?? (() => {});
  const tr = d.transport ?? getTransport;
  const { input } = item;
  let frozen = item.frozen;
  const trial = frozen.trial;
  const dir = resultDir(cfg, trial);
  fs.mkdirSync(dir, { recursive: true });
  const steps: StageRecord[] = [];
  let retries = 0;
  const parsed = parseRecipe(cfg, input.recipe ?? "default");
  const base: Omit<SubmitOutcome, "status" | "why"> = { rounds: [], gates: [], steps, retries: 0, uncalibrated: false, champion: { label: "?", commit: "" }, commit: frozen.commit, recipe: input.recipe ?? "default", measuredOn: "?", resultDir: dir };
  if ("errors" in parsed) return { ...base, status: "unmeasured", cls: "infra", why: `the recipe cannot run: ${parsed.errors.join("; ")}` };
  const r = parsed.recipe;
  const measuredOn = calibrationKey(r);
  // The champion: state.json's, else the commit the candidate was frozen on (the first submission in a workspace).
  const champState = readState(cfg.stateDir).champion;
  const champion = champState?.commit ? { label: champState.label, commit: champState.commit } : frozen.head ? { label: `HEAD ${frozen.head.slice(0, 8)}`, commit: frozen.head } : undefined;
  const out = (o: Partial<SubmitOutcome> & Pick<SubmitOutcome, "status" | "why">): SubmitOutcome => ({ ...base, ...o, retries, steps, measuredOn, champion: champion ?? base.champion, commit: frozen.commit, ...(frozen.head ? { head: frozen.head } : {}), env: frozen.env });
  if (!champion) return out({ status: "unmeasured", cls: "infra", why: "no champion and no parent commit to compare with" });
  // A candidate frozen on an older champion is brought onto the current one (loom_try's rule), or the lane fixes it.
  if (champState?.commit && frozen.base?.commit !== champState.commit) {
    const rb = await rebaseOntoChampion(git, ledger, frozen, champState);
    if ("refuse" in rb) return out({ status: "failed", cls: "compile", why: rb.refuse });
    frozen = rb.frozen;
    if (rb.note) log(`${trial}: ${rb.note}\n`);
  }
  const changed = await git.changedBetween(champion.commit, frozen.commit).catch(() => [] as string[]);
  const champEnv = champState?.env ?? {};
  const lane = workspaceTag(cfg.workspace);
  const boxVars = machineVars(cfg, r);
  const common = { trial, lane, workspace: cfg.workspace, box: r.box, device: r.device ?? "", champion: champion.commit, championDir: fillStep(r.candDir, { commit: champion.commit, lane, trial, workspace: cfg.workspace, box: r.box }, boxVars), champEnv: envWords(champEnv) };
  const armVars = (arm: "candidate" | "champion") =>
    arm === "candidate"
      ? { ...common, commit: frozen.commit, candDir: fillStep(r.candDir, { commit: frozen.commit, lane, trial, workspace: cfg.workspace, box: r.box }, boxVars), candEnv: envWords(frozen.env) }
      : { ...common, commit: champion.commit, candDir: common.championDir, candEnv: common.champEnv };
  let seq = 0;

  /** One step on its machine (stage and check: this one); a thrown transport error is rc -1. */
  const runStep = async (step: StepName, arm: "candidate" | "champion", tpl: string, extra: { pairs?: number; offset?: number; name?: string; timeoutS?: number } = {}): Promise<StepResult> => {
    const tag = `${trial}-${++seq}-${step}${extra.name ? `-${extra.name}` : ""}${arm === "champion" ? "-champ" : ""}`.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 100);
    const vars = { ...armVars(arm), ...(extra.pairs !== undefined ? { pairs: String(extra.pairs), offset: String(extra.offset ?? 0) } : { pairs: "0", offset: "0" }), step: tag };
    const where: TransportName = step === "stage" || step === "check" ? "local" : r.transport;
    const t0 = now();
    let res: StepResult;
    try {
      const outDir = fillStep(r.outDir, vars, boxVars);
      let src: string | undefined;
      if (/\{src\}/.test(tpl)) {
        src = path.join(cfg.stateDir, "trees", `${trial}-submit`);
        fs.rmSync(src, { recursive: true, force: true });
        await git.exportTo(arm === "candidate" ? frozen.commit : champion.commit, src);
      }
      const cmd = fillStep(tpl, { ...vars, out: outDir, ...(src ? { src } : {}) }, boxVars);
      log(`${tag}: ${cmd.slice(0, 300)}\n`);
      res = await tr(where).run(
        cfg,
        { box: where === "local" ? "local" : r.box, ...(where !== "local" && r.device ? { device: r.device } : {}), cmd, tag, stage: step, lever: input.lever, who: lane, priority: "trial", timeoutS: extra.timeoutS ?? r.timeoutS[step], localDir: path.join(dir, "steps", tag), changed },
        { ...(d.spawn ? { spawn: d.spawn } : {}), now, sleep, out: (s) => log(s) },
      );
    } catch (e) {
      res = { rc: -1, tail: String((e as Error).message ?? e), files: {}, phases: {}, waitS: 0, holdS: 0 };
    }
    steps.push({ name: `${step}${extra.name ? `:${extra.name}` : ""}${arm === "champion" ? " (champion)" : ""}`, ok: res.rc === 0, seconds: (now() - t0) / 1000, ...(res.rc !== 0 ? { detail: `exit ${res.rc}` } : {}) });
    // The whole log when the transport left it (STEP/step.log): output lines are read from it, not from a tail.
    const full = path.join(dir, "steps", tag, "step.log");
    try {
      if (fs.existsSync(full)) return { ...res, tail: fs.readFileSync(full, "utf-8") };
    } catch {
      // the tail it returned
    }
    return res;
  };

  /**
   * A step until it succeeds or fails for good: `run` returns the result and, if it failed, the failure; `control`
   * runs the same step on the champion when the table asks. Infra is retried within the submission's budget.
   */
  const settle = async (run: () => Promise<{ r: StepResult; fail?: Omit<StepFailure, "changed"> }>, control?: () => Promise<boolean>): Promise<StepOutcome> => {
    for (;;) {
      const { r: res, fail } = await run();
      if (!fail) return { ok: true, r: res };
      let c = classify({ ...fail, changed });
      if (c.cls === "control") c = classify({ ...fail, changed, controlOk: control ? await control() : false });
      if (c.cls === "control") c = { cls: "infra", why: c.why };
      if (c.cls === "infra" && retries < r.retries) {
        retries++;
        log(`${trial}: ${c.why}; retry ${retries}/${r.retries}\n`);
        await sleep(r.retryWaitS * retries * 1000);
        continue;
      }
      return { ok: false, cls: c.cls as FailureClass, why: c.why, tail: fail.tail };
    }
  };
  const failed = (s: Extract<StepOutcome, { ok: false }>): SubmitOutcome => {
    const logLines = relevantLines(s.tail);
    if (s.cls === "infra") return out({ status: "unmeasured", cls: "infra", why: retries ? `after ${retries} retr${retries === 1 ? "y" : "ies"}: ${s.why}` : s.why, logLines });
    if (s.cls === "halt") return out({ status: "unmeasured", cls: "halt", why: s.why, logLines });
    if (s.cls === "test") return out({ status: "rejected", rejectKind: "test", cls: "test", why: s.why, logLines });
    return out({ status: "failed", cls: s.cls, why: s.why, logLines });
  };
  const simple = (step: StepName, arm: "candidate" | "champion", tpl: string) => settle(async () => {
    const res = await runStep(step, arm, tpl);
    return { r: res, ...(res.rc !== 0 ? { fail: { step, arm, rc: res.rc, tail: res.tail } } : {}) };
  });

  // 1. Stage and build: the champion once per commit and machine (a marker), then the candidate.
  const prepared = (commit: string) => path.join(cfg.stateDir, "submit", "prepared", `${r.name}-${measuredOn.replace(/[^\w.-]/g, "_")}`, commit);
  for (const arm of ["champion", "candidate"] as const) {
    const commit = arm === "champion" ? champion.commit : frozen.commit;
    if (fs.existsSync(prepared(commit))) continue;
    for (const [step, tpl] of [["stage", r.stage], ["build", r.build]] as const) {
      if (!tpl) continue;
      const s = await simple(step, arm, tpl);
      if (!s.ok) return failed(s);
    }
    fs.mkdirSync(path.dirname(prepared(commit)), { recursive: true });
    fs.writeFileSync(prepared(commit), new Date(now()).toISOString());
  }
  // 2. CPU checks of the candidate on this machine.
  if (r.check) {
    const s = await simple("check", "candidate", r.check);
    if (!s.ok) return failed(s);
  }
  const up = upFor(r);
  /** A bench-shaped step (screen, bench): its pairs; no pairs is a failure; the control is one A/A pair on the champion. */
  const pairsStep = (step: "screen" | "bench", tpl: string, pairs: number, offset: number) => {
    let got: ReturnType<typeof parsePairs> = { rounds: [], bad: 0, misordered: 0 };
    return {
      get: () => got,
      run: () =>
        settle(
          async () => {
            const res = await runStep(step, "candidate", tpl, { pairs, offset });
            got = parsePairs(res.tail, { metrics: r.bench.metrics, offset, at: new Date(now()).toISOString() });
            const ok = res.rc === 0 && got.rounds.length > 0;
            return { r: res, ...(ok ? {} : { fail: { step, arm: "candidate" as const, rc: res.rc === 0 ? 1 : res.rc, tail: res.rc === 0 ? `${res.tail}\n(${step} printed no LOOM_PAIR lines)` : res.tail } }) };
          },
          async () => {
            const c = await runStep(step, "champion", tpl, { pairs: 1, offset: 0 });
            return c.rc === 0 && parsePairs(c.tail, { metrics: r.bench.metrics }).rounds.length > 0;
          },
        ),
    };
  };
  // 3. The screen: reject-only.
  if (r.screen) {
    const sc = pairsStep("screen", r.screen.cmd, r.screen.pairs, 0);
    const s = await sc.run();
    if (!s.ok) return failed(s);
    const deltas = sc.get().rounds.map((x) => Object.fromEntries(Object.keys(x.trial).filter((k) => k in x.champ && x.champ[k] !== 0 && (!r.bench.primary.length || r.bench.primary.includes(k))).map((k) => [k, (up(k) ? 1 : -1) * ((x.trial[k] - x.champ[k]) / Math.abs(x.champ[k])) * 100])));
    const v = screenVerdict(deltas, { barPct: r.screen.barPct ?? r.keep.noiseFloorPct, slackPct: r.screen.slackPct });
    if (v.verdict === "reject") return out({ status: "rejected", rejectKind: "screen", why: `screen: the best ${v.metric} bound ${v.bestUpperPct}% over ${v.pairs} pair(s) cannot reach the bar ${v.barPct}%` });
  }
  // 4. The bench, look by look.
  const cal: Calibration | undefined = readCalibration(cfg.stateDir, measuredOn);
  const floors = floorsFrom(cal, benchCfg(cfg, r, false));
  const uncalibrated = !cal;
  const looks = input.pairs ? [...r.bench.looks.filter((n) => n < input.pairs!), input.pairs] : r.bench.looks;
  const rounds: Round[] = [];
  let misordered = 0;
  let j: LookJudgment | undefined;
  for (let look = nextLook(looks, 0); look; look = nextLook(looks, rounds.length)) {
    const b = pairsStep("bench", r.bench.cmd, look.pairs, look.offset);
    const s = await b.run();
    if (!s.ok) return { ...failed(s), rounds, uncalibrated };
    rounds.push(...b.get().rounds);
    misordered += b.get().misordered;
    j = judgeLook(rounds, cfg, r, floors, nextLook(looks, rounds.length) === undefined);
    log(`${trial}: look ${look.look}, ${rounds.length} pairs: ${j.state} (${j.why})\n`);
    if (j.state !== "continue") break;
  }
  const measured = { rounds, uncalibrated, ...(misordered ? { misordered } : {}), ...(j ? { decided: j.decided } : {}) };
  if (!j) return out({ status: "unmeasured", cls: "infra", why: "the bench ran no look", ...measured });
  if (j.state === "worse" || j.state === "regress" || j.state === "noise") return out({ status: "rejected", rejectKind: j.state === "regress" ? "regress" : j.state, why: j.why, ...measured });
  if (j.state !== "keep") return out({ status: "inconclusive", why: j.why, ...measured });
  // 5. Gates, only for a candidate the bench would keep.
  const gates: SubmitOutcome["gates"] = [];
  for (const g of r.gates) {
    const required = r.keep.requireGates.includes(g.name);
    let line: GateLine | undefined;
    const lineOf = (text: string) => {
      const all = parseGates(text);
      return all.find((x) => x.name === g.name) ?? (all.length === 1 ? all[0] : undefined);
    };
    const s = await settle(
      async () => {
        const res = await runStep("gate", "candidate", g.cmd, { name: g.name, ...(g.timeoutS ? { timeoutS: g.timeoutS } : {}) });
        line = lineOf(res.tail);
        if (line?.pass || (!required && line)) return { r: res };
        if (!required) return { r: res };
        return { r: res, fail: { step: "gate" as const, arm: "candidate" as const, rc: res.rc, tail: res.tail, ...(line ? { gateFailed: true } : res.rc === 0 ? { rc: 1 } : {}) } };
      },
      async () => {
        const c = await runStep("gate", "champion", g.cmd, { name: g.name, ...(g.timeoutS ? { timeoutS: g.timeoutS } : {}) });
        return !!lineOf(c.tail)?.pass;
      },
    );
    const got = line as GateLine | undefined;
    gates.push({ name: g.name, pass: !!got?.pass, ...(got?.detail ? { detail: got.detail } : !got ? { detail: "no LOOM_GATE line (crashed)" } : {}), required });
    if (!s.ok) return { ...failed(s), ...measured, gates };
  }
  // 6. The profile of a keep: attribution for the agent; it never changes the verdict.
  let profile: SubmitOutcome["profile"];
  if (r.profile) {
    const res = await runStep("profile", "candidate", r.profile.cmd, r.profile.timeoutS ? { timeoutS: r.profile.timeoutS } : {});
    const file = path.join(dir, "profile.log");
    fs.writeFileSync(file, res.tail);
    profile = { log: file, tail: res.tail.slice(-1500) };
  }
  return out({ status: "kept", why: j.why, ...measured, gates, ...(profile ? { profile } : {}) });
}

/** Run, record and deliver one queued candidate; a harness error is an unmeasured result, never a lost one. */
export async function processItem(d: SubmitRunDeps, item: QueueItem): Promise<{ status: string; summary: string }> {
  let o: SubmitOutcome;
  try {
    o = await runSubmission(d, item);
  } catch (e) {
    o = { status: "unmeasured", cls: "infra", why: `the harness failed: ${(e as Error).message}`.slice(0, 500), rounds: [], gates: [], steps: [], retries: 0, uncalibrated: false, champion: { label: "?", commit: "" }, commit: item.frozen.commit, recipe: item.input.recipe ?? "default", measuredOn: "?", resultDir: resultDir(d.cfg, item.frozen.trial) };
  }
  return conclude({ cfg: d.cfg, ledger: d.ledger, git: d.git, now: d.now }, item, o);
}

/**
 * A/A calibration of a recipe's machine (`loom-pi submit calibrate RECIPE`): the bench with the champion on both arms
 * for `pairs` pairs, written for box[:device] (lib/calibrate.ts), so floors there mean what the machine can resolve.
 */
export async function calibrateRecipe(d: SubmitRunDeps, recipeName = "default", pairs?: number): Promise<{ ok: true; cal: Calibration; text: string } | { ok: false; why: string }> {
  const { cfg } = d;
  const parsed = parseRecipe(cfg, recipeName);
  if ("errors" in parsed) return { ok: false, why: parsed.errors.join("; ") };
  const r = parsed.recipe;
  const champ = readState(cfg.stateDir).champion;
  const commit = champ?.commit ?? (await d.git.head());
  if (!commit) return { ok: false, why: "no champion and no HEAD commit to calibrate with" };
  const n = pairs ?? r.bench.looks.at(-1)!;
  const trial = `cal-${crypto.randomBytes(3).toString("hex")}`;
  // The champion as a candidate of itself: same commit, same env on both arms.
  const frozen = { trial, hash: "aa", commit, head: commit, env: champ?.env ?? {}, submittedAt: new Date().toISOString(), ...(champ ? { base: { label: champ.label, commit } } : {}) };
  const aa: Recipe = { ...r, screen: undefined, gates: [], profile: undefined, check: undefined, bench: { ...r.bench, looks: [n] } };
  const o = await runSubmission({ ...d, cfg: { ...cfg, submit: { ...cfg.submit, recipes: { ...cfg.submit.recipes, [`${recipeName}~aa`]: rawOf(aa) } } } as LoomConfig }, { frozen, input: { lever: "A/A calibration", recipe: `${recipeName}~aa`, env: champ?.env } } as QueueItem);
  if (!o.rounds.length) return { ok: false, why: `${o.status}: ${o.why}` };
  const cal = computeCalibration(o.rounds, r.bench.looks, calibrationKey(r), new Date((d.now ?? Date.now)()).toISOString(), cfg.measure.armDiffC);
  cal.rounds = o.rounds;
  writeCalibration(cfg.stateDir, cal);
  const lines = [`A/A calibration of recipe ${recipeName} on ${cal.device}, ${cal.pairs} pairs:`];
  for (const [k, m] of Object.entries(cal.metrics)) lines.push(`  ${k}: resolvable ${r.bench.looks.map((l) => `±${(m.halfWidthPct[String(l)] ?? NaN).toFixed(2)}% at ${l} pairs`).join(", ")}; A/A mean ${fmtPct(m.meanPct)}`);
  const fl = floorsFrom(cal, benchCfg(cfg, r, false));
  lines.push(`floors from now on: ${Object.entries(fl).map(([k, f]) => `${k} ${f.toFixed(2)}%`).join(", ") || "none (no metric had 3 usable pairs)"}`);
  return { ok: true, cal, text: lines.join("\n") };
}

/** A parsed recipe back as config data (for the A/A run's derived recipe). */
function rawOf(r: Recipe): Record<string, unknown> {
  const { name: _n, ...rest } = r;
  return { ...rest, keep: { ...r.keep, requireGates: [] } };
}

/** `loom-pi submit list|status`: the recipes (and their problems), the candidates in flight, the latest verdicts. */
export async function submitStatus(cfg: LoomConfig, what: "list" | "status", last = 8): Promise<string> {
  const { submitRecipes } = await import("./recipe.ts");
  const { queued, running } = await import("./queue.ts");
  const lines: string[] = [];
  if (what === "list") {
    const names = Object.keys(submitRecipes(cfg));
    if (!names.length) return "no submit.recipes in loom-distro.json (docs/submit.md)";
    for (const n of names) {
      const p = parseRecipe(cfg, n);
      lines.push("errors" in p ? `${n}: NOT RUNNABLE: ${p.errors.join("; ")}` : `${n}: ${p.recipe.transport} on ${calibrationKey(p.recipe)}, looks ${p.recipe.bench.looks.join("/")}, primary ${p.recipe.bench.primary.join(", ") || "(every metric)"}, gates ${p.recipe.gates.map((g) => g.name).join(", ") || "none"}${readCalibration(cfg.stateDir, calibrationKey(p.recipe)) ? ", calibrated" : ", uncalibrated"}`);
    }
    return lines.join("\n");
  }
  const flight = [...running(cfg.stateDir).map((i) => ({ i, s: "running" })), ...queued(cfg.stateDir).map((i) => ({ i, s: "queued" }))].filter((x) => x.i.input.recipe);
  lines.push(flight.length ? `in flight: ${flight.map((x) => `${x.i.frozen.trial} ${x.i.input.lever} (${x.s}, recipe ${x.i.input.recipe})`).join("; ")}` : "nothing in flight");
  const root = path.join(cfg.stateDir, "submit");
  const verdicts = (fs.existsSync(root) ? fs.readdirSync(root) : [])
    .map((t) => path.join(root, t, "verdict.json"))
    .filter((f) => fs.existsSync(f))
    .map((f) => JSON.parse(fs.readFileSync(f, "utf-8")))
    .sort((a, b) => String(a.ts).localeCompare(String(b.ts)))
    .slice(-last);
  for (const v of verdicts) lines.push(`${v.ts.slice(0, 16)} ${v.trial} ${v.lever}: ${v.status}${v.class ? ` (${v.class})` : ""} on ${v.measuredOn}, ${v.pairs} pairs: ${String(v.why).slice(0, 160)}`);
  return lines.join("\n");
}
