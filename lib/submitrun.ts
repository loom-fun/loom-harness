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
import { type Round, fmtPct } from "./measure.ts";
import { screenVerdict } from "./screen.ts";
import { readState } from "./state.ts";
import { rebaseOntoChampion } from "./trial.ts";
import type { QueueItem } from "./queue.ts";
import { type Recipe, calibrationKey, parseRecipe } from "./recipe.ts";
import { type Arm, type RecipeSession, type StepOutcome, recipeSession, waitNote } from "./recipesession.ts";
import { type GateLine, nextLook, parseGates, parsePairs } from "./pairs.ts";
import { relevantLines } from "./submitclass.ts";
import { type SpawnFn, type Transport, type TransportName, getTransport } from "./transport.ts";
import { type SubmitOutcome, conclude } from "./conclude.ts";
import { type LookJudgment, benchCfg, judgeLook, upFor } from "./submitverdict.ts";

export { benchCfg, judgeLook, upFor } from "./submitverdict.ts";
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
  let ses: RecipeSession | undefined;
  const parsed = parseRecipe(cfg, input.recipe ?? "default");
  const base: Omit<SubmitOutcome, "status" | "why"> = { rounds: [], gates: [], steps, retries: 0, uncalibrated: false, champion: { label: "?", commit: "" }, commit: frozen.commit, recipe: input.recipe ?? "default", measuredOn: "?", resultDir: dir };
  if ("errors" in parsed) return { ...base, status: "unmeasured", cls: "infra", why: `the recipe cannot run: ${parsed.errors.join("; ")}` };
  // A lever judged on what it targets (loom_submit primary), else on the recipe's primary metrics.
  const r = input.primary?.length ? { ...parsed.recipe, bench: { ...parsed.recipe.bench, primary: input.primary } } : parsed.recipe;
  const measuredOn = calibrationKey(r);
  // The champion: state.json's, else the commit the candidate was frozen on (the first submission in a workspace).
  const champState = readState(cfg.stateDir).champion;
  const champion = champState?.commit ? { label: champState.label, commit: champState.commit } : frozen.head ? { label: `HEAD ${frozen.head.slice(0, 8)}`, commit: frozen.head } : undefined;
  // How long it waited before it ran (behind other submissions, or while the runner was paused): said in the verdict.
  const queuedS = Math.max(0, (now() - Date.parse(frozen.submittedAt)) / 1000);
  const delays = () => [queuedS >= 600 ? `waited ${Math.round(queuedS / 60)} min in the queue before it started` : "", ses ? waitNote(ses.waits, measuredOn) : ""].filter(Boolean).join("; ");
  const out = (o: Partial<SubmitOutcome> & Pick<SubmitOutcome, "status" | "why">): SubmitOutcome => ({ ...base, ...o, ...(delays() ? { waited: delays() } : {}), retries: ses?.retries ?? 0, steps, measuredOn, champion: champion ?? base.champion, commit: frozen.commit, ...(frozen.head ? { head: frozen.head } : {}), env: frozen.env });
  if (!champion) return out({ status: "unmeasured", cls: "infra", why: "no champion and no parent commit to compare with" });
  // A candidate frozen on an older champion is brought onto the current one (loom_try's rule), or the lane fixes it.
  if (champState?.commit && frozen.base?.commit !== champState.commit) {
    const rb = await rebaseOntoChampion(git, ledger, frozen, champState);
    if ("refuse" in rb) return out({ status: "failed", cls: "compile", why: rb.refuse });
    frozen = rb.frozen;
    if (rb.note) log(`${trial}: ${rb.note}\n`);
  }
  const changed = await git.changedBetween(champion.commit, frozen.commit).catch(() => [] as string[]);
  const champArm: Arm = { commit: champion.commit, env: champState?.env ?? {}, champion: true };
  const candArm: Arm = { commit: frozen.commit, env: frozen.env };
  ses = recipeSession({ ...d, now, sleep, log, transport: tr }, r, { trial, dir, lever: input.lever, champion: champArm, changed, steps });
  const { runStep, settle, simple } = ses;
  const failed = (s: Extract<StepOutcome, { ok: false }>): SubmitOutcome => {
    const logLines = relevantLines(s.tail);
    const retries = ses!.retries;
    if (s.cls === "infra") return out({ status: "unmeasured", cls: "infra", why: retries ? `after ${retries} retr${retries === 1 ? "y" : "ies"}: ${s.why}` : s.why, logLines });
    if (s.cls === "halt") return out({ status: "unmeasured", cls: "halt", why: s.why, logLines });
    if (s.cls === "test") return out({ status: "rejected", rejectKind: "test", cls: "test", why: s.why, logLines });
    return out({ status: "failed", cls: s.cls, why: s.why, logLines });
  };

  // 1. Stage and build: the champion once per commit and machine (a marker), then the candidate.
  for (const arm of [champArm, candArm]) {
    const p = await ses.prepare(arm);
    if (p && !p.ok) return failed(p);
  }
  // 2. CPU checks of the candidate on this machine.
  if (r.check) {
    const s = await simple("check", candArm, r.check);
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
            const res = await runStep(step, candArm, tpl, { pairs, offset });
            got = parsePairs(res.tail, { metrics: r.bench.metrics, offset, at: new Date(now()).toISOString() });
            const ok = res.rc === 0 && got.rounds.length > 0;
            return { r: res, ...(ok ? {} : { fail: { step, arm: "candidate" as const, rc: res.rc === 0 ? 1 : res.rc, tail: res.rc === 0 ? `${res.tail}\n(${step} printed no LOOM_PAIR lines)` : res.tail } }) };
          },
          async () => {
            const c = await runStep(step, champArm, tpl, { pairs: 1, offset: 0 });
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
        const res = await runStep("gate", candArm, g.cmd, { name: g.name, ...(g.timeoutS ? { timeoutS: g.timeoutS } : {}) });
        line = lineOf(res.tail);
        if (line?.pass || (!required && line)) return { r: res };
        if (!required) return { r: res };
        return { r: res, fail: { step: "gate" as const, arm: "candidate" as const, rc: res.rc, tail: res.tail, ...(line ? { gateFailed: true } : res.rc === 0 ? { rc: 1 } : {}) } };
      },
      async () => {
        const c = await runStep("gate", champArm, g.cmd, { name: g.name, ...(g.timeoutS ? { timeoutS: g.timeoutS } : {}) });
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
    const scenario = r.profile.scenarios?.[0] ?? "default";
    const res = await runStep("profile", candArm, r.profile.cmd, { vars: { scenario }, ...(r.profile.results ? { results: r.profile.results } : {}), ...(r.profile.timeoutS ? { timeoutS: r.profile.timeoutS } : {}) });
    const file = path.join(dir, "profile.log");
    fs.writeFileSync(file, res.tail);
    const { profileTable } = await import("./recipeprofile.ts");
    const table = res.rc === 0 ? await profileTable(r, { dir: ses.lastDir, log: res.tail, files: res.files, vars: { ...ses.armVars(candArm), scenario }, cwd: cfg.workspace, ...(d.spawn ? { spawn: d.spawn } : {}) }).catch(() => undefined) : undefined;
    profile = { log: file, tail: res.tail.slice(-1500), ...(table ? { table } : {}) };
  }
  return out({ status: "kept", why: j.why, ...measured, gates, ...(profile ? { profile } : {}) });
}

/** Run, record and deliver one queued candidate; a harness error is an unmeasured result, never a lost one. */
export async function processItem(d: SubmitRunDeps, item: QueueItem): Promise<{ status: string; summary: string }> {
  if (item.input.shootout) {
    const { runShootout, concludeShootout } = await import("./shootout.ts");
    let so: Awaited<ReturnType<typeof runShootout>>;
    try {
      so = await runShootout(d, item);
    } catch (e) {
      so = { status: "unmeasured", cls: "infra", why: `the harness failed: ${(e as Error).message}`.slice(0, 500), variants: [], champion: { label: "?", commit: "" }, recipe: item.input.recipe ?? "shootout", measuredOn: "?", uncalibrated: false, retries: 0, steps: [], resultDir: resultDir(d.cfg, item.frozen.trial) };
    }
    return concludeShootout(d, item, so);
  }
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
  if (r.kind !== "bench") return { ok: false, why: `recipe ${recipeName} is a ${r.kind} recipe: calibrate a bench recipe` };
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
      lines.push("errors" in p ? `${n}: NOT RUNNABLE: ${p.errors.join("; ")}` : p.recipe.kind !== "bench" ? `${n}: ${p.recipe.kind}, ${p.recipe.transport} on ${calibrationKey(p.recipe)}` : `${n}: ${p.recipe.transport} on ${calibrationKey(p.recipe)}, looks ${p.recipe.bench.looks.join("/")}, primary ${p.recipe.bench.primary.join(", ") || "(every metric)"}, gates ${p.recipe.gates.map((g) => g.name).join(", ") || "none"}${readCalibration(cfg.stateDir, calibrationKey(p.recipe)) ? ", calibrated" : ", uncalibrated"}`);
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
  for (const v of verdicts) lines.push(`${v.ts.slice(0, 16)} ${v.trial} ${v.lever}: ${v.verdict === "shootout" ? "shootout" : v.status}${v.class ? ` (${v.class})` : ""} on ${v.measuredOn}, ${v.pairs ?? v.variants?.length ?? 0} ${v.pairs === undefined ? "variants" : "pairs"}: ${String(v.why).slice(0, 160)}`);
  return lines.join("\n");
}
