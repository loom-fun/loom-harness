/**
 * One run of a recipe's steps (docs/submit.md): how a step reaches its machine, how a failed step is classified,
 * retried or controlled on the champion, and how a commit is staged and built once per machine. loom_submit
 * (lib/submitrun.ts), the shootout (lib/shootout.ts), the recipe profile (lib/recipeprofile.ts) and the release recipe
 * (lib/releaserecipe.ts) all run their steps through one of these, so they share the retries, the failure table and the
 * "prepared" markers.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import type { Git } from "./git.ts";
import { workspaceTag } from "./lockroot.ts";
import { type Recipe, type StepName, envWords, fillStep, machineVars, calibrationKey } from "./recipe.ts";
import { type FailureClass, type StepFailure, classify } from "./submitclass.ts";
import { type SpawnFn, type StepResult, type Transport, type TransportName, getTransport } from "./transport.ts";
import type { StageRecord } from "./trial.ts";

export interface SessionDeps {
  cfg: LoomConfig;
  git: Git;
  /** Which transport runs a step (default: the registry; tests inject fakes). */
  transport?: (name: TransportName) => Transport;
  spawn?: SpawnFn;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (s: string) => void;
}

/** What a step runs: a commit with its env; the champion's arm fills the candidate's placeholders with its own. */
export interface Arm {
  commit: string;
  env: Record<string, string>;
  champion?: boolean;
  /** Shown in the step's tag and record (a shootout variant's name). */
  name?: string;
}

export type StepOutcome = { ok: true; r: StepResult } | { ok: false; cls: FailureClass; why: string; tail: string };

export interface StepExtra {
  pairs?: number;
  offset?: number;
  name?: string;
  timeoutS?: number;
  /** More placeholder values ({variants}, {scenario}). */
  vars?: Record<string, string>;
  results?: string[];
  /** Where the step runs: the recipe's machine (default) or this one. */
  where?: "recipe" | "local";
}

export type RecipeSession = ReturnType<typeof recipeSession>;

/**
 * A session for one submission (`trial` names its steps; `dir` holds their logs). `changed` are the workspace paths the
 * change touched (a preflight refusal of one of them is the change's fault).
 */
export function recipeSession(d: SessionDeps, r: Recipe, o: { trial: string; dir: string; lever?: string; champion: Arm; changed: string[]; steps?: StageRecord[] }) {
  const { cfg, git } = d;
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise((res) => setTimeout(res, ms)));
  const log = d.log ?? (() => {});
  const tr = d.transport ?? getTransport;
  const lane = workspaceTag(cfg.workspace);
  const boxVars = machineVars(cfg, r);
  const measuredOn = calibrationKey(r);
  const dirOf = (commit: string) => fillStep(r.candDir, { commit, lane, trial: o.trial, workspace: cfg.workspace, repo: cfg.submit.repo, box: r.box }, boxVars);
  const common = { trial: o.trial, lane, workspace: cfg.workspace, repo: cfg.submit.repo, box: r.box, device: r.device ?? "", champion: o.champion.commit, championDir: dirOf(o.champion.commit), champEnv: envWords(o.champion.env) };
  const armVars = (arm: Arm) => ({ ...common, commit: arm.commit, candDir: arm.champion ? common.championDir : dirOf(arm.commit), candEnv: envWords(arm.champion ? o.champion.env : arm.env) });
  const steps: StageRecord[] = o.steps ?? [];
  /** Seconds each step waited for its machine's lock (reported in the verdict when it delayed the run). */
  const waits: Array<{ tag: string; waitS: number }> = [];
  /** lastDir: the local directory of the last step run (its step.log and fetched results). */
  const s = { steps, waits, retries: 0, lastDir: "", measuredOn, dirOf, armVars, runStep, settle, simple, prepare };
  let seq = 0;

  /** One step on its machine (stage and check: this one); a thrown transport error is rc -1. */
  async function runStep(step: StepName, arm: Arm, tpl: string, extra: StepExtra = {}): Promise<StepResult> {
    const label = extra.name ?? arm.name;
    const tag = `${o.trial}-${++seq}-${step}${label ? `-${label}` : ""}${arm.champion ? "-champ" : ""}`.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 100);
    const vars = { ...armVars(arm), ...(extra.pairs !== undefined ? { pairs: String(extra.pairs), offset: String(extra.offset ?? 0) } : { pairs: "0", offset: "0" }), step: tag, ...(extra.vars ?? {}) };
    s.lastDir = path.join(o.dir, "steps", tag);
    const where: TransportName = step === "stage" || step === "check" || extra.where === "local" ? "local" : r.transport;
    const t0 = now();
    let res: StepResult;
    try {
      const outDir = fillStep(r.outDir, vars, boxVars);
      let src: string | undefined;
      if (/\{src\}/.test(tpl)) {
        src = path.join(cfg.stateDir, "trees", `${o.trial}-submit`);
        fs.rmSync(src, { recursive: true, force: true });
        await git.exportTo(arm.commit, src);
      }
      const results = extra.results?.map((f) => fillStep(f, { ...vars, out: outDir }, boxVars));
      const cmd = fillStep(tpl, { ...vars, out: outDir, ...(src ? { src } : {}) }, boxVars);
      log(`${tag}: ${cmd.slice(0, 300)}\n`);
      res = await tr(where).run(
        cfg,
        { box: where === "local" ? "local" : r.box, ...(where !== "local" && r.device ? { device: r.device } : {}), cmd, tag, stage: step, ...(o.lever ? { lever: o.lever } : {}), who: lane, priority: "trial", timeoutS: extra.timeoutS ?? r.timeoutS[step], localDir: path.join(o.dir, "steps", tag), changed: o.changed, ...(results?.length ? { results } : {}) },
        { ...(d.spawn ? { spawn: d.spawn } : {}), now, sleep, out: (x) => log(x) },
      );
    } catch (e) {
      res = { rc: -1, tail: String((e as Error).message ?? e), files: {}, phases: {}, waitS: 0, holdS: 0 };
    }
    if (res.waitS > 0) waits.push({ tag, waitS: res.waitS });
    steps.push({ name: `${step}${label ? `:${label}` : ""}${arm.champion ? " (champion)" : ""}`, ok: res.rc === 0, seconds: (now() - t0) / 1000, ...(res.rc !== 0 ? { detail: `exit ${res.rc}` } : {}) });
    // The whole log when the transport left it (STEP/step.log): output lines are read from it, not from a tail.
    const full = path.join(o.dir, "steps", tag, "step.log");
    try {
      if (fs.existsSync(full)) return { ...res, tail: fs.readFileSync(full, "utf-8") };
    } catch {
      // the tail it returned
    }
    return res;
  }

  /**
   * A step until it succeeds or fails for good: `run` returns the result and, if it failed, the failure; `control`
   * runs the same step on the champion when the table asks. Infra is retried within the session's budget.
   */
  async function settle(run: () => Promise<{ r: StepResult; fail?: Omit<StepFailure, "changed"> }>, control?: () => Promise<boolean>): Promise<StepOutcome> {
    for (;;) {
      const { r: res, fail } = await run();
      if (!fail) return { ok: true, r: res };
      let c = classify({ ...fail, changed: o.changed });
      if (c.cls === "control") c = classify({ ...fail, changed: o.changed, controlOk: control ? await control() : false });
      if (c.cls === "control") c = { cls: "infra", why: c.why };
      if (c.cls === "infra" && s.retries < r.retries) {
        s.retries++;
        log(`${o.trial}: ${c.why}; retry ${s.retries}/${r.retries}\n`);
        await sleep(r.retryWaitS * s.retries * 1000);
        continue;
      }
      return { ok: false, cls: c.cls as FailureClass, why: c.why, tail: fail.tail };
    }
  }

  /** A step whose only contract is its exit code. */
  function simple(step: StepName, arm: Arm, tpl: string, extra: StepExtra = {}) {
    return settle(async () => {
      const res = await runStep(step, arm, tpl, extra);
      return { r: res, ...(res.rc !== 0 ? { fail: { step, arm: arm.champion ? ("champion" as const) : ("candidate" as const), rc: res.rc, tail: res.tail } } : {}) };
    });
  }

  /** Stage and build a commit once per recipe and machine (a marker under STATE/submit/prepared). */
  async function prepare(arm: Arm): Promise<StepOutcome | undefined> {
    const marker = path.join(cfg.stateDir, "submit", "prepared", `${r.name}-${measuredOn.replace(/[^\w.-]/g, "_")}`, arm.commit);
    if (fs.existsSync(marker)) return undefined;
    for (const [step, tpl] of [["stage", r.stage], ["build", r.build]] as const) {
      if (!tpl) continue;
      const x = await simple(step, arm, tpl);
      if (!x.ok) return x;
    }
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, new Date(now()).toISOString());
    return undefined;
  }

  return s;
}

/** The lock waits of a session as one line for a verdict, when they delayed it by `minS` or more; else "". */
export function waitNote(waits: Array<{ waitS: number }>, where: string, minS = 60): string {
  const total = waits.reduce((a, w) => a + w.waitS, 0);
  if (total < minS) return "";
  const mins = total >= 120 ? `${Math.round(total / 60)} min` : `${Math.round(total)} s`;
  return `waited ${mins} for the lock on ${where} (${waits.filter((w) => w.waitS > 0).length} step(s)); the queue handled it, nothing to poll`;
}
