# Pause and resume

Status: design (2026-11-23), not built.

## What exists today, and why it is not enough

Everything durable already lives on disk: the champion, baseline and calibration (`state.json`), the ledger, the work
queue, standing rules, leads, frozen trial commits and the pi session file. So stopping pi and starting it again
"works", but nothing makes the stop clean or the restart safe:

- auto-continue restarts the agent within seconds, and the trial runner keeps draining the queue;
- a trial interrupted mid-measurement leaves a half result; one queued behind it starts on its own;
- the budget clock keeps running while nothing happens;
- the agent's in-head plan is lost unless it wrote a handoff;
- after hours or days the machine may not be the one the champion was measured on: a driver, SDK or kit update, a
  model file change, a different thermal state, another session's leftovers on the GPU. The first trial after the
  break would compare against stale champion numbers and calibration;
- a resumed pi session re-sends its whole context uncached (it was 300k+ tokens for Neon).

## Design

### `loom-pi pause [--now] [--reason TEXT]`

1. Writes `pause.json` (time, reason, mode). From that moment:
   - the supervisor sends no auto-continue, starts no scouts or overseer, delivers no inbox messages (they wait);
   - `loom_try` refuses new submissions ("the user paused the run"); the trial runner takes no new trial from the
     queue (queued trials stay queued, frozen);
   - the budget clock stops (`budget.pausedMs` accumulates; `budgetLeftMin` subtracts it).
2. In-flight work:
   - default: a running trial finishes and its result is recorded and delivered;
   - `--now`: the running trial is stopped (its servers by run marker), its partial result discarded and the trial
     put back at the head of the queue to run again on resume, never half-counted.
3. The agent checkpoints, as before a compaction: at the next turn boundary it is asked to record unsaved findings,
   lever conclusions and one handoff (what it was doing, the next three steps, anything half-edited), then end its
   turn. The working tree is left as is; a dirty tree is noted in the pause record (`git stash` is not used: the agent
   may resume mid-edit).
4. The harness compacts (cheap: the cache is warm, and the summary is built from the ledger), so a resume re-sends a
   small context.
5. Event `paused`; then pi may stay open (costs nothing while idle) or be closed. `loom-pi status` shows "paused since
   ... (reason)".

### `loom-pi resume [--skip-checks]`

1. **What changed while paused** (read-only checks, seconds):
   - SDK and driver versions, the kit's git state against the champion commit, protected files, model files (size and
     mtime; sha256 only if those changed), the config;
   - the GPU: no foreign servers, temperature, free memory;
   - the pause length.
   A protected-file or kit change outside the agent's commits stops the resume and asks the user (the champion may no
   longer be what was measured).
2. **Re-anchor the measurements** when the pause was long (`resume.reanchorAfterH`, default 6 h) or anything above
   changed: an A/A run of the champion (`resume.reanchorPairs`, 3 pairs) checks today's numbers against the stored
   champion metrics and the calibration. Inside the noise floor: carry on. Outside: refresh the champion's metrics
   and the calibration before any trial, and record the drift in the ledger (`kind: task, label: reanchor`), so no
   trial is compared with numbers from another day's machine.
3. **Restart the agent:** if pi is running, clear the pause and deliver one resume message: the pause length, what
   changed, the re-anchor result, the handoff, the queue item in progress, messages that arrived meanwhile. If pi was
   closed, `loom-pi resume` starts it again with the same model and flags (recorded at launch in
   `state.launch`) and `--continue` on the workspace's session, so it picks up the compacted summary.
4. The trial runner starts again on the queue; the budget clock runs again; event `resumed`.

### Unplanned pauses (a crash, a reboot, an expired lease)

On session start, if no pause was recorded but the last event is hours old or a trial was left `running`, treat it
as an unplanned pause: the stale trial goes back to the queue (today it is reported as failed), and the same
what-changed checks and re-anchor run before the first trial.

## Out of scope

- Lab machine leases (the lab skill extends or releases them; a pause longer than a lease needs the user).
- Pausing companion or scout jobs already running: they finish and their results wait.
