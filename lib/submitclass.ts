/**
 * What a failed loom_submit step means (docs/submit.md "Failure classes"), as one pure table. Whose move it is decides
 * everything after: infra is retried by the harness and never wakes the lane; compile, runtime and test go to the lane
 * with the relevant log lines; halt is never retried and goes to a person.
 *
 * The champion is the control: a bench or gate that fails on the candidate is run once on the champion (the runner
 * does that when this says "control"); failing there too means the machine or the script is broken, not the change.
 * A preflight refusal (a missing or broken script) is the change's only when the script is one the change touched.
 */

import { sshDropped } from "./boxretry.ts";
import type { StepName } from "./recipe.ts";

export type FailureClass = "infra" | "compile" | "runtime" | "test" | "halt";

export interface StepFailure {
  step: StepName;
  /** Whose step it was: the candidate's, or the champion's (its stage, build, or a control run). */
  arm: "candidate" | "champion";
  /** The step's exit code; -1: the harness could not run it at all (a lock it never got, a transport error). */
  rc: number;
  tail: string;
  /** A gate that ran and said fail (LOOM_GATE pass false), as opposed to one that crashed. */
  gateFailed?: boolean;
  /** The same step on the champion: did it succeed? Undefined while not run. */
  controlOk?: boolean;
  /** Paths the candidate changed (workspace-relative). */
  changed?: string[];
}

export interface Classified {
  /** "control": run the step on the champion first, then classify again with controlOk. */
  cls: FailureClass | "control";
  why: string;
}

/** The paths a box-run preflight refusal names (lib/boxrun.ts preflight messages). */
export function preflightPaths(tail: string): string[] {
  const out = new Set<string>();
  for (const m of tail.matchAll(/^preflight: (?:missing(?: or not executable| \(sourced\))?:? |cd target missing: )(\S+)/gm)) out.add(m[1]);
  for (const m of tail.matchAll(/^preflight: (\S+?) (?:does not parse|rejects its arguments|runs (\S+), which is missing)/gm)) out.add(m[2] ?? m[1]);
  for (const m of tail.matchAll(/^preflight: (\S+) \(run by \S+\) does not parse/gm)) out.add(m[1]);
  return [...out];
}

/** Does a path a box names (absolute, mapped) stand for one of the changed workspace paths? */
const touches = (p: string, changed: string[]) => changed.some((c) => p === c || p.endsWith(`/${c}`));

const BUSY = /BOX_BUSY|box is busy|not acquired after \d+ s|mutex busy/i;

export function classify(f: StepFailure): Classified {
  const what = `${f.step}${f.arm === "champion" ? " (champion)" : ""}`;
  if (f.rc === 99) return { cls: "halt", why: `${what} halted the box` };
  if (f.rc === 98) return { cls: "halt", why: "the box is halted (a person clears it)" };
  if (f.rc === 95) return { cls: "halt", why: `${what} is on the box's DENY list (a person decides)` };
  if (f.rc === -1) return { cls: "infra", why: `the harness could not run ${what}` };
  if (f.rc === 255 || sshDropped(f.tail)) return { cls: "infra", why: `lost the connection during ${what}` };
  if (f.rc === 7 || f.rc === 96 || f.rc === 97 || BUSY.test(f.tail)) return { cls: "infra", why: `the box could not take ${what} now (busy, foreign GPU work, memory, disk or heat)` };
  if (f.arm === "champion") return { cls: "infra", why: `the champion's own ${f.step} failed (exit ${f.rc})` };
  if (f.rc === 3 || f.rc === 4 || f.rc === 6) {
    const named = preflightPaths(f.tail);
    const mine = named.filter((p) => touches(p, f.changed ?? []));
    return mine.length ? { cls: "compile", why: `the preflight refused ${mine.join(", ")}, which this change touched` } : { cls: "infra", why: `the preflight refused ${named.join(", ") || "a script"} outside this change` };
  }
  if (f.rc === 5) return { cls: "compile", why: `${what}: its dry run failed` };
  const timedOut = f.rc === 124 || f.rc === 137;
  if (f.step === "stage" || f.step === "check" || f.step === "build") return { cls: "compile", why: `${what} ${timedOut ? "timed out" : `failed (exit ${f.rc})`}` };
  if (f.step === "profile") return { cls: "infra", why: `profile failed (exit ${f.rc}); it only informs` };
  // A release step has no champion to compare with: its failure is the release's to fix.
  if (f.step === "release") return { cls: "runtime", why: `release ${timedOut ? "timed out" : `failed (exit ${f.rc})`}` };
  // screen, bench, gate: the champion decides whose fault it is.
  if (f.controlOk === undefined) return { cls: "control", why: `${what} failed; checking the champion` };
  if (!f.controlOk) return { cls: "infra", why: `${what} fails on the champion too` };
  if (f.gateFailed) return { cls: "test", why: `gate ${f.step === "gate" ? "" : `${f.step} `}failed on the candidate and passes on the champion` };
  return { cls: "runtime", why: `${what} ${timedOut ? "timed out" : `crashed (exit ${f.rc})`} on the candidate; the champion runs` };
}

/** The log lines worth the lane's attention: the first error-looking line with a little context, and the tail. */
export function relevantLines(log: string, o: { tailLines?: number; maxChars?: number } = {}): string {
  const lines = log.split("\n");
  const tailN = o.tailLines ?? 15;
  const maxChars = o.maxChars ?? 2500;
  const first = lines.findIndex((l) => /\b(error|Error|ERROR|Traceback|FAILED|fatal|panic|Assertion|exception|Segmentation fault|No such file)\b/.test(l));
  const tail = lines.slice(-tailN);
  const head = first >= 0 && first < lines.length - tailN ? [...lines.slice(Math.max(0, first - 2), first + 4), "..."] : [];
  const text = [...head, ...tail].join("\n").trim();
  return text.length > maxChars ? `...${text.slice(-maxChars)}` : text;
}
