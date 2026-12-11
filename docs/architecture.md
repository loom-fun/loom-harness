# Architecture: worker, orchestrator, research, ranking

A run has one optimizing agent and several helpers around it. The part that most decides how fast a run improves is
which idea gets tried next, so the helpers feed one ranked queue, and that queue is ordered by the size of the lever.

```
            champion metrics + profile
                      |
                      v
              opportunity map ---------------------------+
          (upper bound per lever class)                  |
                      |                                  |
        +-------------+--------------+                   |
        v                            |                   |
   research planner (Opus)           |                   |
   reads the run, writes the brief   |                   |
        |                            |                   |
        v                            v                   v
   research scouts             the worker's own     ranker (Opus, read-only)
   (DeepSeek, every 6 h,       ideas (loom_note    forecasts gain bins, P, trials
   execute the brief)          kind idea)          per candidate; capped by the bound
        |                            |                   |
        +------------> candidates <--+-------------------+
                           |
                           v
          ranked queue: E[gain] x P / trials + exploration bonus
                           |
                           v
     worker (Neon) --> loom_try --> async trials (ABBA, guards, fix mode)
                           |                       on this machine and on boxes
                           v
       ledger, lead outcomes --> calibration --> next ranking and next brief
                           ^
     orchestrator (supervisor + overseer) watches all of it:
     inbox, queue, stalls, pauses, compaction, announcements
```

## The parts

**Worker.** The pi agent that writes kernels and runs trials (`loom_try`, `loom_profile`, `loom_lead`, `loom_note`).
It stays the author of its changes; the rest of the system only decides what it sees first. Its own ideas come first
on a hot spot until it is stuck (docs/creativity.md).

**Implementer** (`loom_implement`, extensions/companion.ts; `implement.enabled`, on by default). Once the worker has
decided a change, it hands it over with a brief (goal and mechanism, files and functions, the change, constraints,
build and check commands, what done looks like). The built-in `implementer` companion runs it in the background: pi in
print mode with edit, write and bash, the harness guard and spill loaded with `-e`, effort high, timeout 60 min, no
state packet and no cached answers; its model is `companions.implementer.model` (default piModel; the implementer model
behind Neon). It makes the edits, builds and runs the checks in a fresh context, never commits, runs GPU work through
the GPU lock when `gpuLocks.enabled`, and ends with a report (STATUS, CHANGED, VERIFIED, LOGS, NOTES) that reaches the
worker as a companion message. One at a time; while it runs, the worker's edits and `loom_try` are refused, so the two
never touch the tree at once. The worker keeps reading, searching, profiling, analysis and every decision, and reviews
the diff before `loom_try`. Its session is kept (`.loom-distro/companion/sessions/<id>/`, `keepSession`), and its
report ends with what it cost (requests, tokens, $ at pi's prices) and `<id>.usage.json` beside it. Why: edit, build, bench and poll turns were two thirds of Neon's spend in the week of
2026-11-29, each carrying a ~335k context they do not need; the week replayed with them on the implementer model cost 20-26% less
(docs/cost-analysis-2026-12.md). Its effect on kept wins is unmeasured: compare workspaces with `implement.enabled`
on and off on kept wins and trials to target, not on tokens alone.

**Tracks** (lib/tracks.ts, `tracks` in loom-distro.json: name -> lane directory). One main agent drives several lane
workspaces instead of one agent per lane. Each lane keeps its clone, branch, ledger and job store; the main's
`job_start`, `job_status`, `job_stop`, `loom_note` and `loom_implement` take `track` to act there. Job and implementer
ends from every lane wake the main, prefixed `[track NAME]`; `job_status` with no name lists every lane's running
jobs; the supervisor counts them as waits. One implementer runs per lane at once, so the main hands out work on
several lanes and keeps working while they run (a busy main keeps its prompt cache warm), and an implementer locks only
its own lane's files. The compaction summary has a Tracks section per lane: branch, running jobs, last handoff and the
notes since. On the main's own track the implementer runs with the main's companion settings (its model). Why: the
qwen38dual lanes ran 7-8 Neon sessions at once in the week of 2026-11-29, each idling between waits
(docs/cost-analysis-2026-12.md).

**Orchestrator.** extensions/supervise.ts runs inside the worker's session: it decides at each `agent_settled`
whether to continue, wait for a trial or ask the user; it delivers inbox messages and standing rules, detects
stalls and long tools, pauses and resumes (docs/pause-resume.md), and resumes after compaction. An optional overseer
companion (Sonnet) reviews the run at intervals and may steer it; doing nothing is one of its options
(docs/supervision.md).
Keep fed (`supervise.keepFed`, on by default): a run that ends with fewer than 2 trials in flight, none queued and no
open question gets one message to prepare and submit the next candidate, so the GPU does not wait for the agent. It is
sent once per progress state; after a nudge that changed nothing, the end goes on as before (waiting, or idle).
`supervise.keepFedMachines` (on by default) also nudges while fewer trials are queued or running than machines run trials
(local plus enabled boxes). After every harness compaction the agent is resumed, mid-run as before and also after an
idle (before-wait) compaction (`compaction.resumeIdle`, on by default: "continue from your handoff; prepare and submit
the next candidate; keep the GPUs fed"), unless its handoff has a line "BLOCKED: reason"; that raises an idle event.
Transient provider errors (`supervise.retryTransient`, on by default) climb a ladder, one rung per consecutive stop (each
within 15 minutes of the last; state in .loom-distro/transient.json, so it survives a new session): 1, continue; 2,
continue without re-printing large outputs; 3, compact to a fresh context from the ledger summary and the handoff note
(never a model summary, which would resend what tripped the filter) and resume (`transientCompact`); 4, a new session
oriented from loom_status, loom_queue, AGENTS.md and the handoff, plus one stalled event (`transientNewSession`, via
/loom-fresh-session); then quiet until a run ends normally. Quota and authentication errors still raise stopped.
With `supervise.transientBackoff` (off by default; `{enabled, firstMin: 7, minMin: 5, maxMin: 10}`) each rung waits a
jittered 5-10 min first (lib/supervise.ts backoffMs; `retryAtMs` in transient.json) instead of re-prompting a provider
that is timing out (qwen35 went retry, retry, compact, new session, retry in 4.5 min on 2026-11-26), and the harness's
other nudges (continue, keep-fed, the compaction and reload resumes) wait until then too; a run that ends cancels it.

Blocks (`loom_block`, lib/block.ts): one quiet `blocked` event per block, not per call; a re-block after a wake-up with
no progress is the same block (its first time and text kept); a block older than `supervise.blockStaleMin` (30 min)
raises one `stalled` (docs/supervision.md).
`loom-pi digest` (lib/digest.ts) includes a main's track jobs and threshold-bucketed stall flags (OVERDUE job,
STALE-BLOCK, idle / IDLE-NO-WORK, STUCK-TOOL; `supervise.digest`) read from the job stores, blocked.json and the
session heartbeat (lib/pause.ts Beat: idleSince, the longest tool call, the pane), and DIALOG from the lane's pane
(lib/mux.ts paneStatus, injected through digest.ts paneStates). `--wait` (digest.ts waitDigest) wakes only on what
needs the overseer (wakeReasons): a flag the waiter has not seen (new, or stepped up 1x/4x/16x; a cleared flag re-arms),
the session going down, a new champion, an event of a type in `supervise.digest.wakeEvents` (question, stalled, kept,
fast-track, result, async-result, ready-for-release, incident, champion-failed, release-failed, promote-main-failed,
unpublishable), a new `verdict.json` / `NAME.verdict.json` under `supervise.digest.verdictDirs` of the state directory
(jobs, results, submit; two levels deep; its `verdict` and `summary` are printed), mail to `overseer` or the caller's
`$LOOM_MAIL_ROLE`. Not on job-list or inbox-count changes, compactions or other routine events, which the wake counts
per type. It prints `wake: <reasons>`, every workspace's line, the waking events and verdicts; after `--heartbeat MIN`
(180; the old `--wait MIN`) with nothing, one line "nothing actionable in N h". `supervise.digest.wakeOn: "any"` restores
the old any-change rule per workspace. Each waiter has its own memo (`memoPath`: `digest-<role>-<wait|changed>.json`
under ~/.cache/loom-harness, or `--memo NAME|FILE`); a workspace a waiter has not seen starts from now (its standing
flags still wake). `--project NAME` takes the project's registered loom-pi agents (lib/agents.ts) and their tracks
(projectWorkspaces), and the project's mail root.
The stuck detector (lib/stuck.ts, `supervise.stuck`, on): repeated failing calls, repeated looks and block cycles get
one steer naming the loop, then one `stalled` if it goes on.
Never park (lib/neverpark.ts, `supervise.neverPark`, on; `supervise.doneWhen`): an end with nothing queued, running
or awaited takes the next goal (BACKLOG.md item into the queue, the profile's top hot spot, optionally a champion
re-measure) before raising idle; a "DONE:" line under a doneWhen raises queue-empty instead (docs/supervision.md).
Lane waits (lib/lanewait.ts): `loom_block on:"lane"` takes an `artifact` (job, commit, file or glob); its landing in
the awaited lane (or here, or a track) wakes the waiter; the block's acknowledgement suggests an open queue item or the
next backlog item for the wait.

**Event-driven orchestrator** (lib/orchestrator.ts, `orchestrator.enabled`, default off; `loom-pi orchestrate`). Instead
of a long-lived session woken by timers and messages, a job wakes on the events that need judgement (question, stalled,
stopped, kept, fix, queue-empty, ready-for-release, champion-failed, decision) and on an audit timer, at most
`maxWakeupsPerHour`. Each wake-up is one fresh `pi --print` call (model `orchestrator.model`, else `piModel`, thinking `high`;
bare aliases like `opus` still run via `claude -p`): a fixed prefix (charter, ORCHESTRATOR.md, AGENTS.md, and workspace
`MEMORY.md` + linked files marked as background) and then the status, new events and the user's decisions (`loom-pi
decide`). Under `pi`, `extensions/orchestrator-guard.ts` enforces read-only workspace tools plus bare `loom-pi`
subcommands only (`tell`, `queue`, `status`, `events`, `approve`, `decline`, `release dev`; never `release main`, no
shell chaining or credentials) and logs one paragraph per wake-up to .loom-distro/orchestrator.log. Only it and the user
message the worker.

**Research rounds** (lib/researchround.ts, lib/techniques.ts, `researchRounds.enabled`, default off; `loom-pi research`;
redesign F3, a closed loop with no human step). A round is one read-only `pi --print` call (model
`researchRounds.model`, else `piModel`, thinking `high`; bare aliases run via `claude -p`) with `web_search` and `web_extract`
(via `pi-deep-research`), with the charter, KNOWLEDGE.md and workspace memory as its prefix. It runs every `everyH` hours, on a plateau (`plateauTrials` trials
since the last keep), or for a question (`loom-pi research --question`, the worker's `loom_ask_research`). It returns at
most `maxEntries` checked entries (fact, closed door, mechanism: source, why it applies, a bound, a falsification test and
its rung; for a technique also gain, p and the test's GPU-hours), and re-rates or closes the open techniques it is shown.
Its brief (user request 2026-11-28, lib/researchround.ts profileFocus) aims it at what the profiles say needs help: per
scenario the champion's latest cached loom_profile (else the newest of an earlier build, named) as per-family share of
the step, roofline fraction (the family's bandwidth from profile.familyKinds; drafted decode and c4 borrow dec-d0's; else
the scenario's metric over bench/roofline.json's ceiling; unknown counts as all headroom) and the timeline verdict per
hot kernel; the families ranked by share x (1 - fraction), prefill x 1.5 while the active queue item is about prefill;
with no question pending the top 3 families are the round's questions; and KNOWLEDGE.md's closed doors that name them.
Every entry becomes a technique (T1, T2, ...) in .loom-distro/research-techniques.json; open ones are ranked by gain x p /
GPU-hours, and KNOWLEDGE.md gets a dated round section plus a regenerated block (ranked open techniques, kept, closed
doors, facts). The worker is told the new entries and the top 3 (`tell`); a `research` event and, for a new technique of
`autoGoalPct` or more, a `proposal` event carrying its `loom-pi queue add` command go to the orchestrator, whose charter
lets it add exactly these goals. A trial that cites a technique (`loom_try idea: T5`) updates it (`feedback`): kept with
its gain, closed with the measured cause (so no round re-proposes it), or tried when it could not be measured. The pieces
rounds replace stay behind switches: `leads.tool`, `leads.announce`, `leads.ownIdeasFirst` (0: no gate),
`ranker.enabled`, `supervise.autoScout`.

**Goals board** (lib/workqueue.ts, redesign F5). Queue items carry `goal`, `metric`, `target`, `constraints` and `bound`
(`loom-pi queue add ... --goal --metric --target --constraints --bound`); the worker sees them with the detail when it
takes the item. With `queue.refuseRecipes` (default off), a detail of three or more numbered imperative steps is refused:
mechanisms belong in KNOWLEDGE.md, the how is the worker's call.

**Opportunity map** (lib/opportunity.ts). Before any idea exists, an upper bound on the end-to-end gain from each
class of lever, computed from the champion's own numbers:

| lever | bound |
| --- | --- |
| kernel family | its share of GPU time x its gap to the bandwidth roofline (undrafted profiles only; half the share when unknown) |
| acceptance | tokens per verify step at the target draft acceptance vs now, at the same step time |
| overhead | the share of a decode request's wall time the GPU is idle |
| prefill | the gap of prefill throughput to its target |

These are bounds, not forecasts. They tell research where to look and cap what a forecast may claim.

**Research planner** (lib/research.ts). Before each scheduled scout run (`loom-pi scout --plan`, which the
supervisor uses), a built-in internal companion (Opus, high effort, read-only) reads the run. It sees:

- the map and progress;
- recent trials with their verdicts and hypotheses;
- the leads answered or tried, with the worker's reasons and what it learned (`loom_lead ... action outcome`);
- the worker's notes;
- the ranker's calibration and top candidates;
- every earlier search with its yield (leads added, tried, kept).

It writes a brief of up to `research.maxSearches` (5) searches: a question, why the run points there now, the lever,
search terms, and optionally reference repositories and files. A search can be anchored on a technique instead of a
kernel: the fastest open implementations of that technique on any model are often the best source. If the planner
fails, the scouts plan from the profile as before.

**Research** (lib/scout.ts, docs/borrowing-ideas.md). Scouts execute the brief, or without one plan their own
queries from the top of the map. They search, fetch sources, and extract lead cards. A second pass verifies that
every claim is quoted from its source.

- **Lossless only.** Techniques that change the model's outputs are dropped (`scout.lossless`): the extractor and
  the checker each classify every card, and a keyword check backs them up.
- **What a card records.** Its `lever`; an `expectedGain` only when the source measured tokens per second end to end;
  and the search that found it, so each search's yield feeds the next brief.
- **Ideas only, never code.**
- **When scouts run.** On demand (`loom-pi scout`), when a run starts, on a plateau, and every
  `supervise.scoutEveryH` hours (6).

**Ranker** (lib/ranker.ts). A built-in internal companion (Opus, high effort, read-only on the workspace) gets
every open lead and untried own idea, with the map, the profile, the recent trials and its own past calibration.
For each candidate it returns a probability over gain bins (`<0, 0-2, 2-5, 5-15, 15-30, >30` percent on one metric),
P(success), the trials it will take and the lever class. The harness, not the model, turns that into a score:

```
score = min(E[gain], bound of its lever) x P / trials + c x sqrt(ln N / (n_lever + 1))
```

The second term is an exploration bonus (UCB) for lever classes tried least. `n_lever` counts trials attributed to
an idea or lead of that class; an unattributed trial is classed by what it touched (a prefill focus, drafter
kernels, other kernels). A lead's failures here still discount it. The model only forecasts. The scoring stays in
code it cannot write, because LLM judges of idea quality are near chance (Si et al.), and a model replacing the
bandit's choice lost the speedup in KernelBand.

The ranker runs when there are new candidates, when there is a new champion, or every `ranker.everyH` hours (4), at
most once per `ranker.minIntervalMin` (30), and never while the run is paused. `loom-pi rank` runs it now.

**Calibration.** Each forecast is compared with the trial that tried it: rank correlation, mean error and the
largest misses. The result is shown in `loom-pi status` and given to the ranker the next time it runs. Calibration
needs attribution: the worker passes `idea:` or `lead:` to `loom_try`, and `loom-pi leads link LEAD TRIAL...` fixes
attribution afterwards.

**Trials** (docs/efficiency.md). Asynchronous and queued. They use paired ABBA rounds with sequential stopping
against a calibrated noise floor and non-inferiority guards. A guard whose workload runs none of the changed kernels
is skipped (lib/kernelscope.ts). Fix mode is for exactness-only changes.
Trial time: perf measures at most `measure.perfMaxPairs` (10) pairs of its own (looks past it dropped, extendTo capped);
an exact change still undecided there with a positive estimate is parked on the stack. Guards run cheapest first (median
seconds per pair from earlier rows' `guards` field; unknown guards keep their configured place after the known ones) and
stop at the first that is not ok. An uncertain guard doubles its pairs up to `measure.guardMaxPairs` (4), then passes if
every uncertain estimate is within its margin, else it is settled as regressed.
A focus (`loom_try focus`, a key of `commands.perfFocus`) can name its own primary metrics in `measure.focusPrimary`
(a long-context focus: dec32k_tps, dec64k_tps). Its trials are decided on them, and the default primary metrics it does
not name become a non-inferiority guard on `commands.perf` (guard "primary", never skipped). A benchmark that reports
no primary metric stops the trial as unmeasured instead of ending as noise.
An unmeasured trial (verdict "could not measure") is neither a repeat nor a near-duplicate, so the same source can be
submitted again. A trial found later to have failed on infrastructure is reclassified with `Ledger.unmeasure(label,
reason)` (a `reclass` row; the original rows stay, and every reader then sees them as unmeasured).
Publishable champions (`quality.cleanChoices`, default off; lib/cleanchoices.ts): a build that took registered generator
choices from the environment records `generator.dirty_choices` (kept on the trial row), which the publish tools refuse.
When such a trial is kept, scripts/loom/register_choices.py writes the knobs into the knowledge base's model node
(loom-kb/model/<slug>, the trial's result as evidence, resolve.py --lint), the package is rebuilt from the frozen source
(the build passes --slug), and if the rebuild is clean and byte-identical in model.json and every program it becomes the
champion's package. Otherwise the keep stands and an `unpublishable` event says what to do.
Gate control (`quality.gateControl`, default on): a gate or scenarios run that crashes (non-zero exit, no verdict) is
run again on the champion with the champion's source; if the champion fails the same way the environment is at fault,
so the trial is unmeasured (never rejected) and an `infra` event is raised. If the champion passes, the crash is the
candidate's and it is rejected. A verdict (FAIL) is final; fix mode skips the control.

**Champion check** (lib/championcheck.ts, `quality.championCheck`, default off). The gate also runs on the champion
itself: at session start (a quiet job) and between trials, whenever the champion or the gate (its command and the
files it names) changed. A champion that fails raises `champion-failed` and a line in `loom-pi status`: a gate that
only compares with a champion sharing a defect cannot see it.

**Lint stage** (lib/lint.ts, `quality.lint`, default off; or `commands.lint`). Right after the build, before anything
is measured: a `command.concurrent` block where one launch writes a binding another only reads (followed through funcs,
templates and buffer views), and approximate (`<afn>`) math in norm, attention or sampler kernels or in one of two
declared twins (`quality.twins`). Only findings the champion's package does not have reject the trial, with file:line.

**Evidence store** (lib/evidence.ts, `quality.evidence`, default off; redesign F1.3). A loom_note, or a loom_try hypothesis
or mechanism, that quotes a quality number (KL or TV values, "n/N identical", bit-identical, lossless, drafted ==
undrafted) must name the artifact that backs it (`artifact`: a results file in the workspace); its path, size and sha256
are recorded with the note or the trial row. Without one the note is not recorded and the trial is not started.

**Throughput.** Two ways to run more trials per hour:

- **Warm A/B** (`measure.warm`, lib/warm.ts). Both arms' servers stay up for the perf stage, so a round no longer
  pays two server starts. The second server starts only if memory allows; otherwise the trial is measured cold. A
  calibration records whether it was warm, and a trial measured the other way says so.
- **Boxes** (`boxes`, lib/box.ts). A second machine runs its own trial runner on the same queue. Packages are built
  here and shipped without weights; scripts/box-exec.mjs maps paths and repoints the weight links. A command that names
  the trial's frozen source (`{src}`, e.g. a gate's `--kit {src}/kit`) gets that tree shipped too, and the box runner
  removes it there after the trial (with any tree whose trial has ended). Before a box runner takes its first trial it runs
  `commands.boxPreflight` there on the champion (lib/boxpreflight.ts; `{src}`, `{pkg}`, `{out}`), e.g. the gate's P01_HOOKS
  build: a failure raises an `infra` event and that box takes no trial. Transfers through this machine count against
  its home data cap (`transfer`, default off): `delta` sends a new package or tree as an rsync delta against the
  packages already on the box and the last tree shipped there (`trees/.basis`; a package 16 MB -> 0.2-2.6 MB), `log`
  writes every transfer's bytes to `STATE/box/NAME/traffic.jsonl`; model files reach a box from another box or a
  download there (loom-pi box-setup prints how), never from here. The GPU stages
  run there over ssh, and the remote work dies with the connection. A job can also run on a box (`job_start box: NAME`, `jobs.box`, default off; scripts/box-job.mjs): it waits for the box's
trial runner, holds the box while it runs through box-exec, and ends like any job, so its end wakes the agent instead
of the agent polling a remote log. Each box compares the candidate with the champion
  on that box, against the box's own calibration (`try.mjs WORKSPACE --calibrate --box NAME`), so numbers from
  different machines are never compared. A box build waits for the local runner to finish measuring and holds a CPU
  lock that the local runner waits on. A win is refused if another runner kept a champion while it ran ("superseded").
  Package collection keeps whatever a running trial still uses.

```json
"boxes": [{ "name": "rig2", "host": "user@192.0.2.2", "sshArgs": ["-J", "me@bastion"],
            "pathMap": { "/home/me/loom": "/srv/loom", "/home/me/loom-distro": "/srv/loom-distro" },
            "vars": { "python": "/srv/loom/venv/bin/python", "skills": "/srv/loom/.claude/skills" },
            "env": "export PATH=/srv/loom/venv/bin:$PATH" }]
```

**Cost telemetry** (lib/cost.ts, `cost.status`, default off). `loom-pi status` gets a COST TODAY section from the
trace's turn events: spend per model priced from token counts (pi's models.json, overridden by `cost.prices`), cache
misses (uncached input of 20k or more, more than was read from the cache) and their cost, turns under 150 output
tokens, and a warning when misses are over 25% of the day's spend.

**Keep-warm** (lib/keepwarm.ts, extensions/keepwarm.ts, `keepWarm.enabled`, default off; redesign F4.5). pi 1.5's own
cache warmer replays the worker's last request (same auth, context and reasoning effort; output capped) at 90% of the
model's `promptCache` lifetime and asks extensions first. While the worker waits idle for a trial or job that ends within
`keepWarm.maxWaitMin`, the harness answers warm (at most `maxWarms` per wait); otherwise stop, and stop for the session
once more than `maxMissPct` of refreshes missed. Needs pi's `cacheWarming: "idle"` and a `promptCache` lifetime on the
worker's model for the retention in effect: `long` when PI_CACHE_RETENTION=long, which pi-cached-compaction sets at
runtime in interactive sessions. Without one pi's warmer never starts and never asks, so the harness reports it once
per session (trace `keepwarm` phase inactive, a `stalled` event).
While the worker runs (a long tool call) pi warms on its own every ~40 s; the harness allows `keepWarm.maxRunningWarms`
(3) per stretch without a real request, then stops pi's warmer until the next one. Defaults (maxWaitMin 3, maxWarms 3)
follow one OpenAI-compatible gateway's measured economics: a quarter of warms miss and rewrite the whole prompt, so a warm averages
~$0.27 against one ~$0.92 miss and pays only for gaps of about three warms.

**Ranker on change** (lib/ranker.ts rankPlan): new candidates (never forecast, never sent) are ranked on their own; the
whole set (up to `ranker.maxCandidates`) only when the champion changed or `ranker.everyH` (3) passed since the last full
ranking; nothing when nothing changed. At most every `ranker.minIntervalMin`.

**Compaction only after a finished handoff** (lib/compaction.ts decide/decideIdle, extensions/compaction.ts; user rule
2026-11-25). At the soft threshold (at a boundary) or the hard one the harness asks for a checkpoint; it compacts only once
a handoff note was written after both the checkpoint request and the session's last compaction. No compaction on a turn
timeout: the checkpoint is sent once more after `checkpointResendTurns` (6). The one exception is `emergencyTokens` (640k,
under pi's own auto-compaction at contextWindow - reserveTokens), with the ledger summary and an `incident` event. The
last compaction (from the session's entries) and an open checkpoint (.loom-distro/checkpoint.json) survive restarts and
reloads. Every compaction returns the harness summary (`# Session state ...`, the handoff only if fresh); if another
extension's summary is stored instead (the last handler with a result wins), an `incident` is raised and the harness state
is added as a message.

**Fewer job wake-ups** (`jobs.coalesce`, default on, windowS 60; lib/jobcoalesce.ts). Clean completions of CPU jobs wait
up to windowS while other worker jobs still run and reach the worker as one message; a failure, a non-zero exit and any
GPU or box job (its end frees a GPU) go at once and take the held ones along. Trial results and events never pass through
it. `job_status` takes `wait` (seconds, up to `jobs.maxWaitS`, 3600): it returns when the job ends, or early when any
message is pending for the worker; a completion it reported is not announced again. Each return from a wait is a request
on the whole context, usually uncached after a long wait, so one long wait beats several short ones; the long-tool
watchdog does not count a `job_status` wait.

**A box's own GPU runner** (lib/boxrun.ts, lib/transport-saferun.ts runBoxStep, wrapped by scripts/box-run.mjs; `boxes[].safeRun: {bg, wait, locks, denyOnFault}`).
On a box that has its own runner (qwen38dual's safe-run on dualrig: per-device flocks, HALT, DENY, health checks), `job_start
box: NAME` runs through it: a preflight without the GPU (not halted; the scripts the command runs exist and pass
`bash -n` or `py_compile`), the box's queue (the harness GPU lock for the box, by `priority`; `loom-pi gpu status BOX`;
shared across workspaces with one `locks.root`), a detached run (`bg TAG -d device -t timeoutS -- CMD`), and the wait
(`wait TAG`), reconnecting when ssh drops. The job's end wakes the agent with the run's tail and a verdict line. A run
that halts the box leaves a fault report (`.loom-distro/box-run/TAG.fault.md`: the HALT text, the kernel's GPU lines,
the command), an `incident` event, and with `denyOnFault` its script in DENY. With `dryRun` (boxes whose scripts honor
`safeRun.dryRunEnv`, e.g. DRY_RUN=1) the command first runs with that variable, GPUs hidden from ROCm and HIP, outside
the queue, and stops there if it fails. With `results` (globs on the box) and `keys`, the run's result files are read
when it ends and their table (as `loom_results`) closes the job's message, e.g. a gate's A/B legs side by side; a
gate is still the project's own script. Clearing a halt stays a person's call:
`loom-pi gpu halt-clear BOX --reason TEXT` shows it, checks the box's health and moves HALT aside with the reason. Why:
in the qwen38dual lanes 415 of 1,023 jobs were agent-written waits, there were 3,126 ssh status checks and a GPU queue
kept by hand in HANDOFF.md, and 367 GPU jobs failed within a minute on a script or path error (/tmp/costan/perf-review.md).
The deep preflight (`boxRun.deepPreflight`, default on; lib/boxrun.ts deepPreflightScript) checks more before the
queue, still without a GPU or a lock: `cd` targets (relative paths after a cd resolve there; after a dynamic cd they are
skipped), an interpreter or program given by path (`venv/bin/python3` exists and is executable), sourced files, the
literal absolute (or `~/`) script paths a shell script runs (exist; .py compile, .sh pass `bash -n`; comments skipped),
and a python script's arguments: when the script uses argparse it runs once with `--help` appended, GPUs hidden and a
60 s cap, and an argparse error (exit 2) or an import or syntax error refuses the run (exit 6). argparse checks choices
and types before it reaches `--help`, and a script without argparse is never run by the check. Paths with `$VAR` or
globs are not checked. Why: 460 runs failed after waiting, e.g. 136 min then `venv03-sqtt/bin/python3: No such file`,
70 min then a missing perf.py, 82 min then `invalid choice: 'code'` (neon C2).
**The box-run record** (lib/boxruns.ts; always on). Every box-run ends with one row in `.loom-distro/box-runs.jsonl`:
tag, box, devices, who, `lever` and `stage` (job_start's optional `lever` and `stage`: screen, gate, guard, profile,
release, other; fill for background fill), priority, exit code and verdict, `phases` (ISO times), `waitS` (queued to
acquired), `gpuS` (acquired to released), the result globs and the job log. box-run stamps `queued`, `acquired` and
`released` itself, into the job's meta as they happen too (`phases` in jobs/NAME.meta); a run adds its own phases by
printing `LOOM_PHASE NAME EPOCH_S` (or an ISO time), e.g. `echo "LOOM_PHASE server-ready $(date +%s)"`, with the names
`server-ready`, `measure-start` and `measure-end` (read from the log when the run ends; a marker without a time is
listed in `marked`). Preflight refusals are rows too (no `acquired`). A separate file, not experiments.jsonl: that
ledger's rows are trial-runner trials and notes (lib/ledger.ts), a run is not a trial; a `loom_note kind: lever` links to
runs by the same lever name. `loom-pi gpu usage [--hours 24] [WS...]` adds the rows of this and the named workspaces up
per box: busy % (union of holds), runs and failures, wait and hold hours, empty-queue minutes (no run held or queued),
and hold spent before `server-ready`/`measure-start` (boot, load, warm-up) where marked. Why: since 11-30 no lane wrote
a trial row, so stage, GPU time, lock wait and verdict were only in prose, and the boot share of a hold could not be
measured (opus P9, P4 step 1).
**Look-ahead** (`boxRun.lookAhead`, default on). The message job_start box returns tells the agent to prepare its
next candidate while this run measures (edit, build, package, dry run, on the laptop, never on the box) and to queue
it with job_start box at once, so it starts when this one ends rather than after the agent's next turn (and to
job_stop it if the result changes the plan). Measurement isolation: box-run's checks that load the box's CPU (the
argument check, which runs the script's imports, and the dry run) never run beside another holder's timing run: when
one holds the box at preflight time they wait for this run's own turn (under its lock, before the start), and on a box
with devices they are skipped if another device is still measuring then. The static checks (test, `bash -n`,
py_compile) still run before the queue. Why: 149 lane-hours went to 2-30 min turnaround gaps, and a shared GPU box
raises measurement variance even when it looks idle (opus §1.3, P4).
**Perf screen** (lib/screen.ts, `boxRun.screen: {enabled, barPct, slackPct}`, default off, 0 and 1). A box-run
request may carry `screen` (job_start `screen`: a command): a short paired perf run of 1-2 A/B pairs that runs first,
in the same queue turn, printing one line per pair `LOOM_SCREEN METRIC=DELTA_PCT ...` (candidate vs base, percent,
positive better). Per metric the optimistic bound is the best pair plus slackPct; when no metric's bound reaches barPct
the full run (gates, guards, confirmation) is not started and the job ends with exit 8 ("rejected by the screen"). The
screen only rejects: a pass keeps nothing, the full run decides. A screen that fails, halts or prints no LOOM_SCREEN
lines does not stop the full run; its command is preflighted with the run's; the row in box-runs.jsonl carries the
screen's verdict, bound, bar and pairs. Before turning it on, replay the rule on the lanes' ledgers:
`node tools/screen-replay.mjs [--pairs 2] [--bar 0] [--slack 1] WS...` takes each experiments.jsonl's trial rows with
rounds, applies the rule to their first pairs, and reports the kept rows it would have rejected (changed verdicts) and
the rounds it would have saved on the others. On 2026-12-10 over every workspace under ~/Projects/loom/work: 424 rows,
50 rejects at the defaults, 0 changed verdicts, 99 rounds saved (bar 0.5: 65 rejects, 0 changed, 160 rounds); with 1 pair or a 1% bar it would have dropped 2
parked stack items. Why: 60% of rejects were perf regressions (87 by 5% or more) that paid the full gate battery
first; gates took 106 of the 293 non-kept job-hours (opus §1.4, P5; neon C4).
**Background fill** (lib/boxfill.ts, `boxRun.fill: {enabled, idleMin, items}`, default off, 2, []). Each item is
`{name, box, cmd, device?, timeoutS?, results?}`: a champion re-measure, a profiling sweep, a held-out confirmation of a
recent keep. The worker's session process looks every 30 s: when a box with items (enabled, with safeRun) has had no
holder and no waiter, from any workspace on the lock root, for idleMin minutes, it takes the box's fill claim
(`<lock root>/gpu/BOX/fill.claim`, one workspace at a time, lapsing after 5 min) and starts the box's next item (round
robin, STATE/boxfill.json) as job `boxfill-NAME` through box-run: priority other, `fill` (behind every other waiter,
whatever its priority or age), lever `fill:NAME`, stage `fill`. One item is one run, and the next starts only after
the queue has been empty for idleMin again, so real work preempts fill at a run boundary. A fill job's end does not
wake the agent (its row is in box-runs.jsonl) and it is not one of the agent's running jobs. Not lib/autofeed.ts: that
makes loom_try candidates for the trial runner, which the box-run lanes do not use. Why: dualrig sat idle 15 h in 63
gaps of 5 min or more with an empty queue, while 258 lane-hours waited on it at other times (opus §1.3, P4).

**loom_submit** (docs/submit.md; off unless loom-distro.json `submit.recipes` names a recipe: then the tool is shown, the
limits section of the prompt says to use it, and the `loom-submit` runner job exists). The limits line (lib/prompt.ts
submitLine) names only the recipe tools the workspace has (loom_submit, loom_shootout, loom_profile, loom_release) and
says plainly: no per-candidate wrapper, sweep, profile or parse scripts for what a recipe covers, no polling (job_status
loops, gpu status, HALT or inbox checks: the verdict carries waits and mail), keep 2-3 candidates queued; the
loom-distro skill and prompts/system.md say the same. The lane submits a candidate
(`loom_submit {lever, hypothesis, family, commit?, recipe?, env?, pairs?, notes?}`) and keeps working; everything else is
code. The front (lib/submit.ts submitRecipe) is loom_try's: pause, idea and lead rules, the same-failure streak, repeat
and no-op checks, then freeze (the work tree, or the given commit under the trial ref) and enqueue with `input.recipe`;
trial-run.mjs skips such items and scripts/submit-run.mjs drains them (lib/pause.ts starts it only for recipe items).
The runner (lib/submitrun.ts) runs the recipe's steps as StepRequests through a transport (lib/transport.ts: local on
this machine under the local GPU lock; safeRun, the box-run path; boxjob, the box-job path with a script preflight; a
CLI transport for machines driven by an external tool): stage on this machine (the champion once per commit and
machine), build, check, a reject-only screen, the bench in looks with `{pairs}`/`{offset}` (lib/pairs.ts parses its
`LOOM_PAIR` lines into decide()'s rounds; lib/submitverdict.ts judgeLook keeps only when every primary metric is
better and vetoes only a confident regression), gates only for a
keep (`LOOM_GATE` lines), a profile after a keep. A failed step goes through the failure table (lib/submitclass.ts):
infra reruns the step up to `retries` (backoff `retryWaitS` x the retry), compile/runtime/test go to the lane with the
first error and the tail, a halt is never retried; a failing bench, screen or gate is run once on the champion first
to tell the change's fault from the machine's. Floors come from the A/A calibration keyed `box[:device]`
(`loom-pi submit calibrate`), else `keep.noiseFloorPct` and the verdict says uncalibrated. lib/conclude.ts records like
loom_try (variant and lever rows, a closed door on a reject, git.adopt and the champion with `measuredOn` on a keep, the
recipe memory line, events) and writes `STATE/submit/tN/verdict.json`; the result reaches the lane through the usual
result poll. Every step is a box-runs.jsonl row. `loom-pi submit status|list|calibrate`. Recipes are generic: machines
and devices come from `boxes`, metric names from the recipe; examples live in templates/recipes/. Why: no lane used
loom_try since 12-04; every candidate cycle was assembled by hand from job_start, copied wrapper scripts (the largest
cause of failed jobs) and by-eye verdicts, and about 38% of lane requests were polling, fetching and launching that a
recipe makes code (round-3 submit study).

**loom_shootout** (lib/shootout.ts, docs/submit.md "Shootout"; shown only when a `kind: "shootout"` recipe exists).
Variants of one idea (commits, env knob sets) against the champion in ONE run of the recipe's microbench, one hold of
the machine's lock: lib/recipesession.ts stages and builds each distinct commit once (a failing one drops its variants),
the command gets `{variants}` as JSON and prints `LOOM_PAIR {"variant":...}` lines, lib/pairs.ts parseVariantPairs
groups them, rankVariants judges each with judgeLook at a last look and ranks leads, open, flat, rejected. Reject-only:
clearly worse variants get a rejected lever row and a closed door; nothing is ever kept; the agent submits the leader
with loom_submit. The queue item is a recipe item (`input.shootout`), run by the submit runner. Why: microbench
shootouts and sweeps were 9% of jobs (38% in one kernel lane), each a bespoke sweep script and by-eye ranking.

**Recipe profile** (lib/recipeprofile.ts, docs/submit.md "Profile"; used when a recipe has `profile` and the
workspace has no local `commands.profile`, or when loom_profile names a recipe or commit). The profile step runs as a job
(scripts/profile-run.mjs, `loom-profile-*`): the commit staged and built once (lib/recipesession.ts), `profile.cmd` with
`{scenario}` on the recipe's machine, `profile.results` fetched, `profile.parse` run here; the agent receives only the
parsed table (or a table of `LOOM_HOTSPOT` lines), in the job's end message (extensions/jobs.ts gives these jobs a 4.6k
tail). The profile of a keep uses the same table in its verdict. Why: lanes hand-wrote profile launchers and trace
parsers (struct.unpack over ssh) per candidate, about 4% of lane spend; the reading still produces the next idea, so it
stays with the agent.

**Release recipe** (lib/releaserecipe.ts, docs/submit.md "Release"; `loom_release` shown only when a `kind: "release"`
recipe exists; `loom-pi submit release|approve-release`). The steps of a release of one commit run in order through the
recipe's transport (lib/recipesession.ts), each marked done per commit; publish steps (`publish: true`, last) run only
with an approval of that exact commit: a person's `release.approve` entry in the protected config, or a recorded
decision `approve release RECIPE COMMIT`. The lane's guard (lib/guard.ts approvesRelease) refuses recording one from a
lane's bash or job_start. Without approval the run stops before publishing with a `ready-for-release` event; `released`
and `release-failed` events report the rest. Why: release and RC work (card benches, HF dev pushes, smoke checks) was
3% of jobs and 15% in one lane, scripted by hand each time, with pushes that need the user's OK.

**Routine work folded into verdict wakes** (lib/submitmail.ts, `submit.foldMail`, default on, `submit.mailHoldMaxMin`
240; docs/submit.md "Mail and locks while a submission runs"). While a recipe item (loom_submit, loom_shootout) is in
flight or its verdict waits for delivery, extensions/mail.ts holds non-urgent mail up to mailHoldMaxMin (instead of
supervise.wakeMaxHoldMin), and extensions/loom-bench.ts appends it to the verdict message as a compact summary (count,
senders, urgent whole, the rest cut), marking it delivered and read: one wake for both. Urgent mail is unchanged.
Verdicts (and the shootout, profile and release outcomes) say how long the run waited in the queue and for the lock
(lib/recipesession.ts records each step's lock wait); the queued reply names the lock's current holder; a halt verdict
points at loom_block on halt. Why: mail handling was 6.6% of lane requests and lock, HALT and GPU-status polling 5.5%,
plus the narration turns those wakes caused (round-3 submit study).

**Large results spilled** (lib/spill.ts, extensions/spill.ts, `spill`, on by default; maxChars 16000). A tool result
stays in the context and is re-sent with every later request until the next compaction (about 70 times at a 600k
compaction). Over maxChars the agent gets the first headChars (6000), up to errorLines (40) error lines from the middle
and the last tailChars (6000), with the path of the full output under `.loom-distro/spill/`. Reads, edits and writes
are never spilled. Measured on the week of 2026-11-29: 3% of results, $244 of re-sends (docs/cost-analysis-2026-12.md).

**No waiting by sleeping** (lib/guard.ts sleepWait, `rules.maxSleepS`, default 60; 0 turns it off). A bash call that
waits in the turn is refused with what to do instead (job_start, job_status wait, or end the turn): one sleep of at least
maxSleepS, a counted loop whose sleeps add up to twice that, or a while/until loop sleeping a quarter of it per round.
Sleeps in heredocs and quoted text are not counted; a short pause for a server start is not a wait. A wait on something
outside the harness goes into a job (`until <check>; do sleep 60; done`), whose end wakes the agent. In the week of
2026-11-29, 1,351 such calls blocked sessions for 232 hours, and each ended in a cold re-send of a ~350k context
(docs/cost-analysis-2026-12.md).

**Polling detector** (lib/polling.ts, `jobs.pollNudge.enabled`, default off; redesign F4.4). After `turns` (3)
consecutive turns made only of status checks (job_status, job_tail, loom_status, or shell commands that only look: sleep,
tail, cat, halo log/status/wait, loom-pi status, ps) while a job or trial runs, the worker is told once per wait, as a
steer, to end its turn: the end of the job wakes it.

**Profile timeline** (scripts/loom/timeline.py, `profile.timeline`, off unless set). `loom_profile` asks profile_hal.py
for the HAL timeline (`--device_profiling_output`, dispatch and queue events) instead of the statistics, reads it with the
workspace's irpf_trace.py, and samples its gpu_metrics.py while the measured requests run. A 2.5 s pause after the
warm-up marks the measured window. The report adds GPU busy and idle over that window, launch gaps and host gaps with the
kernels on either side, per-call spread and grids of the top kernels, clocks, power and throttle reasons, the profiling
overhead and a Perfetto trace, each with what it means (device-bound or not, power- or thermal-limited, data-dependent
spread). Timeline runs are cached apart from statistics runs; trials still use statistics.
The top kernels also get static pressure from the profiled package's compile report and, when `profile.microbench` names
a static-shape microbenchmark for the kernel or its family, a roofline verdict: loom-benchmark timing read with the
workspace's kernel_roofline.py (`profile.timeline.roofline`) at the clock this profile measured, cached per bench content.

**GPU locks** (lib/gpulock.ts, `gpuLocks`, redesign F8). One lock per GPU (`local` and each box, or `gpuLocks.gpus`)
that every GPU user takes: holder and waiter files under .loom-distro/gpu/<name>/, waiters served by priority (trial,
quality, replay, other) then first come, except that a waiter past `gpuLocks.maxWaitMin` (20; 0 off) goes ahead of every
younger one, oldest first (the trial runner releases between trials, so quality work is not starved), timing holders exclusive, non-timing work shared only with `gpuLocks.share`,
dead holders cleared, every acquire and release (with wait and hold times) in .loom-distro/gpu-locks.log. Scripts and
other agents use `loom-pi gpu lock|unlock|status|run GPU -- CMD`; `loom-pi status` shows holders and queues. With
`gpuLocks.enabled` the harness's own GPU users take it too: each trial runner (priority trial, timing) for the champion
check and each trial, released between trials; `job_start gpu` (through `loom-pi gpu run local`); box jobs. A box hold
(hold.json) counts as a quality holder of that box for every lock user.
**Device locks** (`boxes[].devices`, e.g. dualrig `["igpu", "r9700"]`; absent: one lock for the whole box, as
before). A request may name the devices it uses (`GpuRequest.devices`, or the lock name `BOX:DEV`, e.g. `dualrig:igpu`;
`loom-pi gpu lock dualrig:r9700 ...` works too). All of a box's requests stay in one queue (.loom-distro/gpu/BOX/), and a
request goes when no holder and no waiter ahead of it uses one of its devices: igpu and r9700 work run side by side, a
whole-box request (a job with `device: both` or none, the trial runner, box jobs, loom_try's calibration, auto-main)
takes every device at once under the mutex, so there is no hold-and-wait and no deadlock, and later single-device work
never overtakes it. box-run takes `BOX:DEV` for `device: DEV`, every device for `both`/`all`/none, and refuses a device
the box does not declare before queueing. gpu-locks.log rows carry `devices`; `loom-pi gpu status` shows a line per
device. Why: dualrig logged 264 h of lock wait against 72 h of hold behind one coarse lock while jobs already named
their device (neon C3).
**Box queue fairness** (`boxRun.maxQueuedPerLane`, default 2, 0 off; `boxRun.shortS`, default 180). A lane (the
request's `who`, workspace/track) may have at most maxQueuedPerLane runs waiting per box device; one more is refused at
once (box-run exit 7, "queue it again when one of them has started") rather than queued. A run whose `timeoutS` is at
most shortS goes ahead of longer runs of its own priority (never across priorities); a longer one that has waited past
`gpuLocks.maxWaitMin` still goes ahead of it, so sweeps are never starved. Why: on dualrig one lane queued 10+ long
sweeps and two lanes' runs were killed after 72-95 min still in the queue (neon C3).
**Lock-only machines** (`gpuLocks.lockOnly`: names without a box entry or a runner, e.g. the Windows win-rig-02..05).
They are GPU lock names like any other, so lanes queue for them instead of claiming them by broadcast mail (neon A4):
`loom-pi gpu acquire NAME --purpose TEXT --who LANE [--hold-min N] [--priority P]` waits its turn (lanes run it as a
job, whose end wakes them holding the lock), then holds a detached lock (lib/gpulock.ts detachHolder) for N minutes
(default 240) or until `loom-pi gpu release NAME ID`; `loom-pi gpu status NAME` shows holder and queue. `lock
--hold-min N` does the same without waiting. The lanes' system prompt says so.
**GPU refusals** (`gpuLocks.refuse`, default none). A rule `{gpu, match, allow?, deny?, why}` makes one GPU refuse
some work before it queues: a request whose who, purpose and command match `match` is refused on `gpu` when it also
matches `deny` or does not match `allow` (case-insensitive regexes), with `GPU_REFUSED: GPU: why`. resolveConfig
registers each workspace's rules by state directory, so the lock code needs no config. Use: a model too large for the
local GPU's host memory, allowed there only for microbenchmarks and sliced weights. This was hardcoded for one model.
**DevLab lanes** (`devlab.lanes`, `devlab.devices`; lib/devlabqueue.ts, lib/devlabcampaign.ts, lib/devlabingest.ts).
Several workspaces share one DevLab queue (`~/.cache/loom-harness/devlab/pending_queue.jsonl`) and window; each is a
lane, named in `devlab.lanes` (every field optional, neutral by default): `role` for the refill planner ("primary": its
P0 ahead of shared lanes' P0 and a fair share against the shared lanes; "shared": a reserved floor of the window, held
back while it dominates; "priority": all its jobs first), `classes` it may submit, `evidenceLadder` (abba needs the
4-rung ladder), `closedDoors` [{pattern, reason}] refused at submit, `maxPending`/`maxKbenchPending` P1/P2 caps,
`modelCard` and `pinModelCard` (pin it to the card's @sha), `tagDevice`, `labelRank` (label substrings ranking a shared
or priority lane's jobs), `decodeFloors` (tok/s per decode metric for the degraded-runner check; else 25/18/14),
`stateDir` (where its DevLab verdicts land; "": the ingesting workspace), `handoff` (a line per finished job instead of
the trade and confirm queues), `kbenchDir` and `kbenchConfirm` (where kbench ladder manifests go, which passers are
queued for confirmation). `devlab.devices` names DevLab's runner devices, the first the default: `aliases` accepted on
submit and the `runnerLabels` a job asks for. No lanes: devlab-submit.mjs refuses every submission, naming the key.
The diversion policy file (`~/.cache/loom-harness/lane/diversion_policy.json`, lib/lanediversion.ts) holds lanes back
by role: `priorityFull`, `primaryPaused`, `primaryP0Only`, `primaryOnlyLabels` (a wrap-up regex), `sharedPaused`,
`sharedFullShare`; `mode` and `reason` are labels. Why: the lane names, devices, paths and policy were one lab's,
written into the code.
**Release lanes** (`releaseLanes`; lib/releaselane.ts, scripts/release-lane.mjs). Each lane: `workspace`, `llamaRef`,
`gateSteps`, `alert.file` (appended to; none: the supervisor's pane), `maxSessionMin`, `cardSessionsRequired`.
`release-lane.mjs enqueue --lane NAME` (none: the first lane) refuses when no lanes are configured; the status table
lists them. The scripts read the config of the current directory or `--ws DIR`.
**The "cli" transport** (lib/transport-cli.ts, `cli.machines`; docs/submit.md). A loom_submit step for a machine the
harness has no ssh box entry for (a leased Windows machine, say) runs through an external CLI that the config describes as
argv templates: `start` (the step's command on stdin, a detached job named after the step's tag), `wait` (exits with
the job's code, or `waitTimeoutRc` while it runs; `exitPattern` tells the job's exit from the CLI's own failure), `fetch`,
`kill`, and `log` (the job's full log, fetched so every LOOM_PAIR line survives a long run). The step first queues on the
machine's GPU lock (`gpuLocks.lockOnly`, at most `cli.lockTimeoutMin`, then exit 7 busy), holds it for the whole job and
releases it after. A wait that fails on ssh is retried (the job runs on) three times before exit 255; a job still
running at the step's `timeoutS` is killed (exit 124); a job that vanished is 255; missing configuration is 3. Why: lanes
claimed these machines with hand-rolled lock directories and BUSY retries, and contention or ssh drops caused about
20-25% of one project's failed jobs. A worked configuration is in templates/recipes/qwen4/.
**Worked recipe** (templates/recipes/qwen4/, an example a project copies, not loaded by the harness): the qwen4 lanes'
per-candidate ABBA wrappers as one parameterized bench adapter (`qwen4_abba.py`: discarded warm-up leg, fresh server per
leg, the pinned perf.py and c4_steady.py rows, `LOOM_PAIR` per pair, `--offset` continuing ABBA across looks, `--replay`
over recorded per-leg logs), a gate adapter (`qwen4_gate.py`: full50 routing gate and check_pkg as `LOOM_GATE`), a
stage script (`stage.sh`: a commit's pkg/ and scripts/ over ssh or through a lab CLI, weights linked, cached by commit),
`recipe.json` (a Linux box over boxjob as `default`, a Windows machine over cli as `windows`) and a README for writing
another project's.
**Shadow replay** (lib/shadow.ts, tools/submit-shadow.mjs): before a lane is switched to a recipe, the recipe's keep
rule is replayed over the lane's own past A/B results without running anything and compared with what the lane decided
by hand. Each `loom_note kind:lever` row names its evidence files; per-project converters (`--converters`, a module
exporting `converters`: `pairs(json, file)`, `gate(json, file)`, `related(file)`; the qwen4 ones are in
templates/recipes/qwen4/shadow-converters.mjs) turn a file into pairs or a gate result; the verdict is loom_submit's own
(lib/submitverdict.ts judgeLook at the last look: every primary metric resolved better, no confident regression beyond
`maxRegressPct`, required gates; a metric set without the recipe's primaries is judged on all its own metrics; past
files declare no metric direction, so names the trial runner reads as lower-is-better count as such). The report counts agreement under that rule,
under decide() alone and under the lanes' rule of thumb (every pair up), and lists every disagreement and every lever the
rule would have left inconclusive, with its numbers.
Autonomous release (`autoRelease`, default off; lib/autorelease.ts, ticked every 30 s by the worker's session process,
never while paused): when the champion changes and the policy allows (minHours since the last dev release, or a primary
metric up minGainPct), the harness runs the finish stages on the champion's exact package (job autorelease-finish), then
`loom-pi release <target>` (job autorelease-release), then writes devtest's job file (`devtest.inbox/<sha>.md`: sha, main
baseline, changes since the previous release, evidence) and pings `devtest.pane` (never over a draft). Failures raise
`release-failed`; an environmental one is retried once; attempts are counted per champion package, so nothing loops.
Finish and release rows record the package; a release refuses a finish made on another build of the champion.
`loom-pi release` with `releaseTree.enabled` runs `commands.release` in a detached git worktree of the workspace at the
champion's commit (`{tree}`), with `releaseTree.copy` (the prepared, gitignored pub/ and gates evidence) copied in, and
removes it after: other agents' edits in the shared tree no longer block the push tool's clean-tree check.
`loom_finish` runs in the background (`jobs.asyncFinish`, default on; scripts/finish-run.mjs as job `loom-finish`): it
freezes the champion (label and package, held in `pkgsInUse` meanwhile), returns at once, and the job's end wakes the
worker with the summary. A finish stage that needs a running server (the loom-benchmark gates.sh) runs through scripts/loom/serve_run.py under
`loom-pi gpu run local --priority quality --timing`: it serves `{pkg}` with the trial runner's flags on a free port,
passes the URL as `@URL@`, returns the command's exit code, and always stops its own server, including the copy gates.sh
restarts on that port.
The card step (scripts/loom/card_inputs.py): `commands.finish.card-evidence` runs `card_inputs.py {pkg} --workspace --prev-info --info-out --evidence-out` (the newest `card/bench_*` whose ev_perf.json recorded the package's card_lib.programs_sha256, `card/pub_candidate/info.json` only when its Loom values are all of those programs; without a bench the previous card's values of other programs stay marked † and what the card cannot mark is dropped, llama.cpp rows untouched), builds with `--from-info` the labelled info and `--evidence` the finish gates plus the bench's files, then `card_inputs.py {pkg} --check info.json` fails the stage on a Loom value of other programs the card does not mark.
A trial's env merges onto the champion's (lib/envmerge.ts): `loom_try` env names only what the trial changes, `null`
removes a champion knob on purpose. The champion record keeps the env its package was built with (else its ledger
row's); the frozen trial, its ledger row (`envDiff`) and the submission reply carry the trial's own knob change, and a
trial rebased onto a newer champion is rebuilt on that champion's knobs plus its own change.
The stack (lib/stack.ts) groups parked changes by metric: estimates on different metrics never add up, and each group
triggers at `stack.triggerMdes` times its own metric's MDE and carries its members' focus (else the focus whose
primaries hold the metric). The stack trial's env is the current champion's env plus each member's own knob change
(`envDiff`, else its env against its base champion's); a member equal to the champion is no clash. A stack result
found unfair later is voided (`op: "void"` in stack.jsonl), so its set may be tried again against that champion.
With a focus that names its primaries (`measure.focusPrimary`), the MDE gate (lib/levergoals.ts) judges only a
forecast on one of them (the idea's forecast or the trial's own `predict`); a forecast on another metric gates nothing.
`measure.varySeed: "nonExact"` (default off) runs pair i of a trial not declared exact at seed `measure.seedBase`+i,
both arms alike (env LOOM_PERF_SEED, honoured by scripts/loom/perf_decode.py), in the perf, confirm and guard stages, so
an acceptance change's CI covers seed variance; an A/A calibration then varies seeds the same way.
`measure.focusAnyWin` (default on): a focus trial wins when any focus primary resolved better (CI excludes 0 and
clears the floor) and none resolved worse; an unresolved other focus primary is named in the reason, not counted as a
loss, and the guards still run. Only a trial with no resolved win goes to the stack.
Every command the harness runs on this machine (build, perf, guards, gates, calibrate, finish, profile, microbench,
release) gets the configured venv first: `LOOM_VENV={venv}` and `{venv}/bin` prepended to the inherited PATH when it
starts (lib/platform.ts localEnv); box commands keep the box's own env lines. `loom-pi` sets the same two for the agent's
pi process, so its manual builds and profiles use its trials' SDK. With `trial.sdkPreflight` (default on) a local trial
is refused, with an infra event, when loom-compile on that PATH or $LOOM_VENV/bin/loom-serve belongs to an install with
a different hrx-loom than the configured venv (lib/sdkcheck.ts).
Agents in herdr (docs/terminal-mux.md): lib/mux.ts is the one place that types into, reads and drives panes (tmux `%N`
or herdr pane id, `w5:pA` included, or agent name); `ping` reports an agent mid-turn as busy, not as an error. `loom-pi
pane new` (lib/herdrlaunch.ts) starts pi on the workspace's `piModel` and `thinking` (refused with no model), in the
caller's herdr workspace, Claude with its folder pre-trusted and its own session id, and records every agent in
`~/.cache/loom-harness/agents.json` (lib/agents.ts). `pane list|close|rename|move|keys|answer|relaunch|restore` work
from that registry and herdr's `agent.list`, reconciled on every read; relaunch and restore never start a live agent
twice and name an unnamed one again instead. Overseers' cheat sheet: claude/skills/loom-overseer/SKILL.md.
Overseer state (lib/overseerstate.ts, templates/overseer/): a Claude Code overseer keeps OVERSEER_STATE.md (user rules,
goals, lanes, decisions, open questions, merge state, machines, one-off next checks; template
templates/overseer/OVERSEER_STATE.md). A SessionStart hook with matcher `compact|resume` (Claude Code's sources:
startup, resume, clear, compact, fork; a hook's stdout enters the context) prints each file of `$LOOM_OVERSEER_STATE`
(colon-separated), else the folder's OVERSEER.md and OVERSEER_STATE.md. `loom-pi overseer install-hooks DIR [--state
FILE]...` prints the fragment for DIR/.claude/settings.json and, when that file exists, the merged result (an earlier
harness hook replaced, everything else kept); it writes nothing. Snippet: templates/overseer/claude-hooks.json.
`loom-pi pane new --kind claude` puts `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (lib/herdrlaunch.ts claudeEnv; `--compact-window`,
else `claudeAgent.autoCompactWindow` of the folder's loom-distro.json when it has one, else 200000; 0 unset) and with
`--state FILE`... `LOOM_OVERSEER_STATE` into the agent's tab environment and its registry entry; relaunch/restore give
them again and add the default window to a Claude entry recorded without one. Claude Code 2.1.308 (read from its
binary): the variable is a token count (digits, or a k/M suffix), 100k to 1M (below: treated as 100k; above: warned
and ignored); it takes precedence over the `autoCompactWindow` setting and `/autocompact`; the window used is
min(model context window, value), and compaction fires at that window less a summary buffer
(`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` lowers it further). It needs no other variable; `DISABLE_AUTO_COMPACT` or
`DISABLE_COMPACT` would turn auto-compaction off.

## What the worker sees

- `loom_lead` with no arguments lists the candidates in ranked order; a lead locked by the own-ideas rule is shown
  without its id or title.
- A new top candidate whose expected gain is above `leads.bypassGainPct` (5%) is announced once and skips the
  own-ideas gate.
- `loom-pi status` shows the map (OPPORTUNITIES), the ranking (NEXT BY EXPECTED GAIN), calibration, the queue with
  time estimates and recent events.

## Configuration

```json
"ranker":      { "enabled": true, "everyH": 4, "minIntervalMin": 30, "maxCandidates": 25, "explore": 0.5 },
"opportunity": { "draftDepth": 3, "acceptanceGoal": 0.5 },
"supervise":   { "scoutEveryH": 6 },
"leads":       { "ownIdeasFirst": 2, "stuckAfter": 3, "bypassGainPct": 5 },
"research":    { "enabled": true, "maxSearches": 5 },
"scout":       { "lossless": true }
```
`trial.runnerLingerMin` (default 0): an idle trial runner waits that long for work instead of exiting on an empty queue,
and while several wait, the one idle longest takes the next trial (lib/runnerfair.ts; markers in .loom-distro/runners,
ignored after 15 s without a poll). Before it, every submission started all runners at once and the box with the slowest
preflight always found the queue empty: rig3 ran no trial from 16:00 to 22:30 UTC on 2026-11-25.
`trial.focusBoxes` (default {}), e.g. {"long": ["rig2", "rig3"]}: a trial with that focus runs only on the listed
machines; other runners leave it queued (takeNext accept filter), and the idle-longest placement yields only to a runner
that may run it. `loom_try` `box` ("local" or a box name) pins one trial, validated at submission against the enabled
boxes and the focus's list.
`loom-pi doctor` fails `box NAME paths` when a remote command template still names a path of this machine after the box's vars and pathMap (lib/box.ts unmappedLocalPaths; t93's scenarios ran the local {venv} on rig2).
`stack.dedupe` (default on): a measured change that contains two or more parked ones (a stack by hand) or is contained in one is not parked again; one that contains exactly one parked change supersedes it (lib/stack.ts stackRelation: Git.contains reverse-applies the patch, and the knob diff must hold too).
`measure.guardExtendPairs` (default 0): a guard still uncertain at guardMaxPairs with an estimate worse than half its margin is measured up to that many pairs before it is settled; guards near zero or positive still stop at guardMaxPairs.
`fastTrack` (default off; lib/fasttrack.ts): a clear win (a primary resolved better with its CI lower bound >=
max(minLowerPct 1, floorMult 3 x the box's floor), no resolved loss) stops perf at an interim look (99% at 3 pairs, 95%
from 6), is recorded as `fastTrack` on the ledger row and the champion with a `fast-track` event, is released without
waiting for autoRelease.minHours (focus primaries now count toward the release gain too), and its devtest job and ping
say FAST-TRACK. The finish (scripts/finish-run.mjs) now holds the local GPU lock at the new "release" priority (after
"trial", before "quality" maintenance). Confirm, guards, gate, scenarios, held-out and finish are unchanged.
Held-out rung (item 6 step 2): `scripts/loom/perf_decode.py --heldout FILE` decodes prompts never used for tuning and
prints ho{i}_tps, ho{i}_acc and ho_tps (geometric mean) only. A guard regime with `when: "acceptance"` runs for a trial
not declared exact or whose *_acc moved; `blind: true` reports pass/fail per metric with no numbers; `atLeastPct`
({"ho_tps": 0}) makes a fallen geometric mean fail. Config `hidden` (absolute paths) makes loom-guard refuse the
agent's read/grep/find/ls/edit/write tools and shell commands that reach them (lib/protect.ts hiddenHit).
`loom-pi release` writes the Hugging Face commit message (lib/hfmessage.ts; title gains chained per metric since the previous release; loom_try `summary` or, with `hfMessage.rewrite` set to a `provider/id` model, `"on"` (`piModel`) or `"sonnet"`, a checked plain rewrite of the mechanism; "X or newer" only for the current SDK) beside the release tree and passes it as `{message}` (hf_push_dev.py --message-file): a plain title with the best measured gain per metric since the previous release, then the kept changes (newest first, measured gains from the kept events, credits), gates with counts from the finish logs, self-consistency, context admission, the SDK the gates ran on and the GGUF pin, and whether the card perf section was re-measured; at most 2,000 characters.
`trial.spread` (default off; lib/spread.ts, lib/stages.ts): a trial's guard regimes fan out to idle runners on other
machines. The owner posts its most expensive guards as stage tasks (.loom-distro/stages), runs the cheap ones first,
reclaims a task nobody took, reruns here a task that errored elsewhere, and cancels the rest on the first failure
(runGuards stops between pairs). A runner with no trial for its machine takes a task it may run (focusBoxes/box,
current-SDK calibration, not its own) and measures that guard with its machine's commands, floors and the trial's env.
A guard measured elsewhere that sees the trial's decisive metric fall fails ("win not reproduced on X"). Perf never
spreads. loom_try `spread`: "auto" | "off" | n machines. Tasks of trials no longer in flight are removed at runner start.
Phase 2 (`trial.spread.gate`): at perf start the owner posts its gate as a stage task when an idle machine may run it; a runner runs it preemptibly (killed and requeued as soon as a trial for its machine is queued; killed and dropped when the trial stops, e.g. perf rejected it). At the gate stage the owner uses that run if it is back (the stage notes where it ran), waits for a running one (30 min at most), or runs the gate itself; the infrastructure check and every verdict rule are unchanged.
Phase 3: `loom-pi status` and the dashboard list each trial's stage tasks ("stage tasks of t96: c4 queued, long@rig3 12 min"; a claim records the runner's machine and start), and a stage task the owner stops waiting for (a guard past maxWaitMin after its own guards, a speculative gate past 30 min) raises a `stalled` event before the owner runs it itself.
`measure.tradeoff` ({ratio, maxLossPct}; unset by default): a resolved primary win is better despite resolved losses when every loss is under maxLossPct and the best gain is at least ratio x the worst loss (lib/measure.ts decide); the reason reads "trade: X for Y", the ledger row carries `trade`, the champion commit and the HF release notes list the loss (and the chained title counts it), and a trade is never fast-tracked. The gate, every guard, the held-out rung and the tripwire still apply.
The box preflight also verifies the workspace inputs of the box's commands (lib/boxpreflight.ts verifyBoxInputs): one sha256sum there per file, compared with this machine's, a mismatch shipped again and checked once more; a persistent mismatch fails the preflight (infra event).
Reloads never happen while the harness compacts or within 60 s of a compaction (the 18:19 crash). pi reloads only between runs (it refuses while the agent streams); the harness never asks the agent to end a run for a reload.
Attribution (lib/attribution.ts): loom_try `credits` [{url, author, ref, license, date}] are recorded on the trial
(merged with a lead's), go into the champion commit as "Technique from ...", and on each champion change the harness
merges its section (kept trials with credits whose sources the curated table does not name yet) into an existing
CREDITS.md between markers, leaving the rest byte for byte. A trial whose text or new comments mention outside work
(a URL, arXiv, #number, a known engine) without credits gets a note asking for them; never a refusal.
Future idea (parked, 2026-11-26): a pi change allowing a reload at a turn boundary with no tool running, so a pending
reload need not wait for the agent's run to end (pi 1.5.0 refuses reload while streaming).
`jobs.defaultWaitS` (default 120): job_status with a name and no wait waits for the job; any wait returns at once (at most every 10 min) with "X idle, nothing queued: submit before waiting" while a machine is idle with nothing queued for it or fewer trials are in flight than machines. loom_status returns its previous snapshot, marked unchanged, when nothing it reads changed within 60 s (lib/status.ts statusFingerprint).
Mail between agents (phase 1; lib/mail.ts, extensions/mail.ts, `loom-pi mail send|inbox|status|ack`): one mailbox per
role under ~/.cache/loom-mail (LOOM_MAIL_ROOT); a message is an immutable file its sender writes, its recipient writes
the receipts (delivered, read). A pi session with LOOM_MAIL_ROLE gets its mail as messages (urgent: steer at the next
turn boundary; else followUp), never through its editor; one-shot (print) sessions and sessions without a role do
nothing. A role listed in roles.json with a workspace (neon) gets mail through that workspace's inbox (loom-pi tell).
Mail carries no authority.
`autoRelease.holdWhileTesting` (default false): release only after no trial or stage task has been running or queued for 10 continuous minutes, then the current champion once after its full finish (minHours/minGainPct do not apply). The session tick reads loom-distro.json fresh, so an autoRelease change applies without a reload.
GPU locks are re-entrant for the holder's children: acquire() records the lock it took in LOOM_GPU_LOCK_HELD ("gpu=id"), and a nested acquire of the same GPU while that holder record exists takes it as its own (no queueing behind its parent; the 01:45 finish deadlock: finish-run held local, its gates-full wrapped itself in loom-pi gpu run local).
`locks.root` (default: the state directory): where the locks shared between workspaces on one machine live (GPU locks, box holds, the CPU lock, measuring markers; lib/lockroot.ts). A second workspace points it at the first one's state directory, so both share every lock with no migration. Run markers are `<ws>:<trial>-<pid>`: another workspace's servers are never ours (preflight, guard, pause); the root's owner also owns older unprefixed markers. The guard's quiet check honours another workspace measuring on this machine.
`loom-pi init [DIR] --from TEMPLATE_WS --package PKG` (lib/initws.ts): a second workspace's starter loom-distro.json: generic sections from the template, boxes remapped to the new workspace's subtree, locks.root shared with the template, model from the package (name, draft depth), autoRelease off (holdWhileTesting), focusBoxes empty; the template's model-specific commands go under TODO, and the command prints what to fill in. An existing loom-distro.json is never overwritten (loom-distro.starter.json beside it).
`measure.approvedTrades` ([{name, env, gains, losses}]; unset by default; user decision 2026-11-28, qwen36 q11): a trade the user approved for one knob, not a general relaxation. A trial whose env diff sets a knob matching `env` is better when every `gains` metric resolved better by at least its percent and every resolved loss on a `losses` metric is at most its percent; any other resolved loss goes through measure.tradeoff as usual (none without it); guards keep their margins except the `losses` metrics, which get the larger of the margin and the bound (lib/trial.ts approvedTradeCfg, lib/measure.ts decide, lib/guards.ts). The verdict names the trade.
`closedDoors` ({enabled, file, share}; off by default; user request 2026-11-28, lib/closeddoors.ts): automatic shared closed-door lever log (process fix, never blocks). Every concluded rejected/worse/noise trial appends a one-line JSON record (lever, knobs, kernels, newKernels, families, result with CI, trial id, workspace) to `.loom-distro/closed-doors.jsonl`; sibling workspaces in `share` are also read (filtered to matching families when kits differ). Surfaced in the post-compaction resume message (`afterCompaction` + `buildSummary`), `loom_status` / `NEXT BY EXPECTED GAIN` (prior trial ids tagged on matching ideas/leads), and `loom_try` preflight/result output as an informational "prior attempts" list. `scripts/seed-closed-doors.mjs` seeds logs from existing ledgers idempotently. With `closedDoors.conditions` (off by default) each new door also records what was held fixed when it closed (`held`: the hrx-loom version and the champion's knobs with the same name or prefix as the trial's own), and every listing tags it `[re-openable: SDK 0.2.0 -> 0.3.0, MOE_R 2 -> 4]` once those differ from today's: a negative result holds only under the conditions it was measured in (from KernelForge's measured-negatives list in AMD-AGI/Hyperloom, MIT).
Closed doors from lever notes (`closedDoors.notes`, on by default and independent of `enabled`; lib/levernotes.ts): since 11-30 lanes conclude levers with `loom_note kind:"lever"`, not loom_try, so the log above stayed empty and REJECTED.md was kept by hand while 19% of rejects were re-tried. A lever note with outcome rejected now appends a door to the same log (`closedDoors.file`, so a project's lanes can point at one shared file, or read each other through `share`): its family keys, the stage it died at (`stage`, else "killed/closed/rejected at ..." or the deepest rung the text names), the first signed effect with its CI, the target's %-of-roof, its HELD-FIXED / NEGATIVES / DISPROOF lines, and with `conditions` what was held fixed. Family: each kernel the note cites as `@name` reduced to a stem (its first three tokens that are not shape or variant parameters such as le16, m16, 8w, q4k, f16, v2: `@hc_fused_cdu_le16` and `@q6_hc_fused_cdu_le4` are both `hc_fused_cdu`; with fewer than two such tokens the leading raw tokens, `q4_s4_gate`), plus the lever name's first two non-parameter tokens (`hc_down_ss_m16_g4_8w` -> `hc_down`). Two levers are one family when they have the same name, share a stem (equal stems only: a two-token stem such as `flash_next` would absorb every longer kernel), or name no kernel and share the prefix. A lever note with outcome open, an idea, or a non-keep whose family matches a door gets the door back ("what differs this time?"); the `mechanism` parameter answers it and is kept on the row. Advice, never a refusal (user decision 2026-11-30). `scripts/seed-closed-doors.mjs [--rejected REJECTED.md] WS` also imports past rejected lever notes and a REJECTED.md (one door per `##`/`###` section), idempotently.
Roof check (`leverRules.roofHeadroomPct`, default 15, 0 off; lib/levernotes.ts roofFor): 47 rejects were no-ops at the ceiling, and kernels at 91.8-101.5% of their roof were rebuilt before anyone looked. A lever or idea on a kernel takes its current %-of-roof from `roofPct` when the note cites it, else the newest `loom_note kind ceiling` of the same kernel family, else the champion's latest profile family that holds the kernel; the figure is recorded on the row (`roofPct`) and on its closed door. A proposal (lever outcome open, an idea, a `loom_implement` brief, before the build) with less headroom than the bar gets a warning (say what the roof does not bound, or pick a target with headroom); a lever or idea with no figure is asked for one (not the implementer brief). Advice, never a block.
Streak and family rules for lever notes (`leverRules.streak` default 4, `familyRejects` default 3 within `familyWindowH` 24 h; 0 turns each off; lib/levernotes.ts ruleState): `rules.streak` (lib/streak.ts, same cause repeated) and `rules.diversify` (lib/diversify.ts) read loom_try trial rows only, so with lanes on loom_note they never fired, and lanes ran 12-15 non-keeps over 35-37 h. Here the lane's own lever conclusions count (newest row per lever name; open levers neither extend nor end a run; a keep ends it), and families count across the shared door log. A non-keep that puts a rule in force says so in its result; then a proposal (open lever, idea, loom_implement brief) of the same source class on a family the streak already hit, or in a family with `familyRejects` rejects in the window, is asked to come from another family or source class (spec-decode, reference port, algorithmic vs kernel micro-opt; from the lever name when it names a kernel, else its text; `source` overrides) or to carry a one-paragraph `mechanism`, which the row keeps. Soft and overridable (the paragraph is the reason); never a refusal. `loom-pi status` shows the lane's lever health under PROGRESS: kept of concluded, the current non-keep streak, and the champion-curve AUC over `leverRules.aucWindowH` (48 h): the cumulative kept gain (`gainPct` on the keep's note, else the first "+X%" in its reason, a rough figure) integrated over the window and divided by it, so early gains that stay count more and a lane with no keep in the window reads 0.
Recipe memory (`recipes` {enabled, file}; on by default, file `~/.cache/loom-kb/recipes.jsonl`, never written under LOOM_DISTRO_TEST unless set; lib/recipes.ts): 8+ overseer interventions only pointed a lane at a sibling project's win. A kept lever note appends one line shared by every project: what (the note's first sentence), where (kernel stems), gain (`gainPct`, else the first "+X%"), conditions (its HELD-FIXED line), workspace, `$LOOM_MAIL_PROJECT`, model and model family (`qwen4`, `qwen3.8`). `loom_status` lists up to three recipes from other workspaces among its next ideas: the same kernel family as the lane's recent levers, ideas or hot spots first, then the same model family, newest first.

Exploit, diversify, escalate (`rules.diversify`, `rules.escalate`; both 0, off, by default; lib/diversify.ts): every
`diversify` concluded trials in a row without a keep (unmeasured, parked, awaiting and superseded trials neither count
nor end the run), the result says so, names the family most of them touched and the principles tried, and asks for a
materially different mechanism or another hot spot; from `escalate` on it asks for a companion from another model family
first. A note on the result, never a refusal (the same-cause streak rule is the one that refuses). From KernelForge's
search policy (AMD-AGI/Hyperloom, MIT).

Transfer check (`transferCheck`: {enabled, minPct: 90}; off by default; lib/transfer.ts): a trial whose lever names
"transfer from <sibling>/<trial>" (the auto-feed's sibling transfers do; an agent porting by hand can write it too) gets a
line comparing its measured gain per metric with the gain that sibling trial measured when it was kept (the geometric
mean of its paired rounds): "Transfer from qwen35/t91 reproduced dec_tps 80% (here +8.0%, there +10.0%)", and under
minPct a reminder that the gain did not fully carry over. A note only; the trial is decided by its own measurement. From
KernelForge's warm start, which adopts a past solution only when it reproduces 90% of its recorded speedup
(AMD-AGI/Hyperloom, MIT).

Option inventory (`options`: {enabled, scan}; off by default; lib/options.ts, `loom-pi options`): the loom-serve flags
this workspace leaves at their default, from `loom-serve --help=all` (run once per hrx-loom version with the venv on
PATH, cached in the state directory), minus the flags its commands, the scripts they run and the `scan` files name. Each
open flag wants a verdict, recorded with `loom-pi options verdict FLAG candidate|no_effect|default_already|
changes_workload|not_usable "why"` in .loom-distro/options.json with the SDK version; a verdict from another SDK reads
stale and open again. With `options.enabled`, loom_status carries one line while flags are open (from the cache only; it
never runs loom-serve). A list to work through, never a gate. From Hyperloom's option reviews (AMD-AGI/Hyperloom, MIT),
where a specialist records a verdict on every option the base launch leaves unset.

Both forms of `loom-pi init` also write the workspace's `.pi/settings.json` (merged into an existing one): every global `pi-cached-compaction` package pinned off with `"extensions": ["!**"]` (its summary would replace the harness's handoff, so the agent resumes nothing; qwen35 2026-11-26 05:50) and the mail extension. `loom-pi doctor` fails "compaction owner" when a global pi-cached-compaction is left on in the workspace (`compactionOwnerCheck`).
Lane extension isolation (`lane`: {globalExtensions, deny, allow}; lib/laneisolation.ts): a lane started with `loom-pi DIR` loads the harness and only those of the user's global pi packages (~/.pi/agent/settings.json "packages") that cannot stall or override it. Default `"deny-interactive"` with deny `["pi-cached-compaction", "pi-distro:extensions/memory.ts"]` (an entry is "PKG" or "PKG:path/in/package"; PKG the npm name or the local package's folder name; a `deny` given replaces the list, `allow` takes entries back out): before every start the launcher merges one `{"source", "autoload": false, "extensions": [...]}` entry per denied package into the workspace's `.pi/settings.json`, pi's own delta filter over the user's entry (the user's filters for that package stay), and records the entries it wrote in `.loom-distro/lane-pi-settings.json`; it never changes an entry it did not write (a package someone else already filters there is left as it is), and other keys stay. `"all"` removes the harness's entries again; `"none"` starts pi with `-ne` (no discovered, configured or built-in extension) plus `-e` for each `allow` path. Why: pi-distro's memory capture asked "Remember this (shared with Claude Code)?" in a select dialog after settled turns and froze lanes 23 times in 16 workspaces (2026-12-01..10) until an overseer sent keys; pi-cached-compaction replaced the harness's handoff (120 incident events). The settings file belongs to the workspace, so a plain `pi` someone starts in a lane directory gets the same filter; sessions elsewhere are unaffected. `loom-pi doctor` warns "lane extensions" when a lane would still load a known compaction or interactive-dialog extension (lib/laneisolation.ts KNOWN_CONFLICTS: "all", an `allow` entry, or someone's project entry that leaves it on), and the launcher prints the same warning at start.
Foreign dialogs (`dismissDialogs`: {enabled, afterS, rules: [{match, answer}]}; default on, 20 s, pi-distro's memory capture -> "No"; lib/dialogs.ts, extensions/dialogs.ts): every extension reads the same ctx.ui object, so the harness wraps its select and confirm in place (again after each session start, run and turn, in case pi replaced it). A dialog whose title matches a rule's regular expression is closed through its AbortSignal after afterS and answered with the rule's answer (a select's option, a confirm's boolean), with one `incident` event; a person's answer before then stands. A pattern matching every title is refused, a select rule whose answer is not one of the options does nothing, and the harness's own questions go through loom_ask_user, never a dialog. afterS is under supervise.dialogAfterS (30), so an answered dialog never raises the "waiting on a dialog" question.
Memory admission for local jobs (`jobs.admission`: {enabled, minMemAvailableGiB 16, maxTmpUsedPct 50, pruneTmpH 24, tmpDir "/tmp"}; default on; lib/admission.ts): before a local `job_start` (not box jobs) the harness reads MemAvailable from /proc/meminfo and the fill of the RAM-backed tmpDir; under either limit the job is refused with the user's five biggest entries in tmpDir (du -sxk) and one `infra` event (at most every 10 min). At most hourly it also removes the entries of the workspace's own `.loom-distro/tmp` (the lanes' TMPDIR) in which nothing changed for pruneTmpH hours; /tmp itself is never cleaned. Unreadable sources never refuse. Why: on 2026-12-08 40 GB of stale agent scratch in tmpfs /tmp (/tmp/dev36_shoot 16 GB, ...) left no room, systemd-oomd killed the terminal scope, and herdr with every agent of three projects went with it.
The lease keeper (`loom-pi lease keep [--once] [--every MIN] [--project NAME] | install`; lib/leases.ts,
templates/systemd/loom-lease-keeper.*): with the `leases` commands of the workspace it runs in (`list` prints the
leases held, `MACHINE EXPIRES` per line, ISO, UTC without a zone, or a JSON array of {machine, expires}, or any format
`listPattern` reads with named groups machine and expires; `extend` takes {machine} and {hours}), it extends each lease
on a fleet machine with less than `marginMin` (45) left by `extendHours` (2). Fleet machines: `gpuLocks.lockOnly`,
`leases.machines` and every lock name held or waited for, over this workspace and the registered loom-pi lanes (and
their tracks; `--project` narrows them). A lease machine matches a fleet name when equal or ending in it after a
separator (`rack1-box-a` is `box-a`). It never takes, releases or extends a lease that has run out; with nothing
configured it runs no command. `--once` exits 1 when a list or extend failed (the journal shows it); `install` prints
the systemd --user timer commands (every 10 min) and runs nothing.

The fleet watchdog (`loom-pi watchdog [--once] [--restart] [--every S] | install`; scripts/watchdog.mjs, lib/watchdog.ts, templates/systemd/): from outside herdr, it reads the agent registry (~/.cache/loom-harness/agents.json: name, kind, project, dir, args; absent means nothing registered) and herdr's agent.list and pane.list over the socket, and reports herdr's server down, a registered agent missing, and a lane whose pi exited in its still-open pane. Each problem is reported once until it clears (memo ~/.cache/loom-harness/watchdog.json): an incident event in the lane's workspace (herdr down: in every registered lane's) and a ping to `<project>-overseer` (best effort; never when herdr is down or the overseer is the one missing). `--restart` starts a dead lane (kind loom-pi) again with its registered arguments and `--continue`, in its open pane or a new tab of its project's workspace, at most 3 times an hour per lane; overseers are only reported. `install` prints the systemd --user commands (the timer every 2 min, herdr's server in its own unit with OOMScoreAdjust=-500) and runs nothing.
Config inheritance (`"extends": "../loom-distro.json"`; lib/config.ts readConfigRaw): a workspace's loom-distro.json may name another one, a path relative to the file that names it; the parent's keys merge under the child's, object by object, the nearer file winning and arrays replaced whole (a lane's `boxes` replaces the project's list). Chains are allowed; a cycle or a missing or unreadable parent is refused with the chain named (loadConfig and the launcher throw instead of falling back to defaults). So a project keeps piModel, thinking, compaction, locks, boxes and the rest in one file and a new lane starts with them (A5: compaction thresholds, default models and HF pushes drifted across new lanes, 2026-12-07..09). Relative paths in an inherited file resolve from the workspace that loads it, so a shared `locks.root` belongs in the parent as an absolute or `~` path. The fresh re-reads of `boxes` and `trial.localTimed` (lib/runnerfair.ts, lib/pause.ts) follow the chain too.
`loom-pi box-setup [BOX...]` (lib/boxsetup.ts): this workspace's subtree on the boxes: creates the mapped workspace dir, ships and verifies the inputs of the box's commands, and checks that the model files cfg.json names (*.gguf) exist at their mapped paths, printing the rsync for missing ones (it does not copy models itself).
`gpuShare` (default 1): a workspace's weight in the shared GPU queues: among waiters of the same priority the longer weighted wait goes first (equal weights: first come, first served); lock records and status show the workspace.
`agent.name` (default Neon): the agent's name in its system prompt (prompts/system.md {agentName}), so two workspaces' agents can be told apart.
`autoRelease.main` ({enabled, box, minGainPct, pairs, selfConsistency}; off): after a dev release the tick starts job automain (scripts/main-promote.mjs) once per dev sha: the finish's full gates, self-consistency on the box, a perf A/B against the current main package (fetched by sha with loom-fetch) on the same box; evidence bench/main/<dev_sha>/evidence.json (loom-main-evidence/1, lib/mainpromote.ts) + .sha256; PROMOTE runs commands.release.main ({evidence}, {devsha}, {mainsha}; hf_push_main.py) and emits promoted-main, HOLD emits promote-main-failed with reasons.
`autoRelease.main.standIn` ({mainSha, pkg, label}; off; user decision 2026-11-28, qwen36): while Hugging Face main is still the commit mainSha (a package no available SDK can serve), the perf A/B measures the package at pkg in its place; the evidence (`perf_vs_main.baseline.stand_in`), the main message and its title ("than the original main") name it. Once main moves it no longer applies; the first promotion still needs a resolved gain and every gate.

`gpu.reapGateOrphans` (off): before preflight calls a GPU process "not ours", a loom-serve that a dead self-consistency gate left behind is stopped by pid (SIGTERM, SIGKILL after 15 s) and recorded as an incident event (lib/gpu.ts gateOrphans: its deployment file is in a gate_sc_* temp dir, it was reparented to init or a systemd subreaper, and its cwd is this workspace). 2026-11-28: a preempted gate task left one running 47 min and blocked the local GPU.

Process tags (lib/proctag.ts): every job (JobStore), timed command (exec.ts with timeoutMs) and box command (box-exec's
remote script) runs with LOOM_PROC_TAGS carrying its own tag, which every descendant inherits, including servers started
in a new session (setsid, start_new_session) that a process-group kill cannot reach. Stopping the job, a timeout, or a
closed box connection (spread preemption, a stopped runner) kills the group and then every process still carrying the
tag (SIGTERM, then SIGKILL). The box preflight fails when a model server (trial.foreignServers, default
"loom-serve|llama-server"; "" off) runs on the box while its GPU lock has no holder, naming pids, parents and GTT in use
(rig3 2026-11-26: two orphaned qwen35 gate servers held ~84 GB GTT).


autoRelease's finish on a box (`autoRelease.finishBoxes`: boxes, afterMin default 20, stages; lib/finishbox.ts): the
finish waits for the local GPU as before, but once it has waited afterMin and a listed box is free (no holder, no
waiters, no foreign model server) it takes that box's lock at release priority instead; each stage named in `stages`
runs there through box-exec (its value is that stage's box command, filled with the box's {python} {venv} {skills}) and
the box's {finishdir} is copied back (lib/status.ts runOnBox; stages-sdk.json records `<stage>.machine`); the other
stages (card-evidence) run here. Model weights (.gguf, .safetensors) are never shipped with a box command (box-setup's).

Release the newest finished champion (`autoRelease.releaseFinished`, off by default, not with holdWhileTesting): while
the current champion has no passing finish (its finish waits or runs), the tick releases the newest champion whose finish
passed since the last dev release (lib/autorelease.ts finishedCandidate) when it was kept after that release, the release
policy allows it (minHours or minGainPct), its package is still in pkgs/ and clean, and the package's programs_sha256
equals its finish's record ({finishdir}/card_inputs.json). `loom-pi release dev --label L --pkg P` publishes exactly that:
the release tree at its "champion L:" commit, refused unless the card copied from pub/ has the same programs (a later
finish rewrites pub/). Once per package; the next tick goes on with the newer champion.

Gate scratch files never published: loom-benchmark's spec gate (spec_check.py) writes model_target.json and
model_depth{D}.json into the package it tests, and the card step's publish_package prepare copied them into pub/ (both
models' dev branches carried them). hf_shadow.py --skip-gate-files leaves them out of what prepare sees, and a release
whose card still holds them is refused (`releaseTree.refuseGateFiles`, default on; lib/release.ts GATE_FILES).

Superseded wins re-measured at once (`trial.supersededRequeue: {enabled, max}`, off by default; lib/supersede.ts): a
trial measured better than its champion but superseded (another runner kept a champion while it measured) gets its own
change applied onto the new champion (git applyChanges), its env rebuilt on the new champion's knobs plus its own diff,
and is queued as a new trial at the front (QueueItem.front; takeNext serves front items first), marked as a re-run (no
near-duplicate check), at most `max` times per change. qwen35's GDN_FOLD (+5-6% decode) lost 3 such races (t36, t46, t57).

Changes that need the user (`quality.needsUser`: rules {name, reason, kernels?, env?, text?}; lib/needsuser.ts): a
winning trial whose new kernels (launched by the candidate, not the champion), its own knobs (env differing from the
champion's, set to an enabled value: not ""/0/off/no/false) or its text match a rule is not kept: it waits for `loom-pi approve`/`decline` (status awaiting,
pendingApproval kind "needs-user") with its measurements; approved, it is kept as a plain "better". The lint's twin rule
compares the declared twin kernels' own math, so a change that routes work to new kernels (qwen35 t68: WY-chunked GDN
prefill for t>=512 in g_gdn_fa/fb) passed it and was kept until demoted by hand.

Taking a registration back out (lib/cleanchoices.ts unregisterChoices): makeClean records what register_choices.py did
(kb-rules/<trial>.json: the node, the evidence, each key's previous value). `loom-pi decline` and `loom-pi unregister
TRIAL` (for a demotion) restore each key to its previous value or remove it, and drop the trial's evidence; without a
record only rules whose sole evidence is that trial go. qwen35's demoted t68 left "prefill.gdn.fused2: true" behind, and
every later build without GDN_FUSED2 took the WY prefill pair.

A superseded requeue (lib/supersede.ts) is built from the new champion plus the trial's own change, so it lists nothing
in flight (`flying: []`) and names the trial it re-measures (`Frozen.of`), which staleness and the rebase never treat as
a not-kept neighbour: qwen35 t99 listed t92 (verdict superseded) in flight, dropped t92's change as "not kept", and
measured t91 against itself.

A box trial cut short by its ssh connection (`trial.boxRetry`, off by default; lib/boxretry.ts: the ssh client's own
messages, never a model server's "Connection reset by peer") is unmeasured, not failed, and its frozen source is queued
again at the front as a new trial (a re-run; at most `max`, default 2, per change); the box's runner takes nothing until
the box answers ssh (`waitMin`, default 10, then one infra event). qwen35 t110 lost perf on rig2 to "Connection closed
by 192.0.2.30 port 22" and waited for the agent.

A release's title chain and change list (lib/hfmessage.ts releaseChanges) skip kept trials the champion does not
contain (droppedTrials: its first-parent "champion tN:" history replayed; "champion tP: restored" drops what came after
tP, a git revert drops its trial, and a champion commit neither on nor after that history is dropped): qwen35 dev
721983b8 (t70) was titled with the demoted t68's prefill gains. A correction to a published release goes in
.loom-distro/release/corrections-<target>.md, printed under "Corrections:" in the next release of that target and removed
once it is pushed.

The strict quality gate (`quality.numericGate`, off by default; lib/numericgate.ts, scripts/loom/numeric_gate.py,
docs/numeric-gate.md) runs at dev -> main promotion, not per trial: autoRelease.main batches (`batch`: N dev releases
or H hours since the last main), and scripts/main-promote.mjs checks the dev head against the exact build of its own tree
and the current main (op NMSE, decode bitwise, split invariance, all-position corpus logits, greedy and agent fixtures,
GSM8K and long context) in GPU blocks of at most 15 minutes, with its cost. A failure bisects the dev releases since the
last main to the first failing one, holds main and opens a revert-or-fix item. Thresholds are constants (tighten only).
