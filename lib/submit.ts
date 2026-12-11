/**
 * Asynchronous trials: loom_try returns at once and the trial runs in the background, so the agent can keep
 * working while a build and benchmark take minutes (in the Inkling session the model and the benchmarks never
 * overlapped: 5.3 h of generation and 8.3 h of waiting in 14.9 active hours).
 *
 * At most `maxInFlight` trials (one running, one queued by default): enough to keep the GPU busy, few enough that
 * the agent does not lose track. The source is frozen at submission, so later edits never leak into a queued trial.
 */

import type { LoomConfig } from "./config.ts";
import type { Git } from "./git.ts";
import { placementError, stripDisabledBox } from "./runnerfair.ts";
import { type Probe, preflight } from "./gpu.ts";
import type { Ledger } from "./ledger.ts";
import { enqueue, inFlight } from "./queue.ts";
import { emitEvent } from "./events.ts";
import { holdsWork, pausedText } from "./pause.ts";
import { streakBlock } from "./streak.ts";
import { type Frozen, type TryInput, findRepeat, focusError, freeze, preTrialRefusal, trialHash, withChampionEnv } from "./trial.ts";
import { syncLeverGoals } from "./levergoals.ts";
import { parkUnderMde } from "./stack.ts";
import { readState, updateState } from "./state.ts";
import { championEnv, formatEnvDiff } from "./envmerge.ts";
import { findPriorAttempts, formatPriorAttempts } from "./closeddoors.ts";
import { formatQueueDepth, queueDepthPerGpu } from "./fleetrunner.ts";
import { gpuStatus } from "./gpulock.ts";

export function asyncMode(cfg: LoomConfig): { async: boolean; why: string } {
  const mode = cfg.trial.async;
  if (mode === "never") return { async: false, why: "trial.async is never" };
  if (mode === "auto" && cfg.agent.location === "local") return { async: false, why: "a local agent waits for each trial (its own generation would use the GPU during measurement)" };
  if (!/\{src\}/.test(cfg.commands.build ?? "")) return { async: false, why: "commands.build reads the live source tree (it has no {src}), so later edits could leak into a running build" };
  return { async: true, why: mode === "always" ? "trial.async is always" : "remote agent" };
}

/** Median wall time of recent finished trials, from the stage timings in the ledger. */
export function typicalTrialMinutes(ledger: Ledger, last = 6): number | undefined {
  const rows = ledger.query({ kind: "variant", limit: last }).filter((r) => r.stages?.length);
  if (!rows.length) return undefined;
  const mins = rows.map((r) => r.stages!.reduce((a, s) => a + s.seconds, 0) / 60).sort((a, b) => a - b);
  return mins[Math.floor(mins.length / 2)];
}

export const WHILE_YOU_WAIT =
  "While it runs: prepare the next change in the working tree (it will not affect this trial), read code, record findings with loom_note, or ask a companion. Builds, compiles and other CPU-heavy commands are held while a measurement is in progress, because on this machine they would distort it.";

export interface SubmitDeps {
  cfg: LoomConfig;
  ledger: Ledger;
  git: Git;
  probe: Probe;
  owned?: () => { pids: ReadonlySet<number>; roots: ReadonlySet<number> };
  startRunner: () => void;
}

export type Submitted = { kind: "queued" | "repeat" | "refused" | "full" | "parked"; trial?: string; text: string };

export async function submitTrial(d: SubmitDeps, input: TryInput): Promise<Submitted> {
  input = withChampionEnv(d.cfg.stateDir, d.ledger, input);
  const paused = holdsWork(d.cfg.stateDir);
  if (paused) return { kind: "refused", text: `Not submitted: ${pausedText(paused)}. Nothing was changed; end your turn.` };
  // If a trial named a disabled box (e.g. retired rig2 from a stale session), strip the disabled box so it places on an enabled machine.
  const stripped = stripDisabledBox(d.cfg, input);
  input = stripped.input;
  const badFocus = focusError(d.cfg, input) ?? placementError(d.cfg, input);
  if (badFocus) return { kind: "refused", text: badFocus };
  // Large levers become queue goals before the trial is judged against them (lib/levergoals.ts).
  syncLeverGoals(d.cfg, d.ledger);
  // An exact change too small to measure while a large lever is open: parked on the stack, not refused.
  const parkedText = await parkUnderMde(d, input);
  if (parkedText) return { kind: "parked", text: parkedText };
  const pre = preTrialRefusal(d.ledger, d.cfg, input);
  if (pre) return { kind: "refused", text: `Not submitted: ${pre}. Nothing was changed.` };
  const blocked = streakBlock(d.ledger, d.cfg.rules.streak);
  if (blocked) {
    emitEvent(d.cfg, "plateau", blocked.slice(0, 400));
    return { kind: "refused", text: blocked };
  }
  const flight = inFlight(d.cfg.stateDir);
  if (flight.length >= d.cfg.trial.maxInFlight) {
    return {
      kind: "full",
      text: `${flight.length} trials are already in flight (${flight.map((i) => `${i.frozen.trial} ${i.input.lever}`).join("; ")}). Their results will arrive as messages; keep preparing the next change meanwhile.`,
    };
  }
  const hash = await trialHash(d.git, input);
  const repeat = findRepeat(d.ledger, hash, flight.map((i) => ({ trial: i.frozen.trial, hash: i.frozen.hash })), readState(d.cfg.stateDir).champion?.label);
  if (repeat) return { kind: "repeat", text: `Repeat: this exact source and env was ${repeat}. Change something before trying again.` };
  // Submit-time no-op check (pure git hash compare, zero build): if source files in scope and env knobs match the
  // champion identically, reject synchronously instead of occupying a queue slot.
  const champ = readState(d.cfg.stateDir).champion;
  const noEnvChange = Object.keys(input.envDiff?.set ?? {}).length === 0 && (input.envDiff?.removed ?? []).length === 0;
  if (champ?.commit && noEnvChange && !input.fix && !input.rerun && !input.perfExemptReason) {
    const changed = await d.git.differing(champ.commit);
    if (!changed.length) {
      return { kind: "refused", text: `No-op: source files in scope and env knobs are identical to champion ${champ.label} (${champ.commit.slice(0, 8)}). Nothing was queued.` };
    }
  }
  // A busy GPU is no reason to refuse a submission: the trial queues and waits its turn (lib/trial.ts runTrial).
  const own = d.owned?.();
  const pf = await preflight(d.cfg, d.probe, own?.pids, own?.roots);
  const waitNote = pf.ok ? "" : ` It will wait for the GPU (now: ${pf.refusals.join("; ")}).`;
  // Never two candidates in flight editing the same file: a version of an in-flight trial's files that is neither
  // that trial's nor the champion's entangles the two changes. Holding its version, or the champion's, is fine: when
  // it runs, the candidate is rebased onto whatever was decided (rebaseOntoChampion).
  for (const f of flight) {
    const fBase = f.frozen.head ?? f.frozen.base?.commit;
    if (!fBase) continue;
    const theirs = await d.git.differing(fBase, f.frozen.commit);
    const notTheirs = await d.git.differing(f.frozen.commit, undefined, theirs);
    const mine = await d.git.differing(fBase, undefined, notTheirs);
    if (mine.length) {
      return { kind: "refused", text: `Not submitted: ${f.frozen.trial} (${f.input.lever}) is in flight and changes ${mine.slice(0, 4).join(", ")}, which you changed again since. Wait for its result (it arrives as a message), or work on other files meanwhile.` };
    }
  }
  const frozen = await freeze(d, input, hash, Date.now, flight.map((i) => i.frozen));
  enqueue(d.cfg.stateDir, { frozen, input });
  d.startRunner();
  const ahead = flight.length;
  const typical = typicalTrialMinutes(d.ledger);
  const eta = typical === undefined ? "" : ` Recent trials took about ${Math.round(typical * (ahead + 1))} min${ahead ? " including the one ahead of it" : ""}.`;
  const priorNote = d.cfg.closedDoors.enabled
    ? formatPriorAttempts(
        findPriorAttempts(d.cfg, {
          lever: input.lever,
          knobs: frozen.envDiff?.set,
          kernels: input.kernels,
          newKernels: input.dispatched,
          text: `${input.lever} ${input.hypothesis ?? ""} ${input.mechanism ?? ""}`,
        }),
      )
    : "";
  const depthLine = formatQueueDepth(queueDepthPerGpu(d.cfg));
  return {
    kind: "queued",
    trial: frozen.trial,
    text: `${frozen.trial} ${input.lever}: ${ahead ? `queued behind ${flight[flight.length - 1].frozen.trial}` : "started"} with the source as it is now, ${frozen.envDiff ? formatEnvDiff(frozen.envDiff, championEnv(d.ledger, readState(d.cfg.stateDir).champion)) : "env as given"}. The result will arrive as a message.${eta}${waitNote} (${depthLine}).${priorNote ? `\n${priorNote}` : ""}\n${WHILE_YOU_WAIT}`,
  };
}

/* ------------------------------------------------------------------------------------------ */
/* loom_submit (docs/submit.md): the same front, a recipe instead of the trial runner          */

/** At most this many loom_submit candidates in flight (one running, the rest queued back to back). */
export const SUBMIT_MAX_IN_FLIGHT = 4;

export interface SubmitRecipeDeps {
  cfg: LoomConfig;
  ledger: Ledger;
  git: Git;
  run: import("./exec.ts").Runner;
  startRunner: () => void;
  now?: () => number;
}

/**
 * Queue a candidate for its recipe: loom_try's refusals (pause, idea and lead rules, the same-failure streak), a
 * repeat of a measured candidate, a no-op, then freeze (the work tree as a snapshot, or the given commit) and enqueue
 * for scripts/submit-run.mjs. Never measures anything itself.
 */
export async function submitRecipe(d: SubmitRecipeDeps, input: TryInput & { recipe: string }, commit?: string): Promise<Submitted> {
  const { parseRecipe, calibrationKey } = await import("./recipe.ts");
  const parsed = parseRecipe(d.cfg, input.recipe);
  if ("errors" in parsed) return { kind: "refused", text: `Not submitted: ${parsed.errors.join("; ")}.` };
  if (parsed.recipe.kind !== "bench") return { kind: "refused", text: `Not submitted: recipe ${input.recipe} is a ${parsed.recipe.kind} recipe; loom_submit runs bench recipes${parsed.recipe.kind === "shootout" ? " (use loom_shootout)" : ""}.` };
  const known = parsed.recipe.bench.metrics;
  const unknown = (input.primary ?? []).filter((m) => known.length && !known.includes(m));
  if (unknown.length) return { kind: "refused", text: `Not submitted: primary ${unknown.join(", ")} is not a metric of recipe ${input.recipe} (${known.join(", ")}).` };
  input = withChampionEnv(d.cfg.stateDir, d.ledger, input) as TryInput & { recipe: string };
  const paused = holdsWork(d.cfg.stateDir);
  if (paused) return { kind: "refused", text: `Not submitted: ${pausedText(paused)}. Nothing was changed; end your turn.` };
  const pre = preTrialRefusal(d.ledger, d.cfg, input);
  if (pre) return { kind: "refused", text: `Not submitted: ${pre}. Nothing was changed.` };
  const blocked = streakBlock(d.ledger, d.cfg.rules.streak);
  if (blocked) {
    emitEvent(d.cfg, "plateau", blocked.slice(0, 400));
    return { kind: "refused", text: blocked };
  }
  const flight = inFlight(d.cfg.stateDir);
  const mine = flight.filter((i) => !!i.input.recipe);
  if (mine.length >= SUBMIT_MAX_IN_FLIGHT) return { kind: "full", text: `${mine.length} candidates are already in flight (${mine.map((i) => `${i.frozen.trial} ${i.input.lever}`).join("; ")}). Their verdicts arrive as messages; prepare the next change meanwhile.` };
  const champ = readState(d.cfg.stateDir).champion;
  const salt = JSON.stringify([...Object.entries(input.env ?? {}).sort(), ["(recipe)", input.recipe]]);
  let hash: string;
  if (commit) {
    const tree = await d.run("git", ["rev-parse", "--verify", "-q", `${commit}^{tree}`], { cwd: d.cfg.workspace });
    if (tree.code !== 0) return { kind: "refused", text: `Not submitted: ${commit} is not a commit in ${d.cfg.workspace}.` };
    hash = (await import("node:crypto")).createHash("sha256").update(`${tree.stdout.trim()}\0${salt}`).digest("hex");
  } else {
    const noEnvChange = Object.keys(input.envDiff?.set ?? {}).length === 0 && (input.envDiff?.removed ?? []).length === 0;
    if (champ?.commit && noEnvChange && !(await d.git.differing(champ.commit)).length) return { kind: "refused", text: `No-op: the source in scope and the env knobs are identical to champion ${champ.label}. Nothing was queued.` };
    hash = await d.git.sourceHash(salt);
  }
  const repeat = findRepeat(d.ledger, hash, flight.map((i) => ({ trial: i.frozen.trial, hash: i.frozen.hash })), champ?.label);
  if (repeat) return { kind: "repeat", text: `Repeat: this exact source, env and recipe was ${repeat}. Change something before submitting again.` };
  let frozen: Frozen;
  if (commit) {
    const st = updateState(d.cfg.stateDir, (s) => {
      s.trialSeq = (s.trialSeq ?? 0) + 1;
    });
    const trial = `t${st.trialSeq}`;
    const full = (await d.run("git", ["rev-parse", "--verify", "-q", `${commit}^{commit}`], { cwd: d.cfg.workspace })).stdout.trim();
    await d.git.setRef(`refs/loom-distro/trials/${trial}`, full);
    const head = await d.git.parent(full);
    frozen = { trial, hash, commit: full, ...(head ? { head } : {}), env: input.env ?? {}, ...(input.envDiff ? { envDiff: input.envDiff } : {}), submittedAt: new Date((d.now ?? Date.now)()).toISOString(), ...(st.champion ? { base: { label: st.champion.label, commit: st.champion.commit } } : {}) };
  } else frozen = await freeze(d, input, hash, d.now ?? Date.now);
  enqueue(d.cfg.stateDir, { frozen, input });
  d.startRunner();
  const prior = d.cfg.closedDoors.enabled ? formatPriorAttempts(findPriorAttempts(d.cfg, { lever: input.lever, knobs: frozen.envDiff?.set, text: `${input.lever} ${input.family ?? ""} ${input.hypothesis ?? ""}` })) : "";
  const ahead = mine.length;
  return {
    kind: "queued",
    trial: frozen.trial,
    text: `${frozen.trial} ${input.lever}: queued for recipe ${input.recipe} on ${calibrationKey(parsed.recipe)}${ahead ? `, behind ${ahead}` : ""} (${commit ? `commit ${frozen.commit.slice(0, 10)}` : "the work tree as it is now"}). The verdict arrives as a message; infra failures are retried without you. Keep the next candidate coming: 2-3 queued keeps the machine busy.${lockNote(d.cfg, parsed.recipe)}${prior ? `\n${prior}` : ""}`,
  };
}

/**
 * Queue a shootout (lib/shootout.ts): variants of one idea against the champion in one microbench run, ranked for the
 * agent. Refused while paused, for a recipe that is not a shootout, for more variants than the recipe allows, for a
 * commit that does not resolve, or for a quote in an env value ({variants} is one single-quoted word). Variants without
 * a commit use the work tree as it is now (snapshotted); "champion" names the champion's commit.
 */
export async function submitShootout(d: SubmitRecipeDeps, input: TryInput & { recipe: string }, variants: Array<{ name?: string; commit?: string; env?: Record<string, string | null> }>): Promise<Submitted> {
  const { parseRecipe, calibrationKey } = await import("./recipe.ts");
  const parsed = parseRecipe(d.cfg, input.recipe);
  if ("errors" in parsed) return { kind: "refused", text: `Not submitted: ${parsed.errors.join("; ")}.` };
  const r = parsed.recipe;
  if (r.kind !== "shootout" || !r.shootout) return { kind: "refused", text: `Not submitted: recipe ${input.recipe} is not a shootout recipe (kind "shootout").` };
  const paused = holdsWork(d.cfg.stateDir);
  if (paused) return { kind: "refused", text: `Not submitted: ${pausedText(paused)}. Nothing was changed; end your turn.` };
  if (!variants.length || variants.length > r.shootout.maxVariants) return { kind: "refused", text: `Not submitted: give 1 to ${r.shootout.maxVariants} variants (got ${variants.length}).` };
  const names = variants.map((v, i) => v.name ?? `v${i + 1}`);
  const badName = names.find((n) => !/^[\w.-]{1,40}$/.test(n) || n === "champion");
  if (badName !== undefined) return { kind: "refused", text: `Not submitted: variant name ${JSON.stringify(badName)}: use letters, digits, ".", "_" or "-" (and not "champion").` };
  if (new Set(names).size !== names.length) return { kind: "refused", text: "Not submitted: variant names must differ." };
  const quoted = variants.find((v) => Object.entries(v.env ?? {}).some(([k, x]) => /'/.test(k) || (typeof x === "string" && /'/.test(x))));
  if (quoted) return { kind: "refused", text: "Not submitted: an env knob of a variant contains a single quote; {variants} is passed as one single-quoted word." };
  const flight = inFlight(d.cfg.stateDir);
  const mine = flight.filter((i) => !!i.input.recipe);
  if (mine.length >= SUBMIT_MAX_IN_FLIGHT) return { kind: "full", text: `${mine.length} submissions are already in flight (${mine.map((i) => `${i.frozen.trial} ${i.input.lever}`).join("; ")}). Their results arrive as messages.` };
  const st = readState(d.cfg.stateDir);
  const resolved: Array<{ name: string; commit?: string; env: Record<string, string> }> = [];
  for (const [i, v] of variants.entries()) {
    let commit: string | undefined;
    if (v.commit === "champion") commit = st.champion?.commit ?? (await d.git.head());
    else if (v.commit) {
      const c = await d.run("git", ["rev-parse", "--verify", "-q", `${v.commit}^{commit}`], { cwd: d.cfg.workspace });
      if (c.code !== 0) return { kind: "refused", text: `Not submitted: variant ${names[i]}: ${v.commit} is not a commit in ${d.cfg.workspace}.` };
      commit = c.stdout.trim();
    }
    const env = Object.fromEntries(Object.entries(v.env ?? {}).filter(([, x]) => x !== null)) as Record<string, string>;
    resolved.push({ name: names[i], ...(commit ? { commit } : {}), env });
  }
  // The work tree is frozen only when a variant uses it; otherwise the trial id points at the first variant's commit.
  const hash = (await import("node:crypto")).createHash("sha256").update(JSON.stringify(["shootout", input.recipe, resolved])).digest("hex");
  let frozen: Frozen;
  if (resolved.some((v) => !v.commit)) frozen = await freeze(d, input, hash, d.now ?? Date.now);
  else {
    const s2 = updateState(d.cfg.stateDir, (s) => {
      s.trialSeq = (s.trialSeq ?? 0) + 1;
    });
    const trial = `t${s2.trialSeq}`;
    await d.git.setRef(`refs/loom-distro/trials/${trial}`, resolved[0].commit!);
    // Without a champion the variants are compared with HEAD as it is now (lib/shootout.ts).
    const head = await d.git.head();
    frozen = { trial, hash, commit: resolved[0].commit!, ...(head ? { head } : {}), env: {}, submittedAt: new Date((d.now ?? Date.now)()).toISOString(), ...(s2.champion ? { base: { label: s2.champion.label, commit: s2.champion.commit } } : {}) };
  }
  enqueue(d.cfg.stateDir, { frozen, input: { ...input, shootout: resolved } });
  d.startRunner();
  return {
    kind: "queued",
    trial: frozen.trial,
    text: `${frozen.trial} shootout ${input.lever}: ${resolved.length} variant(s) (${resolved.map((v) => v.name).join(", ")}) queued for recipe ${input.recipe} on ${calibrationKey(r)}${mine.length ? `, behind ${mine.length}` : ""}, ${r.shootout.pairs} pair(s) each in one run. The ranking arrives as a message; nothing is kept by a shootout. Keep working meanwhile.${lockNote(d.cfg, r)}`,
  };
}

/** Who holds the recipe's machine lock right now, so the lane need not ask (`gpu status`); "" when it is free. */
export function lockNote(cfg: LoomConfig, r: { box: string; device?: string; transport: string }): string {
  try {
    const name = r.device ? `${r.box}:${r.device}` : r.box;
    const st = gpuStatus(cfg.stateDir, name);
    if (!st.holders.length) return "";
    const h = st.holders[0];
    return ` The lock on ${name} is held now (${h.who}: ${String(h.purpose).slice(0, 60)}${st.waiters.length ? `; ${st.waiters.length} waiting` : ""}): it queues; the result says how long it waited. No need to poll gpu status.`;
  } catch {
    return "";
  }
}
