/**
 * A box trial cut short by its ssh connection (trial.boxRetry): the box dropped the connection (a network blip), so
 * nothing was learned about the change. The trial is unmeasured, not failed, and its same frozen source is queued again
 * at the FRONT as a new trial (QueueItem.front), marked as a re-run (no near-duplicate check), at most `max` times per
 * change (input.boxRetries counts them). The box's runner takes nothing more until the box answers ssh again
 * (scripts/trial-run.mjs). qwen35 t110 failed perf on rig2 with "Connection closed by 192.0.2.30 port 22" on
 * 2026-11-26 and waited for the agent to resubmit it.
 */
import type { LoomConfig } from "./config.ts";
import type { Git } from "./git.ts";
import { enqueue } from "./queue.ts";
import { updateState } from "./state.ts";
import type { Frozen, TryInput } from "./trial.ts";

/** The ssh client's own words for a dropped or refused connection (never a model server's "Connection reset by peer"). */
const SSH_DROP =
  /Connection (closed|reset) by \S+ port \d+|ssh: connect to host \S+ port \d+|kex_exchange_identification|ssh_exchange_identification|client_loop: send disconnect|Connection timed out during banner exchange|Received disconnect from \S+ port \d+|rsync: connection unexpectedly closed/;

export function sshDropped(text: string | undefined): boolean {
  return SSH_DROP.test(text ?? "");
}

export async function requeueAfterBoxDrop(o: { cfg: LoomConfig; git: Git; trial: string; input: TryInput; frozen: Frozen; box: string; now?: () => number }): Promise<string> {
  const conf = o.cfg.trial.boxRetry;
  if (!conf?.enabled) return "";
  const max = conf.max ?? 2;
  const runs = (o.input.boxRetries ?? 0) + 1;
  if (runs > max) return `not re-queued: the box dropped it ${runs - 1} times already (trial.boxRetry.max ${max}); submit it again as is once ${o.box} is healthy`;
  const id = `t${updateState(o.cfg.stateDir, (s) => {
    s.trialSeq = (s.trialSeq ?? 0) + 1;
  }).trialSeq}`;
  await o.git.setRef(`refs/loom-distro/trials/${id}`, o.frozen.commit);
  const frozen: Frozen = { ...o.frozen, trial: id, submittedAt: new Date((o.now ?? Date.now)()).toISOString() };
  const input: TryInput = { ...o.input, rerun: `box retry ${o.trial}: ${o.box} dropped the ssh connection`, boxRetries: runs };
  enqueue(o.cfg.stateDir, { frozen, input, front: `box retry ${o.trial}` });
  return `re-queued at the front as ${id} (retry ${runs} of at most ${max}); the ${o.box} runner takes nothing until the box answers ssh again`;
}
