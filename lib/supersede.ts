/**
 * A superseded win re-queued at the front (trial.supersededRequeue): a trial measured better than its champion is
 * refused as "superseded" when another runner kept a new champion meanwhile (keeping it would drop that change). A
 * measured win must not lose to that race: GDN_FOLD (+5-6% decode) was superseded 3 times in a row (qwen35 t36, t46,
 * t57) by small bit-identical keeps landing during its measurement. Its own change is applied onto the new champion
 * (git applyChanges, as a stack is built), its env rebuilt on the new champion's knobs plus its own diff, and the
 * result queued as a new trial at the FRONT of the queue (QueueItem.front), marked as a re-run (no near-duplicate check).
 * At most `max` times per change (input.supersededRuns counts them).
 */
import * as crypto from "node:crypto";
import type { LoomConfig } from "./config.ts";
import { applyEnvDiff, championEnv } from "./envmerge.ts";
import type { Git } from "./git.ts";
import type { Ledger } from "./ledger.ts";
import { enqueue } from "./queue.ts";
import { type HarnessState, updateState } from "./state.ts";
import type { Frozen, TryInput } from "./trial.ts";

export async function requeueSuperseded(o: { cfg: LoomConfig; git: Git; ledger: Ledger; trial: string; input: TryInput; frozen: Frozen; champ: HarnessState["champion"]; now?: () => number }): Promise<string> {
  const conf = o.cfg.trial.supersededRequeue;
  if (!conf?.enabled) return "";
  const max = conf.max ?? 3;
  const runs = (o.input.supersededRuns ?? 0) + 1;
  if (runs > max) return `not re-queued: superseded ${runs - 1} times already (trial.supersededRequeue.max ${max}); resubmit it by hand`;
  const champ = o.champ;
  if (!champ?.commit || !o.frozen.base?.commit) return "";
  const fromBase = o.frozen.head ?? o.frozen.base.commit;
  const applied = await o.git.applyChanges(champ.commit, [{ from: fromBase, to: o.frozen.commit }], `refs/loom-distro/rebase/${o.trial}`, `${o.trial} rebased onto ${champ.label}`);
  if (applied.skipped.length) return `not re-queued: its change does not apply onto ${champ.label}; rebase it by hand`;
  const merged = o.frozen.envDiff ? applyEnvDiff(championEnv(o.ledger, champ), o.frozen.envDiff, champ.label) : { env: championEnv(o.ledger, champ), diff: undefined };
  const id = `t${updateState(o.cfg.stateDir, (s) => {
    s.trialSeq = (s.trialSeq ?? 0) + 1;
  }).trialSeq}`;
  await o.git.setRef(`refs/loom-distro/trials/${id}`, applied.commit);
  const hash = crypto.createHash("sha256").update(`${applied.commit}:${JSON.stringify(Object.entries(merged.env).sort())}`).digest("hex");
  const frozen: Frozen = {
    trial: id,
    hash,
    commit: applied.commit,
    env: merged.env,
    ...(merged.diff ? { envDiff: merged.diff } : {}),
    submittedAt: new Date((o.now ?? Date.now)()).toISOString(),
    base: { label: champ.label, commit: champ.commit },
    head: champ.commit,
    // Built from the champion plus its own change only, so it carries no other trial's change: nothing in flight to drop.
    // (Listing the in-flight trials included the superseded trial itself, and the rebase then dropped its change as "not
    // kept": qwen35 t99 measured t91 against itself.)
    flying: [],
    of: o.trial,
  };
  const input: TryInput = { ...o.input, env: merged.env, rerun: `superseded ${o.trial}: re-measured on ${champ.label}`, supersededRuns: runs };
  enqueue(o.cfg.stateDir, { frozen, input, front: `superseded ${o.trial}` });
  return `re-queued at the front as ${id}: its change rebased onto ${champ.label} (superseded ${runs} of at most ${max})`;
}
