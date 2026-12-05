/**
 * Trial env = the champion's env plus the trial's own knob change (AUDIT_benching_20261125 P1). A loom_try env used to
 * replace the champion's: a trial that named one knob was built with the champion's other knobs undone, and was judged
 * against a champion that had them (t64, t65, t66 and t79 measured that, not their idea). A knob is removed only on
 * purpose, with an explicit null.
 */
import type { Ledger } from "./ledger.ts";

/** The trial's own knob change against the champion it was merged onto. */
export interface EnvDiff {
  /** The champion it is relative to. */
  vs?: string;
  /** Knobs the trial sets to a value the champion does not have. */
  set: Record<string, string>;
  /** Champion knobs the trial removes (an explicit null). */
  removed: string[];
}

/** The env the champion's package was built with: on its record, else on its ledger row. */
export function championEnv(ledger: Ledger, champ?: { label: string; env?: Record<string, string> }): Record<string, string> {
  if (!champ) return {};
  if (champ.env) return { ...champ.env };
  const row = ledger
    .query({ kind: "variant" })
    .reverse()
    .find((e) => e.label === champ.label && e.env);
  return { ...(row?.env ?? {}) };
}

/** Merge a trial's env onto the champion's: a value sets or overrides a knob, null removes one. */
export function mergeEnv(base: Record<string, string>, input: Record<string, string | null> | undefined, vs?: string): { env: Record<string, string>; diff: EnvDiff } {
  const env = { ...base };
  const diff: EnvDiff = { ...(vs ? { vs } : {}), set: {}, removed: [] };
  for (const [k, v] of Object.entries(input ?? {})) {
    if (v === null || v === undefined) {
      if (k in env) {
        delete env[k];
        diff.removed.push(k);
      }
      continue;
    }
    if (env[k] !== v) diff.set[k] = String(v);
    env[k] = String(v);
  }
  return { env, diff };
}

/** The same knob change applied to another champion's env (a trial rebased onto a newer champion). */
export function applyEnvDiff(base: Record<string, string>, diff: EnvDiff, vs?: string): { env: Record<string, string>; diff: EnvDiff } {
  return mergeEnv(base, { ...diff.set, ...Object.fromEntries(diff.removed.map((k) => [k, null])) }, vs);
}

export function envDiffEmpty(diff?: EnvDiff): boolean {
  return !diff || (!Object.keys(diff.set).length && !diff.removed.length);
}

/** One line: "env vs t68: K=v (was u), +K2=v2, -K3", or "env = t68's". */
export function formatEnvDiff(diff: EnvDiff, base: Record<string, string> = {}): string {
  const vs = diff.vs ?? "the champion";
  if (envDiffEmpty(diff)) return `env = ${vs}'s`;
  const parts = [
    ...Object.entries(diff.set).map(([k, v]) => (k in base ? `${k}=${v} (was ${base[k]})` : `+${k}=${v}`)),
    ...diff.removed.map((k) => `-${k}`),
  ];
  return `env vs ${vs}: ${parts.join(", ")}`;
}
