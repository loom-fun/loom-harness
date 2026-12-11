/**
 * Mail and loom_submit (docs/submit.md "Mail and locks while a submission runs", `submit.foldMail`): while a recipe
 * item (loom_submit, loom_shootout) is in flight, or its verdict waits for delivery, non-urgent mail is held up to
 * `submit.mailHoldMaxMin` instead of `supervise.wakeMaxHoldMin` (extensions/mail.ts), and the verdict message carries it
 * as a compact summary (extensions/loom-bench.ts): one wake for both, not one per mail. Urgent mail is never held.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import { foldMailSummary, mailReady, mailRoot, myRole, takeMailForVerdict } from "./mail.ts";
import { inFlight, pendingResults } from "./queue.ts";

/** A recipe item is in flight, or a recipe verdict (it has verdict.json) waits for delivery. */
export function recipeBusy(cfg: Pick<LoomConfig, "stateDir">): boolean {
  if (inFlight(cfg.stateDir).some((i) => !!i.input.recipe)) return true;
  return pendingResults(cfg.stateDir).some((t) => fs.existsSync(path.join(cfg.stateDir, "submit", t, "verdict.json")));
}

/** How long non-urgent mail may wait while the agent is idle and waiting (minutes). */
export function mailHoldMin(cfg: Pick<LoomConfig, "stateDir" | "submit" | "supervise">): number {
  const base = cfg.supervise.wakeMaxHoldMin;
  return cfg.submit.foldMail && recipeBusy(cfg) ? Math.max(base, cfg.submit.mailHoldMaxMin) : base;
}

/**
 * The mail summary to append to a delivered result: only for a recipe verdict, only with foldMail, only in the role's
 * own session (not a helper, and once its mail project is known). The mail is marked delivered and read.
 */
export function foldedMail(cfg: Pick<LoomConfig, "stateDir" | "submit">, trial: string, env: NodeJS.ProcessEnv = process.env, now = new Date()): string {
  if (!cfg.submit.foldMail) return "";
  if (env.PI_SUBAGENT_DEPTH || env.PI_SUBAGENT_NAME || !mailReady(env)) return "";
  if (!fs.existsSync(path.join(cfg.stateDir, "submit", trial, "verdict.json"))) return "";
  const role = myRole(mailRoot(env), env);
  if (!role) return "";
  return foldMailSummary(takeMailForVerdict(role, mailRoot(env), now));
}
