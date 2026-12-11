/**
 * Recording a loom_submit outcome through the same APIs loom_try uses (lib/trial.ts runTrial's tail), so closed doors,
 * streaks, the ledger, the champion and result delivery work the same for both:
 *   - a variant row (stages, rounds, metrics, verdict, conditions with the recipe and the machine it was measured on);
 *   - a lever row (kept, rejected, inconclusive; "open" for a failure the lane repairs; none when unmeasured);
 *   - a closed door on a reject (lib/closeddoors.ts);
 *   - on a keep: the champion commit (git.adopt), state.json champion with measuredOn `box[:device]`, and a line in
 *     the cross-project recipe memory when it is on (lib/recipes.ts);
 *   - an event, the one-line verdict.json in the submission's result directory, and the result for the agent
 *     (lib/queue.ts finish, delivered by extensions/loom-bench.ts like a loom_try result).
 * Left out on purpose (docs/submit.md): the stack, promotion batches, warm A/B, kernel proxy and mechanism checks.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import type { Git } from "./git.ts";
import { type Ledger, UNMEASURED } from "./ledger.ts";
import { type Decided, type Round, fmtPct, meanMetrics } from "./measure.ts";
import { recordTrialClosedDoor } from "./closeddoors.ts";
import { emitEvent } from "./events.ts";
import { analyseLever } from "./levernotes.ts";
import { recordRecipe } from "./recipes.ts";
import { finish, type QueueItem } from "./queue.ts";
import { updateState } from "./state.ts";
import type { FailureClass } from "./submitclass.ts";
import type { GateLine } from "./pairs.ts";
import type { StageRecord, Status } from "./trial.ts";

export interface SubmitOutcome {
  status: Extract<Status, "kept" | "rejected" | "inconclusive" | "failed" | "unmeasured">;
  /** The failure class, when a step failed (test: a gate said fail; halt: never retried). */
  cls?: FailureClass;
  /** One line: why. */
  why: string;
  /** For a reject: worse, noise, regress, screen or test. */
  rejectKind?: "worse" | "noise" | "regress" | "screen" | "test";
  decided?: Decided;
  rounds: Round[];
  gates: Array<GateLine & { required: boolean }>;
  steps: StageRecord[];
  /** The relevant lines of a failed step's log. */
  logLines?: string;
  retries: number;
  /** No A/A calibration for the machine: the floor is the recipe's keep.noiseFloorPct. */
  uncalibrated: boolean;
  champion: { label: string; commit: string };
  /** The commit measured (the frozen one, or its rebase onto the champion), the HEAD it was frozen on, and its env. */
  commit: string;
  head?: string;
  env?: Record<string, string>;
  recipe: string;
  /** box, or box:device. */
  measuredOn: string;
  /** Pairs whose AB/BA order did not continue the bench's alternation (the script ignores {offset}). */
  misordered?: number;
  /** The profile of a keep: its log, and the parsed hotspot table when the recipe's profile makes one. */
  profile?: { log: string; tail: string; table?: string };
  /** Lock and queue waits that delayed the run (lib/recipesession.ts waitNote), so the lane need not poll for them. */
  waited?: string;
  resultDir: string;
}

export interface ConcludeDeps {
  cfg: LoomConfig;
  ledger: Ledger;
  git: Git;
  now?: () => number;
}

const show = (k: string, c: { base: number; cand: number; deltaPct: number; ciLowPct: number; ciHighPct: number; verdict: string; pairs: number }) =>
  `  ${k}: ${c.base.toFixed(2)} -> ${c.cand.toFixed(2)} (${fmtPct(c.deltaPct)} [${fmtPct(c.ciLowPct)}, ${fmtPct(c.ciHighPct)}], ${c.verdict}, n=${c.pairs})`;

/** The message the lane gets: short. Verdict and deltas with CIs and gates; or the class and the relevant lines. */
export function submitSummary(item: QueueItem, o: SubmitOutcome): string {
  const head = `${item.frozen.trial} ${item.input.lever}`;
  const where = `on ${o.measuredOn}${o.uncalibrated ? " (uncalibrated: floor keep.noiseFloorPct; loom-pi submit calibrate)" : ""}`;
  const deltas = Object.entries(o.decided?.comparisons ?? {}).map(([k, c]) => show(k, c));
  const gates = o.gates.length ? [`gates: ${o.gates.map((g) => `${g.name} ${g.pass ? "pass" : "FAIL"}${g.detail ? ` (${g.detail})` : ""}${g.required ? "" : " (informational)"}`).join("; ")}`] : [];
  const lines: string[] = [];
  if (o.status === "kept") lines.push(`${head}: KEPT vs ${o.champion.label} ${where}, ${o.rounds.length} pairs: ${o.why}`, ...deltas, ...gates, "Committed as the new champion.", ...(o.profile ? (o.profile.table ? [`profile (${o.profile.log}):`, o.profile.table] : [`profile: ${o.profile.log}`]) : []));
  else if (o.status === "rejected") lines.push(`${head}: REJECTED vs ${o.champion.label} ${where}: ${o.why}`, ...deltas, ...gates, ...(o.logLines && o.cls === "test" ? [o.logLines] : []), "Champion unchanged; a closed door was recorded.");
  else if (o.status === "inconclusive") lines.push(`${head}: INCONCLUSIVE vs ${o.champion.label} ${where} after ${o.rounds.length} pairs: ${o.why}`, ...deltas, "Not kept, not shown worse: you judge (a bigger change, or submit with more pairs).");
  else if (o.status === "failed") lines.push(`${head}: FAILED (${o.cls}): ${o.why}`, ...(o.logLines ? [o.logLines] : []), "Repair the change and submit again.");
  else if (o.cls === "halt") lines.push(`${head}: NOT MEASURED: ${o.why}. An incident went to the overseer; a person clears the halt. Not a verdict on the change. Do not poll the HALT: with nothing else to do, loom_block {on: "halt"} wakes you when it is cleared; then submit again.`, ...(o.logLines ? [o.logLines] : []));
  else lines.push(`${head}: UNMEASURED${o.retries ? ` after ${o.retries} retr${o.retries === 1 ? "y" : "ies"}` : ""} (${o.cls ?? "infra"}): ${o.why}. Not a verdict on the change; submit it again as is when the machine is healthy.`);
  if (o.waited) lines.push(`note: ${o.waited}`);
  if (o.misordered) lines.push(`note: ${o.misordered} pair(s) ran out of ABBA order: the bench ignores {offset}`);
  return lines.join("\n");
}

/**
 * The one-line verdict file overseers read (the overseer watcher reads `verdict` and `summary` from verdict.json files
 * under STATE/submit/; supervise.digest.verdictDirs).
 */
export function verdictRecord(item: QueueItem, o: SubmitOutcome, ts: string) {
  const summary = submitSummary(item, o).split("\n")[0].slice(0, 300);
  return {
    verdict: o.cls === "halt" ? "halted" : o.status,
    summary,
    ts,
    trial: item.frozen.trial,
    lever: item.input.lever,
    ...(item.input.family ? { family: item.input.family } : {}),
    recipe: o.recipe,
    status: o.status,
    ...(o.cls ? { class: o.cls } : {}),
    why: o.why,
    measuredOn: o.measuredOn,
    uncalibrated: o.uncalibrated,
    champion: o.champion.label,
    commit: o.commit,
    pairs: o.rounds.length,
    retries: o.retries,
    ...(o.waited ? { waited: o.waited } : {}),
    metrics: Object.fromEntries(Object.entries(o.decided?.comparisons ?? {}).map(([k, c]) => [k, { deltaPct: c.deltaPct, ciLowPct: c.ciLowPct, ciHighPct: c.ciHighPct, verdict: c.verdict }])),
    gates: o.gates.map((g) => ({ name: g.name, pass: g.pass, required: g.required })),
  };
}

export async function conclude(d: ConcludeDeps, item: QueueItem, o: SubmitOutcome): Promise<{ status: SubmitOutcome["status"]; summary: string }> {
  const { cfg, ledger, git } = d;
  const now = d.now ?? Date.now;
  const ts = new Date(now()).toISOString();
  const { frozen, input } = item;
  const trial = frozen.trial;
  const metrics = o.rounds.length ? meanMetrics(o.rounds, "trial") : {};
  const verdict =
    o.status === "kept"
      ? `better: ${o.why}`
      : o.status === "rejected"
        ? o.rejectKind === "worse" || o.rejectKind === "noise"
          ? `${o.rejectKind}: ${o.why}`
          : `rejected: ${o.rejectKind ?? "rejected"}: ${o.why}`
        : o.status === "inconclusive"
          ? `inconclusive: ${o.why}`
          : o.status === "failed"
            ? `failed: ${o.cls}: ${o.why}`
            : `${UNMEASURED}: ${o.why}`;
  const [box, device] = o.measuredOn.split(":");
  const row = ledger.append({
    kind: "variant",
    label: trial,
    env: o.env ?? frozen.env,
    ...(frozen.envDiff ? { envDiff: frozen.envDiff } : {}),
    conditions: { hash: frozen.hash, box, ...(device ? { device } : {}), recipe: o.recipe, measuredOn: o.measuredOn, ...(o.uncalibrated ? { uncalibrated: true } : {}) },
    ...(Object.keys(metrics).length ? { metrics } : {}),
    stages: o.steps,
    verdict,
    vs: o.champion.label,
    ...(o.rounds.length ? { rounds: o.rounds.map((r) => ({ c: r.champ, t: r.trial, ...(r.at ? { at: r.at } : {}) })) } : {}),
    ...(o.gates.length ? { gate: o.gates.every((g) => g.pass || !g.required) ? ("pass" as const) : ("fail" as const) } : {}),
    ...(input.hypothesis ? { hypothesis: input.hypothesis } : {}),
    ...(input.summary ? { summary: input.summary } : {}),
  });
  // A lever row for everything that says something about the change: never for an unmeasured one.
  if (o.status !== "unmeasured") {
    const a = analyseLever(cfg, ledger, { lever: input.lever, text: `${input.family ?? ""} ${input.hypothesis ?? ""}`.trim() });
    ledger.append({
      kind: "lever",
      source: "harness",
      lever: input.lever,
      outcome: o.status === "kept" ? "kept" : o.status === "failed" ? "open" : o.status,
      reason: o.why,
      evidence: `${trial} ${row.id}`,
      ...a.fields,
    });
  }
  if (o.status === "rejected") {
    recordTrialClosedDoor(cfg, {
      trial,
      lever: input.lever,
      knobs: frozen.envDiff?.set,
      kernels: input.kernels,
      outcome: o.rejectKind === "worse" ? "worse" : o.rejectKind === "noise" ? "noise" : "rejected",
      cause: o.why,
      comparisons: o.decided?.comparisons,
      mechanism: [input.family, input.hypothesis].filter(Boolean).join(": ") || undefined,
    });
  }
  if (o.status === "kept") {
    const gains = Object.entries(o.decided?.comparisons ?? {}).map(([k, c]) => `${k} ${fmtPct(c.deltaPct)}`).join(", ");
    const commit = await git.adopt(o.commit, o.head ?? frozen.head, `champion ${trial}: ${input.lever} (loom_submit ${o.recipe} on ${o.measuredOn}${gains ? `: ${gains}` : ""})`).catch(() => o.commit);
    updateState(cfg.stateDir, (s) => {
      s.champion = { label: trial, hash: frozen.hash, commit, env: o.env ?? frozen.env, metrics, ts, measuredOn: o.measuredOn };
    });
    emitEvent(cfg, "kept", `${trial} ${input.lever}: ${gains} (loom_submit ${o.recipe} on ${o.measuredOn})`, { trial, lever: input.lever, recipe: o.recipe });
    const best = Object.values(o.decided?.comparisons ?? {}).reduce((m, c) => Math.max(m, c.verdict === "better" ? Math.abs(c.deltaPct) : 0), 0);
    try {
      recordRecipe(cfg, { lever: input.lever, text: `${input.lever}: ${input.hypothesis ?? ""} (${gains}; ${o.measuredOn})`, ...(best > 0 ? { gainPct: best } : {}), ts });
    } catch {
      // the shared memory is a convenience; the ledger is the record
    }
  } else if (o.status === "unmeasured" && o.cls !== "halt") emitEvent(cfg, "infra", `${trial} ${input.lever}: unmeasured after ${o.retries} retr${o.retries === 1 ? "y" : "ies"}: ${o.why}`.slice(0, 400), { trial, recipe: o.recipe });
  else if (o.status !== "unmeasured") emitEvent(cfg, "result", `${trial} ${input.lever}: ${o.status}${o.cls ? ` (${o.cls})` : ""}: ${o.why}`.slice(0, 400), { trial, status: o.status, recipe: o.recipe });
  const summary = submitSummary(item, o);
  fs.mkdirSync(o.resultDir, { recursive: true });
  fs.writeFileSync(path.join(o.resultDir, "verdict.json"), `${JSON.stringify(verdictRecord(item, o, ts))}\n`);
  finish(cfg.stateDir, trial, { trial, status: o.status, summary }, new Date(now()));
  return { status: o.status, summary };
}
