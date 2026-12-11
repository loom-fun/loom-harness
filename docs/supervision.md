# Supervision: running the optimization loop without a human watching the pane

Status: built 2026-11-23. Source: two Claude Code sessions that supervised the Inkling-2 pi session ("Neon") through
tmux, 2026-11-20 to 11-23. In about three hours of the second one: about 40 messages typed into Neon's pane, 60 pane
reads, two cron watchers polling every 10 minutes.

## What the supervisor did, and where it lives now

| Job | How the supervisor did it | In the harness |
|---|---|---|
| Queue the user's work, in order | follow-ups typed into the pane, until they contradicted each other; then `QUEUE.md` as "the single source of truth" | **work queue**: `loom-pi queue add`, `loom_queue` for the agent; in every compaction summary |
| Deliver a message to a running agent | tmux `send-keys`, Alt+Enter vs Enter, clearing the input box with 40 backspaces; one message sat unread through a 15-minute bench | **inbox**: `loom-pi tell [--now / --after / --wake]`, delivered as a steer or follow-up |
| Standing rules added mid-run (seeded T=1.0 sweeps, low-level hrx ops, commit after each change) | appended to a hand-kept AGENTS.md, then a steer | `loom-pi tell --rule`: steered in at once, then in the system prompt of every run (a restarted session's too) and in every compaction summary |
| Keep it going | "Continue with the next open item in QUEUE.md" whenever it stopped without a question | **auto-continue** at the end of a run with open queue items; stops after two runs without progress |
| Escalate, don't answer | BLOCKED lines summarized to the user | `loom_ask_user` (and a run that ends in a question) stops auto-continue and raises an event |
| Wake on news, not on a timer | first a 10-minute cron reading the pane, then an `events.log` the agent echoed into, watched with inotify | **events**, written by the harness from what it observes: `loom-pi events --wait` |
| Liveness ("on this bench for 15 min, is it on track?") | read the pane | **watchdog**: a tool call or trial far past its typical time raises `stalled` / `long-tool`; a blocking dialog in the pane (an extension's confirm or select) unanswered for 30 s raises `question` |
| New work for an agent that finished | typed into the pane | adding a queue item wakes an agent that is idle because it finished (not one waiting on the user) |
| Catch a bundled change or a leak into an untouched path (Lever 1a: q1 got 24-28% slower though the lever was meant for q4) | read the numbers and reasoned | **side effects** in `loom_try`: per-kernel shifts against the champion; kernels outside the declared ones, or some faster and some slower |
| Compaction at checkpoints (`/reload`, `/compact Keep: ...`) | watcher cron | already built: checkpoint, ledger-built summary, compact before a long wait |
| Research to feed in | leads files, queue items | scouts; now also started on a plateau or when the hot kernel changes |
| Release (READY-FOR-DEV-PUSH, push dev, promote main only with a devtest verdict and the user's OK) | by hand | `ready-for-release` event when `loom_finish` passes; `loom-pi release dev|main` runs the configured command, main only with `--approved` |
| Judgment calls on progress | the supervisor's own reading | **overseer** (optional, off by default): a companion model woken by events, which may steer with evidence, start scouts, or tell the user; never edits code, never answers the user's questions, never publishes |

## Design rules

- Deterministic first. Everything above except the overseer is plain code: the agent's own model does the work and
  the harness only moves messages, keeps state and raises events.
- Events come from the harness's observations (a run ended in a question, a trial was kept, a tool has run three
  times its usual time), never from the agent remembering to echo a line.
- A lane that cannot go on calls `loom_block` (lib/block.ts) instead of writing "awaiting approval" in a note: on
  approval it is raised like `loom_ask_user`; on halt the box's HALT is checked once a minute and its clearing wakes
  the lane; on lane the other lane's next message wakes it. No nudges while blocked; any wake-up ends the block;
  `loom-pi digest` shows it. In the qwen38dual lanes 95 idle stretches (78 h) ended only when someone typed into the
  pane.
- A block is raised once, as a quiet `blocked` event (approval: a `question`), not on every call. A re-block after a
  wake-up with no progress in between (no edit, trial, note or queue change) is the same block: it keeps its first
  time and text (blocked-last.json holds the block a wake-up ended). One lane re-blocked 529 times in 89 h, each call a
  `stalled` event (2,400 of 2,543 since 11-30), so `stalled` meant nothing. `stalled` is now for real stalls, and for a
  block older than `supervise.blockStaleMin` (30 min), raised once per block.
- A lane waiting on another names what it waits for: `loom_block on:"lane" from:"native" artifact:"job:gate-63"`
  (or `commit:SHA`, `file:PATH-OR-GLOB`; lib/lanewait.ts). Every 30 s the supervisor looks in the awaited lane's
  workspace (a track, a configured sibling, a role's inbox workspace, or a lane directory beside this one), then its
  own and its tracks': a job of that name that ended after the block began, a commit either repository has, a file or
  glob match written after the block began. When it lands the block ends and the lane is woken with where it landed.
  Mail from the awaited lane still wakes it as before. The acknowledgement of any block but an approval suggests
  work for the wait: an open queue item, else the next backlog item (never park, below), taken into the queue once
  per block. Blocked on another lane was 42.6 lane-hours (q6-hc 17 h on qwen4-q6).
- Loops (lib/stuck.ts, after OpenHands' stuck_detector, `supervise.stuck`, on by default): the same call failing with
  the same error 3 times in a row (numbers in the error masked), the same look (read, status, log tail; not a
  job_status wait) 4 times in a row with nothing else done, or 3 loom_block calls within 10 min with nothing done in
  between. The agent gets one steer naming the loop and asking it to change approach; if the loop goes on, one
  `stalled`. A call that breaks the loop resets it.
- Lanes and mains talk with `loom_post` (lib/mail.ts post): a request, a result, a blocker or a fact, at most 1,500
  characters (detail goes in a file it names), to some roles or all. It arrives as mail; non-urgent mail rides on the
  addressee's next wake-up, like `--wake`. Every post is logged in the mail root's posts.jsonl:
  `node scripts/mail.mjs posts [ROLE]`. It replaces a shared HANDOFF.md, which in qwen38dual grew to 2.3 MB and 915
  entries, with 8-23% of each lane's generation spent on coordination.
- A known foreign dialog does not freeze a lane (`dismissDialogs`, extensions/dialogs.ts): a global extension's select
  or confirm whose title matches a rule gets the rule's safe answer after `afterS` (20 s, under `dialogAfterS`, so no
  question event) and one `incident` event. The default rule answers "No" to pi-distro's "Remember this (shared with
  Claude Code)?", which overseers had to dismiss with send-keys. Only listed dialogs; other dialogs still raise a
  question. Lanes also do not load that extension by default (`lane.globalExtensions`, docs/architecture.md).
- Only the user adds queue items and rules. The agent works the queue and parks extra ideas.
- The user's session (or any watcher) sleeps on `loom-pi events --wait` instead of polling a pane.
- An overseer on a schedule starts each check with `loom-pi digest --changed WORKSPACE...` (lib/digest.ts): one line
  per workspace (session, champion, queue item, trials, jobs, inbox) and the events since its last check, or "no
  changes in N workspaces", after which the check ends. Its memo is `~/.cache/loom-harness/digest.json` (`--memo`).
  Without `--changed` it shows everything and moves nothing. The Claude overseer's 5- and 10-minute checks were a
  quarter of its cache reads in the week of 2026-11-29, about 3.5 requests each at a ~540k context, mostly to learn
  that nothing had changed (docs/cost-analysis-2026-12.md). For lanes that run without the harness it has nothing to
  read; they still need `loom-pi pane state`.
- The digest also flags stalls, which a line without clock readings could not show (a job 38 min on a test, a tool
  call stuck 20 min, a lane 2 h blocked: humans caught these before the overseers did, 2026-12-07..10). A main's
  line includes its tracks' running jobs (`track/job`). Flags, each naming the threshold it crossed and never the
  elapsed time, so the line moves only when one is crossed (thresholds in `supervise.digest`, minutes, 0: off):
  `OVERDUE job NAME (>30m)` past max(2x the median of its earlier runs, `jobOverdueMin` 30); `STALE-BLOCK (>30m)`
  for a loom_block older than `supervise.blockStaleMin`; `idle, nothing running` once the agent has been idle
  `idleWakeMin` (2) with no job, trial, block or pause, then `IDLE-NO-WORK (>15m)` at `idleMin`; `STUCK-TOOL CALL
  (>15m)` for one tool call past `toolMin` (not job_status, a wait by design). Each steps up at 4x and 16x (30m, 2h,
  8h). The session's heartbeat (session.json) carries what they need: idle since when, the longest tool call, its
  pane.
- `digest --wait` therefore also wakes when a lane goes from working to idle with nothing running ("idle, nothing
  running", after `idleWakeMin`), and on a dialog in a lane's pane: where the live session's heartbeat names its pane
  (HERDR_PANE_ID or TMUX_PANE), the digest reads it with lib/mux.ts `paneStatus` and flags `DIALOG (the pane waits
  on a decision)` when it is blocked. A pane that cannot be read is skipped; lanes without a heartbeat are not read.
  This replaces the hand-written watch scripts overseers re-armed 167 times.
- Delivery never interrupts a tool call: `--now` arrives at the next turn boundary (pi's steer); the default waits for
  the run to end; `--after` waits until the current queue item is finished; `--wake` rides on the agent's next wake-up
  while it waits on a trial or job (at once if it is running or waiting on nothing, and after
  `supervise.wakeMaxHoldMin`, 120, in any case). Use `--wake` for notes and rules that can wait: waking an idle agent
  re-sends its whole context uncached, about $1 at Neon's ~350k, and one broadcast to every lane cost that per lane.
  Non-urgent mail (`loom-pi mail send` without `--urgent`) to an agent's inbox goes as `--wake`. Text typed into a pane
  (`loom-pi pane ping`, tmux) always wakes the agent.

## Never park (lib/neverpark.ts, `supervise.neverPark`)

A run that ends with no queue item, no job (its own or a track's), no trial and no block used to raise `idle` and
wait for someone: out-of-work idle was 58 of the 101 herdr-era idle hours, 483 of 1,393 nothing-pending final messages
were "standing by", and the overseer's next assignment was the largest cause of waking an idle lane (209). Now the
harness pulls the next goal itself, in order:

1. the project backlog (`backlog`, on): the workspace queue as before, then `backlogFile` (`BACKLOG.md` in the
   workspace; `"../BACKLOG.md"` for one shared by a project's lanes), written ahead of time by the user or an
   overseer. Open list lines (`- item`, `- [ ] item`; not `- [x]`), `@lane` first to name the lane that takes it. The
   item is claimed (a file per item in `.loom-backlog/` beside the backlog, created atomically, so two lanes never
   take the same one) and added to the lane's queue, where auto-continue and its "stopped twice without progress"
   guard apply as to any item;
2. the top hot spot of the latest profile (`hotspot`, on; lib/opportunity.ts, a kernel family or host overhead), once
   per champion and hot spot: a message, not a queue item;
3. a held-out re-measure of the champion (`remeasure`, off: it spends GPU time nobody asked for, on boxes where GPU
   time is the bottleneck), once per champion;
4. only then `idle`, for the overseer.

A goal that changed nothing (the progress mark did not move) is not followed by another: the next end raises `idle`
("the harness's last goal changed nothing"). `supervise.doneWhen` is a lane's finish line ("Done when", from the
Anthropic and Codex long-running agent guides): every goal message carries it, and a run whose last words have a
line `DONE: summary` raises `queue-empty` with the summary, once, and gets no more goals until the queue changes.
lib/autofeed.ts (`trial.autoFeed`) is the runner-side counterpart: trial candidates for an idle GPU.

## Tested end to end (2026-11-23)

A real pi session (DeepSeek V4.1 Flash) under `loom-pi` in a scratch workspace, driven only with `loom-pi queue`,
`tell` and `events --wait`, never by reading or typing into the pane except to decline one dialog:
- it worked q1 and q2, asked about q3 with `loom_ask_user` (event `question`, no auto-continue), took the answer from
  `loom-pi tell` and raised `queue-empty`;
- an item that told it to stop without finishing was continued by the harness and closed;
- found and fixed in this run: a session idle after finishing was not woken by new queue items; standing rules did
  not reach a restarted session (now in the system prompt); a blocking dialog from a user extension (a memory
  confirm) would have waited forever unseen (now an event);
- the overseer (Sonnet through the companion runner), woken by an injected `kept` event describing the Inkling
  lever 1a numbers, steered the agent to split the bundled change and find what slowed the untouched q1 path, and
  noticed the ledger had no such trial.

## Stall alarms (per-trial expectation)

A running trial is `stalled` when it has run `supervise.stallFactor` (2) times what a trial like it takes at its stage:
the recent ledger's p75 up to the end of perf while it is still there, of whole guarded trials once it reached the
guards, long-context trials (focus long or a `-long` lever) apart. Backstops whatever the expectation: no progress
update (the runner stamps each run) for `stallNoProgressMin` (30), or a run past `stallCeilingMin` (240). While a trial
waits for the GPU only the ceiling applies. The old single median (8-12 min) made every guarded trial a false stall.
