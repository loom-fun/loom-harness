/**
 * The user's decision on a correctness fix that asked for a perf exemption (loom_try fix + perfExemptReason) and was
 * slower than its champion: such a trial waits in state.pendingApproval and is never kept automatically.
 * `loom-pi approve tNN` keeps it, tagged perf-exempt with its reason and deltas; `loom-pi decline tNN` rejects it.
 */

import { unregisterChoices } from "./cleanchoices.ts";
import type { LoomConfig } from "./config.ts";
import { emitEvent } from "./events.ts";
import type { Git } from "./git.ts";
import type { Ledger } from "./ledger.ts";
import { readDecisions } from "./orchestrator.ts";
import { readState, updateState } from "./state.ts";

export async function decidePending(d: { cfg: LoomConfig; git: Git; ledger: Ledger; now?: () => Date }, trial: string, decision: "approve" | "decline", by = "user", note?: string): Promise<string> {
  const { cfg, git, ledger } = d;
  const now = (d.now ?? (() => new Date()))();
  const st = readState(cfg.stateDir);
  const p = st.pendingApproval?.[trial];
  if (!p) {
    const waiting = Object.keys(st.pendingApproval ?? {});
    throw new Error(`${trial} is not awaiting approval${waiting.length ? ` (awaiting: ${waiting.join(", ")})` : ""}`);
  }
  // The orchestrator decides nothing itself: it carries out a user decision recorded since the trial started waiting.
  if (by.startsWith("orchestrator")) {
    const word = decision === "approve" ? /\bapprov/i : /\bdeclin/i;
    const named = new RegExp(`\\b${trial}\\b`);
    if (!readDecisions(cfg.stateDir).some((x) => x.ts >= p.at && named.test(x.text) && word.test(x.text))) {
      throw new Error(`no recorded user decision to ${decision} ${trial} (loom-pi decide "${decision} ${trial}"): the orchestrator only carries out the user's decisions`);
    }
  }
  const measured = ledger.query({ kind: "variant", label: trial }).at(-1);
  const { id: _id, ts: _ts, stages: _stages, ...fields } = measured ?? ({ kind: "variant", label: trial } as const);
  if (decision === "approve") {
    if (st.champion?.label !== p.base) {
      throw new Error(`${trial} was measured against ${p.base}, but the champion is now ${st.champion?.label ?? "none"}: decline it and submit the fix again on top of ${st.champion?.label}`);
    }
    const user = p.kind === "needs-user" || p.kind === "numeric-gate";
    const commit = await git.adopt(p.commit, p.frozenHead, `champion ${trial}: ${p.lever} (${user ? "needed the user" : "perf-exempt fix"}, approved by ${by})`);
    updateState(cfg.stateDir, (s) => {
      s.champion = { label: trial, hash: p.hash, commit, pkg: p.pkg, pkgHash: p.pkgHash, metrics: p.metrics, ts: now.toISOString(), ...(p.measuredOn ? { measuredOn: p.measuredOn } : {}), ...(user ? {} : { perfExempt: { reason: p.reason, deltas: p.deltas, approvedAt: now.toISOString() } }) };
      delete s.pendingApproval?.[trial];
    });
    // A needs-user win is a plain keep once approved ("better": release notes count its gain).
    const verdict = user ? "better" : `fix (perf-exempt, approved by ${by}): ${p.deltas}; reason: ${p.reason}`;
    const row = ledger.append({ ...fields, kind: "variant", label: trial, verdict, ...(user ? { approvedBy: by, needsUser: p.reason, ...(note ? { numericGate: note } : {}) } : { perfExempt: { reason: p.reason, deltas: p.deltas, decision: "approved", by } }) } as any);
    ledger.append({ kind: "lever", source: "harness", lever: p.lever, outcome: "kept", reason: verdict, evidence: `${trial} ${row.id}` });
    if (user) {
      emitEvent(cfg, "kept", `${trial} ${p.lever}: ${p.deltas} (approved by ${by}: ${p.reason})`, { trial, lever: p.lever });
      return `${trial} kept as the champion (approved by ${by}): ${p.deltas}`;
    }
    emitEvent(cfg, "fix", `${trial} ${p.lever}: kept as a perf-exempt fix (approved by ${by}): ${p.deltas}; reason: ${p.reason}`, { trial, lever: p.lever, perfExempt: true });
    return `${trial} kept as the champion: a perf-exempt fix (${p.deltas}); reason: ${p.reason}`;
  }
  updateState(cfg.stateDir, (s) => {
    delete s.pendingApproval?.[trial];
  });
  const verdict = p.kind === "numeric-gate"
    ? `rejected: the strict numeric gate failed (${p.reason}): ${p.deltas}${note ? `\n${note}` : ""}`
    : p.kind === "needs-user" ? `rejected: declined by ${by} (${p.reason}): ${p.deltas}` : `rejected: perf-exempt fix declined by ${by}: ${p.deltas}`;
  const row = ledger.append({ ...fields, kind: "variant", label: trial, verdict, perfExempt: { reason: p.reason, deltas: p.deltas, decision: "declined", by } });
  ledger.append({ kind: "lever", source: "harness", lever: p.lever, outcome: "rejected", reason: verdict, evidence: `${trial} ${row.id}` });
  emitEvent(cfg, "result", p.kind === "numeric-gate" ? `${trial} ${p.lever}: rejected by the strict numeric gate; the champion stays ${st.champion?.label}${note ? `\n${note}` : ""}` : `${trial} ${p.lever}: perf-exempt fix declined by ${by}; the champion stays ${st.champion?.label}`, { trial, status: "rejected" });
  // A declined trial's knowledge-base registration (if any) goes too, so later builds do not take its choices.
  const kb = unregisterChoices(cfg, trial);
  const kbText = kb.changed.length || kb.manual.length ? `; knowledge base: ${[...kb.changed, ...kb.manual].join("; ")}` : "";
  return `${trial} declined: the champion stays ${st.champion?.label}${kbText}`;
}

/**
 * A trial held for the strict numeric gate (quality.needsUser until "numericGate"), decided by the gate's result: pass
 * keeps it (decidePending approve, by "strict numeric gate"); fail rejects it with the report; a check that cannot run
 * keeps it held (an instrument that cannot run is a hold, never a pass). The champion having moved while the gate ran
 * rejects it too: it must be re-applied on the new champion.
 */
export async function decideHeldByGate(d: { cfg: LoomConfig; git: Git; ledger: Ledger; now?: () => Date }, trial: string, gate: { status: string; report: string }): Promise<{ decided: boolean; text: string }> {
  const p = readState(d.cfg.stateDir).pendingApproval?.[trial];
  if (p?.kind !== "numeric-gate") throw new Error(`${trial} is not held for the strict numeric gate`);
  d.ledger.append({ kind: "task", label: "strict-gate", source: "harness", verdict: gate.status, evidence: trial, text: gate.report.slice(0, 4000) });
  if (gate.status === "cannot") {
    emitEvent(d.cfg, "question", `${trial} ${p.lever}: the strict numeric gate could not run, so it stays held: ${gate.report.split("\n")[0].slice(0, 300)}. Fix the instrument and rerun it (node scripts/numeric-gate.mjs ${d.cfg.workspace} --trial ${trial})`, { trial });
    return { decided: false, text: `${trial} stays held: the strict numeric gate could not run` };
  }
  const champ = readState(d.cfg.stateDir).champion?.label;
  if (gate.status === "pass" && champ !== p.base) {
    const text = await decidePending(d, trial, "decline", "strict numeric gate", `the gate passed, but the champion moved from ${p.base} to ${champ} while it ran: re-apply it on top of ${champ} and submit again\n${gate.report}`);
    return { decided: true, text };
  }
  const text = await decidePending(d, trial, gate.status === "pass" ? "approve" : "decline", "strict numeric gate", gate.report);
  return { decided: true, text };
}
