/**
 * The stack: exact changes too small to measure alone, parked until together they are worth a trial. The Inkling
 * run's one keep (t13, +1.1%) was such a stack, assembled by hand from changes that each read as noise (t5 +0.84%,
 * t11 +0.43% [+0.20, +0.65]).
 *
 * A change is parked when it is exact and either its forecast is below the minimum detectable effect while a large
 * lever is open (lib/levergoals.ts), or it was measured with a positive estimate under the floor. When the parked
 * estimates add up to stack.triggerMdes (2) times the MDE, the harness applies every parked change onto the champion
 * and queues that as one trial. Only that trial's own end-to-end measurement decides: parked estimates are not credited
 * and their pairs are not pooled in (six individually winning changes once stacked to a slower step). A stack that
 * loses leaves its members parked, and the same set is not tried again against the same champion.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { deviceKey, floorsFrom, readCalibration } from "./calibrate.ts";
import { sdkVersion } from "./conditions.ts";
import type { LoomConfig } from "./config.ts";
import type { Git } from "./git.ts";
import type { Ledger } from "./ledger.ts";
import { mdeGate } from "./levergoals.ts";
import { enqueue, inFlight } from "./queue.ts";
import { allowedBoxes } from "./runnerfair.ts";
import { readState, updateState } from "./state.ts";
import { type EnvDiff, championEnv } from "./envmerge.ts";
import type { Frozen, TryInput } from "./trial.ts";

export interface StackEntry {
  id: string;
  /** The trial that measured it, if it was measured alone. */
  trial?: string;
  lever: string;
  /** Its change: from base to commit. */
  commit: string;
  base: { label: string; commit: string };
  env: Record<string, string>;
  /** Its own knob change against its base champion's env (lib/envmerge.ts); older entries derive it from env. */
  envDiff?: EnvDiff;
  /** The focus it was tried under (lib/trial.ts focusError). */
  focus?: string;
  ideas: string[];
  estimatePct: number;
  metric: string;
  from: "forecast" | "measured";
  ts: string;
}

type Row =
  | { op: "park"; entry: StackEntry }
  | { op: "done"; ids: string[]; trial: string; kept: boolean; champion: string; ts: string }
  /** A stack trial found unfair later (e.g. t79, measured with the champion's knobs undone): its loss does not count. */
  | { op: "void"; trial: string; reason: string; ts: string }
  /** Taken off the stack (e.g. t83's s10, re-run alone under measure.focusAnyWin): no longer parked. */
  | { op: "unpark"; ids: string[]; reason: string; ts: string };

const file = (stateDir: string) => path.join(stateDir, "stack.jsonl");

function rows(stateDir: string): Row[] {
  try {
    return fs
      .readFileSync(file(stateDir), "utf-8")
      .split("\n")
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as Row];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

const append = (stateDir: string, r: Row) => {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(file(stateDir), `${JSON.stringify(r)}\n`);
};

/** Entries still parked (not kept in a stack that won). */
export function parked(stateDir: string): StackEntry[] {
  const all = rows(stateDir);
  const kept = new Set(all.flatMap((r) => (r.op === "done" && r.kept) || r.op === "unpark" ? r.ids : []));
  return all.flatMap((r) => (r.op === "park" && !kept.has(r.entry.id) ? [r.entry] : []));
}

/**
 * The minimum detectable effect on a metric: prefers the target box's calibrated floor (when `box` is given or
 * `allowedBoxes` resolves to a single enabled box, e.g. `rig3` when `trial.localTimed=false`), else local's, else `noiseFloorPct`.
 */
export function mdeFor(cfg: LoomConfig, metric: string, box?: string): number {
  const sdk = sdkVersion(cfg.venv);
  const target =
    box ??
    (() => {
      const allowed = allowedBoxes(cfg, {});
      return allowed?.length === 1 && allowed[0] !== "local" ? allowed[0] : undefined;
    })();
  return (
    floorsFrom(readCalibration(cfg.stateDir, deviceKey(sdk, target)), cfg)[metric] ??
    floorsFrom(readCalibration(cfg.stateDir, deviceKey(sdk)), cfg)[metric] ??
    cfg.noiseFloorPct
  );
}

export function park(stateDir: string, e: Omit<StackEntry, "id" | "ts">, now = new Date()): StackEntry {
  const entry = { ...e, id: `s${rows(stateDir).filter((r) => r.op === "park").length + 1}`, ts: now.toISOString() };
  append(stateDir, { op: "park", entry });
  return entry;
}

const setKey = (ids: string[]) => [...ids].sort().join(",");

/** The focus a group of entries is judged under: their own, else the focus whose primaries hold their metric. */
function groupFocus(cfg: LoomConfig, metric: string, entries: StackEntry[]): string | undefined {
  const own = entries.map((e) => e.focus).find(Boolean);
  if (own) return own;
  return Object.entries(cfg.measure.focusPrimary ?? {}).find(([, ms]) => ms.includes(metric))?.[0];
}

export interface StackGroup {
  metric: string;
  focus?: string;
  entries: StackEntry[];
  sumPct: number;
  needPct: number;
}

/**
 * What the stack holds, one group per metric (estimates on different metrics never add up), each against its own
 * trigger; the summary is the group closest to its trigger.
 */
export function stackSummary(cfg: LoomConfig): StackGroup & { groups: StackGroup[] } {
  const by = new Map<string, StackEntry[]>();
  for (const e of parked(cfg.stateDir)) by.set(e.metric, [...(by.get(e.metric) ?? []), e]);
  const groups = [...by].map(([metric, entries]) => {
    const focus = groupFocus(cfg, metric, entries);
    return { metric, ...(focus ? { focus } : {}), entries, sumPct: entries.reduce((a, e) => a + Math.max(0, e.estimatePct), 0), needPct: cfg.stack.triggerMdes * mdeFor(cfg, metric) };
  });
  groups.sort((a, b) => b.sumPct / b.needPct - a.sumPct / a.needPct);
  const top = groups[0] ?? { metric: cfg.measure.primary[0] ?? "dec_tps", entries: [], sumPct: 0, needPct: cfg.stack.triggerMdes * mdeFor(cfg, cfg.measure.primary[0] ?? "dec_tps") };
  return { ...top, groups };
}

export const formatStack = (cfg: LoomConfig) => {
  const s = stackSummary(cfg);
  if (!s.groups.length) return "stack: empty";
  const n = s.groups.reduce((a, g) => a + g.entries.length, 0);
  return `stack: ${n} parked exact change(s); ${s.groups.map((g) => `${g.metric}${g.focus ? ` (focus ${g.focus})` : ""}: +${g.sumPct.toFixed(2)}% of the +${g.needPct.toFixed(2)}% that queues a stack trial (${g.entries.map((e) => `${e.id} ${e.lever} +${e.estimatePct.toFixed(2)}%`).join("; ")})`).join(" | ")}`;
};

/** A member's own knob change: recorded at park, else its env against its base champion's (the knobs it differs in). */
export function memberDiff(ledger: Ledger | undefined, e: StackEntry): EnvDiff {
  if (e.envDiff) return e.envDiff;
  const base = ledger ? championEnv(ledger, { label: e.base.label }) : {};
  return { vs: e.base.label, set: Object.fromEntries(Object.entries(e.env).filter(([k, v]) => base[k] !== v)), removed: [] };
}

/**
 * The stack's env: the current champion's knobs plus each member's own change. A member whose change matches the
 * champion's value is no clash; two members that set one knob to different values (or one removes what another sets)
 * clash, and the later one waits.
 */
export function stackEnv(champEnv: Record<string, string>, members: Array<{ id: string; diff: EnvDiff }>): { env: Record<string, string>; usable: string[]; clashing: string[] } {
  const env = { ...champEnv };
  const setBy = new Map<string, string | null>();
  const usable: string[] = [];
  const clashing: string[] = [];
  for (const m of members) {
    const mine = new Map<string, string | null>([
      ...Object.entries(m.diff.set).filter(([k, v]) => champEnv[k] !== v),
      ...m.diff.removed.filter((k) => k in champEnv).map((k) => [k, null] as [string, null]),
    ]);
    if ([...mine].some(([k, v]) => setBy.has(k) && setBy.get(k) !== v)) {
      clashing.push(m.id);
      continue;
    }
    for (const [k, v] of mine) {
      setBy.set(k, v);
      if (v === null) delete env[k];
      else env[k] = v;
    }
    usable.push(m.id);
  }
  return { env, usable, clashing };
}

/**
 * If the parked estimates reach the trigger, apply every parked change onto the champion and queue that as one trial.
 * A change that does not apply, or whose env knob clashes with an earlier one's, waits for the next stack. A set that
 * already lost against this champion is not queued again.
 */
export async function maybeQueueStack(d: { cfg: LoomConfig; git: Git; ledger?: Ledger; startRunner?: () => void }): Promise<{ trial: string; ids: string[]; skipped: string[] } | undefined> {
  const { cfg, git } = d;
  // One metric's group at a time, the one furthest past its own trigger.
  const s = stackSummary(cfg).groups.find((g) => g.entries.length >= 2 && g.sumPct >= g.needPct);
  if (!s) return undefined;
  const st = readState(cfg.stateDir);
  const champ = st.champion;
  if (!champ?.commit) return undefined;
  if (inFlight(cfg.stateDir).some((i) => i.input.stack?.length)) return undefined; // one stack at a time
  const all = rows(cfg.stateDir);
  const voided = new Set(all.flatMap((r) => (r.op === "void" ? [r.trial] : [])));
  const lost = new Set(all.flatMap((r) => (r.op === "done" && !r.kept && r.champion === champ.label && !voided.has(r.trial) ? [setKey(r.ids)] : [])));
  // Env: the current champion's knobs plus each member's own change (not the knobs it carried when it was parked).
  const built = stackEnv(championEnv(d.ledger ?? ({ query: () => [] } as unknown as Ledger), champ), s.entries.map((e) => ({ id: e.id, diff: memberDiff(d.ledger, e) })));
  const env = built.env;
  const usable = s.entries.filter((e) => built.usable.includes(e.id));
  const applied = await git.applyChanges(champ.commit, usable.map((e) => ({ from: e.base.commit, to: e.commit })), "refs/loom-distro/stack/candidate", `stack of ${usable.length} exact changes on ${champ.label}`);
  const members = usable.filter((_, i) => !applied.skipped.includes(i));
  const skipped = s.entries.filter((e) => !members.includes(e)).map((e) => e.id);
  if (members.length < 2 || lost.has(setKey(members.map((e) => e.id)))) return undefined;
  const trial = `t${updateState(cfg.stateDir, (x) => {
    x.trialSeq = (x.trialSeq ?? 0) + 1;
  }).trialSeq!}`;
  await git.setRef(`refs/loom-distro/trials/${trial}`, applied.commit);
  const input: TryInput = {
    lever: `stack: ${members.map((e) => e.lever).join(" + ")}`.slice(0, 200),
    ...(s.focus ? { focus: s.focus } : {}),
    hypothesis: `${members.length} parked exact changes together (${members.map((e) => `${e.id} +${e.estimatePct.toFixed(2)}%`).join(", ")}); decided only by this trial's own measurement`,
    exact: true,
    stack: members.map((e) => e.id),
    ...(members.some((e) => e.ideas.length) ? { idea: [...new Set(members.flatMap((e) => e.ideas))] } : {}),
  };
  const hash = crypto.createHash("sha256").update(`${applied.commit}:${JSON.stringify(Object.entries(env).sort())}`).digest("hex");
  const frozen: Frozen = { trial, hash, commit: applied.commit, env, submittedAt: new Date().toISOString(), base: { label: champ.label, commit: champ.commit }, flying: inFlight(cfg.stateDir).map((i) => ({ trial: i.frozen.trial, commit: i.frozen.commit, base: i.frozen.base?.commit })) };
  enqueue(cfg.stateDir, { frozen, input });
  d.startRunner?.();
  return { trial, ids: members.map((e) => e.id), skipped };
}

/**
 * At submission: an exact change forecast below the MDE while a large lever is open is parked here instead of refused
 * (its source frozen under refs/loom-distro/stack/), and the stack is queued if it is now worth a trial.
 */
export async function parkUnderMde(d: { cfg: LoomConfig; ledger: Ledger; git: Git; startRunner?: () => void }, input: TryInput): Promise<string | undefined> {
  if (!input.exact) return undefined;
  const gate = mdeGate(d.cfg, d.ledger, input);
  const champ = readState(d.cfg.stateDir).champion;
  if (!gate || !champ?.commit) return undefined;
  const commit = await d.git.snapshot(`refs/loom-distro/stack/p${rows(d.cfg.stateDir).length + 1}`, `parked: ${input.lever}`);
  const e = park(d.cfg.stateDir, { lever: input.lever, commit, base: { label: champ.label, commit: champ.commit }, env: input.env ?? {}, ...(input.envDiff ? { envDiff: input.envDiff } : {}), ...(input.focus ? { focus: input.focus } : {}), ideas: ideaList(input), estimatePct: gate.pct, metric: gate.metric, from: "forecast" });
  const q = await maybeQueueStack(d);
  return `Parked on the stack as ${e.id} instead of measured alone: ${gate.why.replace(/; an exact change .*$/, "")}. ${q ? `The stack is now worth a trial: ${q.trial} measures ${q.ids.join(", ")} together.` : formatStack(d.cfg)}. Your working tree is unchanged; keep working.`;
}

const ideaList = (input: TryInput) => (input.idea === undefined ? [] : Array.isArray(input.idea) ? input.idea : [input.idea]);

/** A stack trial's verdict: kept, its members leave the stack; not kept, they stay parked and this set is not retried
 * against this champion. */
export function recordStackResult(stateDir: string, ids: string[], trial: string, kept: boolean, champion: string): void {
  append(stateDir, { op: "done", ids, trial, kept, champion, ts: new Date().toISOString() });
}

/**
 * How a newly measured change relates to the parked ones (code and knobs both): it contains two or more of them (a
 * stack submitted by hand, like t89 and t91: parking it would count its members twice), it is contained in one, or it
 * contains exactly one (a newer version of it, as t83 was of t59: it supersedes that entry).
 */
export async function stackRelation(git: Pick<Git, "contains">, ledger: Ledger, stateDir: string, n: Omit<StackEntry, "id" | "ts">): Promise<{ kind: "new" | "combination" | "contained" | "supersedes"; ids: string[] }> {
  const holds = (big: EnvDiff, small: EnvDiff) => Object.entries(small.set).every(([k, v]) => big.set[k] === v) && small.removed.every((k) => big.removed.includes(k));
  const nd = memberDiff(ledger, n as StackEntry);
  const inN: string[] = [];
  const nIn: string[] = [];
  for (const p of parked(stateDir)) {
    const pd = memberDiff(ledger, p);
    if (holds(nd, pd) && (await git.contains(n.commit, p.base.commit, p.commit))) inN.push(p.id);
    else if (holds(pd, nd) && (await git.contains(p.commit, n.base.commit, n.commit))) nIn.push(p.id);
  }
  if (nIn.length) return { kind: "contained", ids: nIn };
  if (inN.length >= 2) return { kind: "combination", ids: inN };
  if (inN.length === 1) return { kind: "supersedes", ids: inN };
  return { kind: "new", ids: [] };
}

/** Take entries off the stack: they are no longer parked (the change is tried another way). */
export function unpark(stateDir: string, ids: string[], reason: string): void {
  append(stateDir, { op: "unpark", ids, reason, ts: new Date().toISOString() });
}

/** A stack trial found unfair after the fact: its set may be tried again against the same champion. */
export function voidStackResult(stateDir: string, trial: string, reason: string): void {
  append(stateDir, { op: "void", trial, reason, ts: new Date().toISOString() });
}
