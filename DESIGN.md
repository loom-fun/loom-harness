# loom-distro: design

A pi package for Loom kernel porting and optimization. It layers on
[pi-distro](../pi-distro) (cost, memory, guard, subagents, cache) and adds only
what Loom work needs. Install it by adding `../../Projects/loom-distro` to
`packages` in `~/.pi/agent/settings.json`, next to pi-distro.

## Status and reconsideration (2026-11-23)

Read this first; the sections below are the original analysis and design, kept for the evidence.

**Size.** About 5,700 lines of code and 3,100 of tests (253 tests), in 33 commits. Every test uses fakes. **Nothing
has driven a real Loom build or benchmark yet.** That is the largest risk, and it bounds what any number below
means.

**What a re-review found and fixed**, each with a test that reproduces it:

| Problem | Consequence | Fix |
|---|---|---|
| Git operations covered the whole workspace | On `work/inkling2` (18 GB, 2,608 files, nothing ignored) `loom_try` would hash and commit the GGUFs and packages, and `loom_revert`'s `git clean` would delete every untracked artifact | All git operations take a `source` scope (`["kit"]`); they refuse when the scope holds a file over 8 MiB or more than 5,000 files; `init` sets `kit/` when present |
| Six fixed ABBA rounds per trial | 12 benchmark runs per `loom_try`, about 30 min at the session's 2.5 min per run | Sequential looks at 3, 6 and 10 pairs; stop at the first look that decides |
| Percentile bootstrap at small n | At 3 pairs it is roughly min..max of the ratios and called 3-of-3 positive significant (sign test p = 0.25) | Paired t-interval on log ratios, 99% at early looks |
| The harness runs configured commands the guard never sees | The Inkling `bench_fast.py` kills every loom-serve on the machine | `doctor` lints commands and the scripts they run; it also fails a command whose script is missing |
| The model and the benchmarks never overlapped | 5.3 h of generation and 8.3 h waiting on runs, in 14.9 active hours | Asynchronous trials (below) |

**What the model does while a trial runs.** `loom_try` freezes the source (a commit), queues the trial and returns;
a background runner executes trials one at a time and each result arrives as a message. At most two in flight.
During timed stages (perf, confirm) the guard holds CPU-heavy commands, since CPU activity changes GPU measurements
on this APU; reads, edits, `loom_note` and companion questions go through. Kept trials adopt exactly the measured
changes (the source-scope paths the trial changed relative to HEAD when it was frozen); every other path stays
as HEAD has it, so files other agents committed meanwhile survive; newer edits stay uncommitted. A local agent still waits (its generation uses the GPU, and it has less to
juggle), as does any setup whose build does not read `{src}`. The upper bound on the saving is the 35% of active
time spent generating; the real figure depends on how much useful work the model finds during a run, which only a
real session will show.

**Fit with the real workspace** (`config/examples/inkling2.json`, checked with `loom-pi doctor`, no GPU used):
`build.py` imports its siblings relative to itself, so a frozen `{src}` copy builds; `bench_fast.py`'s
`BENCH_FAST: {...}` line parses as metrics. Three gaps before a first run: `bench_fast.py` must stop only its own
server; a gate script (serve, `compare.py` against `golden_dev.json`, stop) is needed; and a decode-only perf mode
would make each comparison round much cheaper than the full 2.5-minute benchmark.

**What is unproven** (each has a way to measure it): that trials are cheaper in GPU time than the hand-run A/Bs
(trace `stage` events); that async overlap saves time (generation overlapping `measuring`); that compaction at
200k reduces re-reads (`trace.py rereads`, baseline 71%); edit economy (the causal replay says about 2.4x fewer
characters in large edits; real p95 output per turn will say); `--parameter_idle_ms` memory sharing
(`bench/memshare-check.py`).

**Revised order, and where it stands.**

| Item | Status |
|---|---|
| Asynchronous trials (overlap the model with runs) | done |
| A: sequential looks with a t-interval, inconclusive verdict, thermal-drift dropping, truncated reporting, outlier confirmation (A1-A5, A7, A8) | done |
| A6 winner's-curse audit every five keeps | done |
| B1 per-kernel table from HAL statistics, against the champion, with the bandwidth floor | done (parser tested on a real Inkling profile) |
| B3 protected files (guard + fingerprint before keeping) | done |
| B5 below-the-floor warning | done (in the profile table) |
| B6 same-failure streak | done |
| D3 per-feature switches | done |
| Inkling adapters: `bench_fast.py` without the global kill, a decode-only perf, `prof/gate_dev.sh`, `prof/profile_decode.sh` | **needs the user**: they live in the user's workspace, which a running optimization may be using |
| First real tier-2 run | after the adapters, on a dedicated machine or once the GPU is free here |
| B4 "it actually ran" (dispatch count and WMMA present) | next: the profile table now has the data |
| C1-C3 search, D2 lever backlog, D4 cache-read share, D5 companion triggers | after the first real run |
| Deferred until real use justifies them | memory-sharing cold swap, headless driver, sweeps beyond two in flight |

## What the Inkling-2 session showed

Session `2026-11-21T21-53-24…01a20019` (main-model, xhigh), measured with
`tools/session-stats.py`. 800 turns, 16 user messages, about 28 h wall-clock.

| Finding | Number |
|---|---|
| Generated characters that are tool-call arguments | 2.4 M of 2.9 M (thinking 0.44 M, prose 0.06 M) |
| Turns with >8k output tokens | 38 turns = 1.3 h, 46% of all output tokens |
| Largest single call | 58 KB `edit`, 4 min to generate |
| `edit` calls that failed | 27 of 163 (17%); each failure throws away the whole call: 41 min, 258k output tokens |
| Why they failed | `edits[4]` oldText mismatch in a multi-edit call, or non-unique match (these files repeat near-identical blocks) |
| Share of big `newText` lines (>=3 KB edits) already in a snapshot or the edit's oldText | about 88%, but that count includes the final `kit/` files, which contain the edits' own results; see the causal estimate below |
| Context per request | mean 373k, max 842k, 327 of 794 turns above 400k |
| Compaction | only at 842k / 362k / 597k / 685k / 715k, because `reserveTokens` is 16k on a 1M window |
| Cost | $53.7, 285 M cache-read tokens |
| bash calls over 1 min | 129 calls = 7.6 h waiting; 21 hit the 240 s timeout; polling loops like `for i in $(seq 1 25); pgrep …` |
| Opus design briefs | 88 mentions; 9-11 KB heredocs retyped into `cat <<EOF > opus_prompt.txt` |

Caveats: the 88% figure compares line text against snapshots that include the
final state of some files, so it overstates a little. Hours are not additive
with wall-clock because the user was away. The direction is clear either way.

### Why the calls are long

1. **The code is shaped for it.** `gen_inkling2.py` is 450 KB / 7,500 lines,
   `gen_llm.py` 412 KB, `gen_moe.py` 149 KB. Loom IR lives inside Python
   f-strings, so a kernel variant is a 20-30 KB function. The agent adds
   `far_merge=False` to `_emit_flash2` by re-emitting the whole body.
2. **Variants are made by retyping.** `edit` only knows `oldText -> newText`.
   "Copy this function and change 3 lines" costs the full function as output.
3. **No git.** The workspace has 60+ `pkg_*` and 6 `kit_before_*` directories.
   Snapshots by `cp -r` replace commits, so there is no cheap diff, and no
   `git show rev:file` to recover a block.
4. **Multi-edit atomicity.** One bad oldText fails all edits in the call.
5. **Context is huge**, so every long call is also generated at a slow, costly
   long-context decode.

## Principle: the model optimizes, the harness does the rest

The model's job is to choose what to try, write the change, and interpret the
result. Everything else is mechanical and belongs in the harness, because every
mechanical decision the model makes costs tokens, time, and a chance to get it
wrong (a stale baseline, a skipped gate, a stray `pkill`, a 52-directory pile).

| The model decides | The harness decides and does |
|---|---|
| which lever to try, and why | labels, package directories, ports, memory caps; one managed server, started and stopped only by it |
| the code change (small edits) | build from the working tree and its env; skip the build if this exact source + env was already tried (return the cached verdict) |
| how to read a profile | which stages run and in what order, cheapest first, stopping at the first failure; which gate level applies (dev after a win, full only at finish) |
| when a lever is exhausted | the baseline: always the current **champion**, re-measured under today's conditions, never a number remembered from earlier |
| what to try next | cool start, interleaved A/B, repeats, the noise floor, and the words "better", "worse" or "noise" |
| | keep or reject: a win beyond noise that passes its gates becomes the new champion (a git commit); anything else is recorded with its cause and the champion is untouched |
| | the ledger row, the lever row (outcome and cause filled from the failing stage), the budget clock, progress against the roofline target |
| | cleanup, revert, publishing checks (`loom-fetch` before "ready"), reports built from the ledger |

State the harness keeps, so the model never has to: the **champion** (last kept
build), the **trial** (the working tree being tried), the **targets** (from the
roofline step, loaded once), the **budget**, and the **ledger**.

### The tool surface the model sees

Few tools, each at the level of an outcome. Every declared tool costs context
on every request, so the low-level pieces (serve, compile, profile, gates) are
internals behind these, not tools.

| Tool | The model says | The harness returns (under 1.5 KB) |
|---|---|---|
| `loom_try` | `{lever, hypothesis, env?}`: "I changed the working tree to test X" | a verdict table: this trial against the champion (delta, spread, better / worse / noise), kernel resources against budget, the top kernels' share of step time against the roofline budget, gate results, a one-line cause when it failed, and what happened (kept as the new champion, or rejected and recorded). If the same source + env was tried before: the earlier verdict and a note that it was a repeat. |
| `loom_status` | nothing | champion and its numbers, progress against each target, open levers and levers with a stop reason, budget left, what is running |
| `loom_revert` | `{to?}` | restores the working tree to the champion (or a named trial snapshot). A rejected trial's tree is otherwise left in place, so the model can keep editing it. |
| `loom_note` | `{lever, outcome, reason}` | records the model's own conclusion on a lever; used when the harness could not infer it |
| `loom_finish` | nothing | runs the final stages once on the champion: full gates, audit, report built from the ledger, `pub/` preparation with the `loom-fetch` check; returns pass or fail with the first failing item |
| `consult` | `{model, question, files[]}` | the other model's answer, cached and logged |
| `clone_block`, `replace_range`, `loom_symbol`, `loom_map` | file coordinates | small outputs (see edit economy) |
| `job_*`, `lab_*` | commands and hosts | see their sections |

`loom_try` is the main verb. The model's loop shrinks to: edit, `loom_try`,
read the table, decide the next edit. It never types a label, a package path, a
port, a baseline, a gate level or a `kill`.

## Smart compaction (built: `lib/compaction.ts`, `extensions/compaction.ts`)

The manual routine it replaces: stop the agent, ask it to write its discoveries to a
file ("write your dspark theories/optimizations to inkling_dspark.md, I will compact
soon"), compact, hope the summary kept the right things. Evidence from the session:
after each of the 5 compactions, **71% (46 of 65)** of the model's first 15
file-touching calls were on files it had already read, and compaction only happened
at 362k-842k tokens.

How it works:

1. **When.** At each turn end the policy compares context size to a soft threshold
   (default 200k) and a hard one (350k). Soft waits for a *safe boundary*: the last
   turn concluded something (`loom_try`, `loom_note`, ...) or the last two turns edited
   nothing, and no trial is running. Hard does not wait. Never within 25 turns of the
   previous compaction.
2. **Checkpoint.** The harness sends one steering message asking the model to record
   unsaved findings, gotchas and decisions with `loom_note`, a measured reason for every
   lever, and one **handoff** (goal, what it was in the middle of, next three steps,
   anything half-edited). This is the part the user did by hand.
3. **Summary built, not re-derived.** Once a handoff exists newer than the last
   compaction, the summary is assembled from structured state with no LLM call: the
   user's own messages verbatim (skill expansions shortened), the harness rules, the
   champion and progress against targets, budget left, uncommitted files, running jobs,
   every lever's newest status and measured reason, every finding/gotcha/decision,
   recent experiments, files touched, and the handoff. Over budget (24k chars), the
   least important sections shrink first; directives and the handoff never do.
4. **Fallbacks.** No handoff (the model ignored the checkpoint for 3 turns, or the
   context overflowed): pi's default summary runs, and the same state is injected as a
   hidden message right after. The checkpoint timeout means a stuck model cannot block
   compaction.
5. **`loom_note`** is the model's memory API. It is validated so a lever cannot be
   marked kept or rejected without a measured reason, notes are length-limited, and a
   newer note can supersede an older one.
6. **`/loom-compact`** requests a checkpoint and compacts when it is written;
   `/loom-compact now` skips the checkpoint.

Offline estimate (`bench/compaction-sim.py`, replaying the real session's per-turn
context growth with its actual tool names; the model reading less after compaction
would help further, checkpoint turns cost a little):

| Policy | Compactions | Mean context | Max | Token volume |
|---|---|---|---|---|
| actual session | 5 | 370k | 842k | 300M |
| soft 200k / hard 350k (default) | 18 | 132k | 276k | 107M (36%) |
| soft 150k / hard 250k | 24 | 111k | 222k | 91M (30%) |

The risk is the other direction: more compactions mean more chances to lose something.
That is why the summary is built from recorded state and the user's own words rather
than summarized, and why the KPI is re-reads after compaction: `trace.py rereads`
reports it from any trace (baseline 71%; the target is under 30%).

## Edit economy: estimated effect (built: `lib/edits.ts`, `lib/edit-tools.ts`, `extensions/edit-economy.ts`)

`bench/replay-edit-cost.py` replays the 91 edit calls of 3 KB or more in the Inkling session and
estimates what the same edits would cost as `clone_block` calls plus typed lines (a run of 3 or
more lines found verbatim in a source costs about 250 characters; other lines are typed;
replacements drop their oldText).

| Sources the model may copy from | Characters generated | Calls over 8 KB |
|---|---|---|
| none (actual) | 1,353,933 | 54 |
| anything in the workspace, including the final `kit/` | 213,838 (-84%) | 4 |
| **causal**: only snapshots older than each edit, and lines the model had already typed | **569,904 (-58%)** | **23** |

The first reduction is biased (the final files contain the edits' own results), so the
planning number is the causal one: roughly **2.4x fewer characters** in large edits, with the
rest being genuinely new code that has to be written. Failed-edit regeneration (41 min, 258k
output tokens) comes on top: the nearest-match hint turns a failed 30 KB call into a small
correction, and `replace_range`'s stale-line guard and the syntax rollback stop bad edits at the
source. Both estimates assume the model finds the right source block; `loom_map` and
`loom_symbol` exist to make that cheap. Verify on a real run with `trace.py tools`.

## Sharing GPU memory with a local agent model

Applies when the agent itself runs on the same machine (weaver's Qwen3.8-27B; a bigger model
such as Qwen 3.8 Flash Next, "QFN", later). On Strix Halo "VRAM" is system RAM, so a resident
agent model directly shrinks what the model under test can use, and a big one (QFN) leaves
almost nothing. Weaver holds Qwen3.8-27B resident the whole time (a reservation of about
29.8 GiB on a 125 GiB machine); that is its main limitation. For a local agent the harness
matters more, not less: the weaker the agent, the less mechanical work it should carry, and
swapping memory is the most mechanical work there is.

Two facts make this much easier than process swapping (from `loom-serve --help`, v0.2.0):

- `--parameter_idle_ms`: unpinned parameter (weight) idle expiry; **sessions and history
  (the KV cache) stay resident**. An agent server started with a small value gives its weights
  back while the agent waits on a long tool call, and reloads them on the next request, with no
  process restart and no re-prefill of the conversation.
- `--workspace_idle_ms` and elastic backing with `--memory_bytes` (a shared budget) cover the
  workspace and the pool. Fixed backing, which Inkling's package uses, commits eagerly, so the
  agent's memory has to be free *before* the test model starts.

What the harness does (`lib/memshare.ts`):

1. **Time-slicing needs no special case for blocking tools.** While `loom_try` runs, the agent
   is idle (pi is executing the tool), so compute is already exclusive. Only memory is shared.
2. **Before the first GPU stage of a trial**, `acquireGpu` works out what the test model needs
   (the package's `serve.committed_bytes`, else config) plus the headroom `memcheck.sh` already
   requires (it uses `need + 16 GiB` of `MemAvailable`, with a 60%-of-RAM cap). If enough is
   free, it proceeds. If not, it waits for the agent's weights to expire (bounded), logging
   what it saw. If still short and a stop command is configured, it falls back to stopping
   the agent server (cold swap). Otherwise it refuses with the numbers and the fix, instead of
   starting a load that could take the machine down.
3. **After the last GPU stage** it releases. After an idle expiry nothing needs doing (the
   next request reloads weights lazily). After a cold swap it restarts the server, waits for
   ready, and **replays the last captured request** (`before_provider_request` gives the exact
   payload; it runs with `max_tokens: 1`) so the prefix is cached again before the agent's
   next turn. Always in a `finally`: a failed stage still returns the agent.
4. **Background GPU jobs** (`job_start` with `gpu: true`) are different: the agent keeps
   generating, which would contend with the measurement and make its numbers wrong (weaver's
   rule: "don't work in parallel with a measurement"). The harness holds the agent's provider
   requests (the hook is awaited, verified in pi's runner) until the job ends. The agent is
   simply stalled, which is the point: it cannot multitask itself into a bad measurement.
5. **Smaller contexts for a local agent.** KV that stays resident grows with context, and a cold
   swap's warm-up prefill costs minutes at weaver's 150 tok/s, so a local agent defaults to
   compaction at 60k soft / 100k hard instead of 200k / 350k.
6. **Everything is logged** (`memshare` events with available memory, waits, swap and warm
   times), so the real cost of sharing is measurable per session.

What is **not** verified yet, because it needs a GPU and the optimization run here must not be
disturbed: that weights really return their memory to the OS after `--parameter_idle_ms`, how
long the reload takes, and that the next request still hits the prefix cache. `bench/memshare-check.py`
measures exactly that against any running server URL, and is part of the tier-2 evals on a lab
machine. If idle expiry does not free memory promptly, the cold swap path is the fallback, and
the case for asking hrx-loom for an explicit model unload and slot save/restore gets concrete numbers.

## Tips for the harness you have today (no code)

In order of payoff:

1. **`git init work/inkling2` and commit at each gate.** Replace `kit_before_*`
   and `pkg_*` snapshots with tags. The agent can then `git diff`, `git show`,
   and `git checkout rev -- file` instead of retyping or copying trees.
2. **Compact earlier.** In `~/.pi/agent/settings.json`:
   ```json
   "compaction": {
     "keepRecentTokens": 12000,
     "modelOverrides": { "gw/model-x": { "reserveTokens": 700000 } }
   }
   ```
   That compacts near 300k on a 1M window. The `handoff.md` pattern you already
   use makes the summaries safe. Expected effect: cache-read tokens fall by
   more than half, and so does most of the cost.
3. **Tell the model the rule.** Add to the project `AGENTS.md`:
   - Never emit a tool call over about 4 KB. A new kernel variant goes in its
     own new file, not into a 7,000-line generator.
   - To make a variant of an existing function, copy it with `sed -n 'A,Bp'`
     or `cp`, then edit the copy with small edits. Do not retype it.
   - On files over 100 KB, at most 2 edits per call, and each oldText must be
     3+ lines with a unique anchor.
   - Prefer parameters over copies: one emitter with a flag, not `_v2`, `_v3`.
4. **Split the generators.** One module per kernel family, kernel variants as
   `.loom` templates with `{{slots}}` and a small Python filler. An edit then
   touches a few lines, and `read` with `offset`/`limit` costs a few KB.
5. **Stop polling in bash.** Start long jobs with `nohup … > log &` and read
   `tail` of the log. Use `systemd-run --user --scope -p MemoryMax=…`, which
   your hard-rules memory already wants for serve. Long `timeout: 900` calls
   block the whole turn.
6. **Brief other models by reference.** For the `claude -p --model opus`
   design runs, write a short brief that points at files
   (`prof/r8/*.md`) instead of pasting 10 KB each time.
7. **Do not spend `xhigh` on mechanical turns.** Thinking was only 15% of
   generated text, so it is not the problem; the arguments are.

## loom-distro contents

```
loom-distro/
  package.json            pi manifest: extensions, skills, agents
  extensions/
    edit-economy.ts       new tools + soft size accounting (below)
    job.ts                background jobs instead of bash polling
    loom-guard.ts         hard rules from loom-model-port-hard-rules
    loom-footer.ts        optional: show GPU/GTT headroom and serve status
  agents/
    kernel-designer.md    runs the Opus design brief from file pointers
  config/
    settings.fragment.json   compaction override, thinking defaults
    AGENTS.loom.md           the rules in tip 3
  bench/
    sessions/             session-stats.py baselines before and after
  tools/session-stats.py
```

### `edit-economy.ts`

Two tools whose arguments are small by construction:

- `clone_block { from: {path, startLine|symbol, endLine?}, to: {path, afterLine|symbol}, replace?: [{from, to}] }`
  copies a range or a `def` by name and applies literal substitutions. Output
  cost is the substitutions only. The tool fails if a substitution matches
  nothing or if the source drifted, so there are no silent no-ops.
- `replace_range { path, startLine, endLine, expectFirstLine, newText }`
  needs no oldText, so it halves the output of a replacement. `expectFirstLine`
  catches drift. Hash-anchored edit lost on cost in your bench (+35% input), so
  this keeps pi's `edit` and only adds a way to avoid oldText.

Plus an observer on `tool_call` and `tool_result`:

- Count argument characters per call. Above a configurable budget (default
  8 KB), the **result** carries a one-line nudge: "that call was N KB; next
  time use clone_block or a new file". It does not block, because the tokens
  are already spent and a block makes the model retype them.
- On an `edit` failure, return the nearest matching lines for the failed
  oldText (a diff against the closest 3-line window) so the retry is one
  small edit, not a full regeneration.
- Surface the per-session numbers in `/costs`: p95 output tokens per turn,
  edit failure rate, bytes of arguments by tool.

### `job.ts`

`job_start {cmd, mem_max?, name}`, `job_status {name}`, `job_tail {name, lines}`,
`job_stop {name}`. Runs under `systemd-run --user --scope` with a memory cap,
logs to `.pi/jobs/<name>.log`, returns immediately, and emits a follow-up when
the job exits so the agent does not poll. The 129 slow bash calls become
`job_start` plus one wake-up.

### `loom-guard.ts`

Encodes what the memory note says as checks on `bash` `tool_call`, extending
pi-distro's `guard.ts` rather than copying it:

- refuse `loom-serve`/model loads while a qualify or finalize job is marked
  running (a marker file the scripts already could write);
- before serving, compare model weights + KV against `mem_info_gtt_total` and
  free RAM, and require a memory-capped scope;
- refuse `hf` uploads and downloads of new binaries outside the pre-approved
  sources (needs your approval, as the memory note says);
- refuse `llama.cpp` compiles (baselines come from releases).

These are from your written rules, not new policy; each should ship with a test
per the deterministic-tests rule (fake `/sys` and `ps`, no GPU).

### What the distro deliberately does not do

- No new edit tool format replacing `edit`. Add tools, keep pi's.
- No model fine-tuning of prompts per vendor. Rules live in one `AGENTS.loom.md`.
- No GPU use in tests. Everything above is testable with fixtures.

## Domain tools: make benching one call

*Under the principle above, the tools in this table are mostly internals behind `loom_try`, `loom_status`, `loom_finish`; the library modules and their tests are the same, and only the exposed names change.*

The session already invented this by hand. `prof/ab.sh` builds a package, runs
`bench_fast.py`, serves, compares against golden and prints one JSON line, and
the agent called it 26 times. Around it, the same inline fragments were retyped
over and over (counts are bash calls that contained them, with their mean size):

| Retyped fragment | Calls | Mean size |
|---|---|---|
| dispatch / per-kernel timing parsing | 97 | 3.3 KB |
| `build.py` invocation with env overrides | 92 | 2.1 KB |
| `--compile-report` JSON walking for VGPR/LDS/occupancy | 74 | 2.2 KB |
| `loom-serve` + `curl /v1/status` ready loops, `pkill -9 -x loom-serve` | 28+ | 2.3 KB |
| `loom-test` runs | 22 | 3.5 KB |
| `c4_steady.py` / `perf.py` / `compare.py` / `spec_check.py` | 68 | 1-4 KB |

That is roughly 600 KB of generated bash for a handful of operations. Each can be
a tool whose arguments are a label and a few knobs, and whose result is a short
table. Tools wrap the existing scripts (`loom-benchmark/scripts`,
`loom-setup/scripts`); they do not reimplement them.

| Tool | Arguments | Returns |
|---|---|---|
| `loom_variant` | `label`, `env:{…}`, `gates:[perf,golden,spec,…]`, `baseline` | builds `pkg_<label>`, benches, runs the chosen gates, and returns a delta table against the baseline plus a verdict. Runs as a job (see `job.ts`); the agent is woken on completion. Generalizes `ab.sh`. |
| `loom_kernels` | `package`, `kernels?` | VGPR, LDS, occupancy and its limiter, instruction count, WMMA count, spills, wait-plan drains, with the change since the last report for the same kernel. Replaces the JSON walker. |
| `loom_profile` | `package`, `scenario` (decode, prefill-8k, …) | top-N kernels by time with share of step, bandwidth or FLOP efficiency against the roofline budget, and the gap to the bucket budget. |
| `loom_serve` | `package`, `up\|down\|status` | one managed server: refuses a second GPU user, runs in a memory-capped scope, waits for `ready`, returns the URL. Replaces `serve.sh`, `stop.sh`, the ready loops and `pkill -9`. |
| `loom_gate` | `package`, `gates` | wraps `gates.sh`; returns pass/fail per gate with the first failing prompt and its log-prob gap, not the full log. |
| `loom_ledger` | `query\|note`, filters | every `loom_variant` run is appended to `work/<model>/experiments.jsonl` (git rev, env, metrics, verdict). `query` answers "what did we try on MOE_TILE and what happened". |

Design rules for these tools:

1. **Result under 1.5 KB.** A table, a verdict, and a path to the full log. The
   `read` of a 50 KB log is how context fills; keep logs on disk.
2. **Always compare, never report an absolute alone.** Each result carries the
   delta against a baseline measured in the same session, with spread over N
   runs. A change inside the measured noise floor is reported as "no change",
   so the agent cannot claim a 0.3% win.
3. **Refuse bad conditions.** Another GPU process, a qualify or finalize job in
   flight, or GTT headroom too low for weights + KV: the tool says so instead of
   producing a noisy number. This is where the hard-rules memory becomes code.
4. **Failures are first-class.** A variant that fails a gate is recorded with the
   gate, the prompt, and the gap, so the next attempt does not repeat it.
5. **The ledger survives compaction.** The session compacted five times and
   depended on a hand-written `handoff.md` each time. A ledger the agent queries
   (and a `loom-distro` compaction hook that injects the last N verdicts) makes
   the history durable, and gives `loom-optimize` its required "measured stop
   reason per lever" for free.
6. **Config, not code, for the workspace.** `loom-distro.json` names the
   workspace, venv, skills directory, port, baseline package and snapshot
   path, so none of them are typed into commands again.

Testing follows the deterministic-tests rule: a fake `loom-serve` (a tiny HTTP
server returning canned `/v1/status` and completions) and fixture compile
reports, so the tools' parsing, delta and noise-floor logic are tested without a
GPU. Real benches are never part of upstream-style CI.

## Behaviors observed, and what they suggest

Read from the same session. Each row is something the model does repeatedly,
the evidence, and the intervention. Ordered by expected payoff.

| # | Behavior | Evidence | Idea |
|---|---|---|---|
| 1 | **Pays full price to find out a variant is bad.** Builds the whole package, serves, benches, and only then learns the kernel spilled or broke a gate. | 11 of 46 gate-like runs failed; one finding was "`INK_FAR_K16=1` pushed VGPR to 243 over the 216 limit", found after a full build | **Cheapest-first pipeline inside `loom_variant`**, aborting at the first failure: IR parse, then `loom-compile --root=@kernel` with `loom_kernels` (VGPR, LDS, spills, occupancy against the budget, seconds), then `loom-test` unit tests, then single-kernel microbench, then full perf, then golden/spec once on the winner. `loom-optimize` already says "gates once on the winner"; this enforces it. |
| 2 | **Serial, one variant at a time, while the GPU sits idle during every model turn.** | 5.1 h generating plus 13.6 h of gaps in a 27.8 h span; 52 `pkg_*` directories from hand-run A/Bs of env knobs (`MOE_TILE`, `MOE_R`, `DEPTH`, `GEMM_M256_A32` …) | **`loom_sweep` / variant queue**: the agent submits N variants or a knob grid and gets control back. Builds run on CPU in parallel under a RAM cap; one GPU worker runs benches back-to-back; results land in the ledger. Knob grids stop being a model task. Overnight runs become possible. |
| 3 | **Hand-controls benchmark noise, inconsistently.** Notes "started cool at 53-61 C", "STAPM throttle", picks runs by judgment. | 14 thinking blocks about noise, thermal or variance; an audit row silently ignored because it was `ad_hoc` | `loom_serve` records temperature and clocks, waits for a cool start, and `loom_variant` runs **interleaved A/B/A/B** with a spread, not A-then-B, so drift cancels. Output says "inside noise" when it is. Every number carries its conditions. |
| 4 | **Re-orients from scratch after each compaction.** Rereads the same 6-10 files, re-greps, re-injects a 13-18 KB skill. | 5 compactions; first 10 calls after each are reads of handoff, config, KB topics, and the big generators; 111 pure `grep` calls, 39 of them on `gen_inkling2.py` | An **orientation pack** injected by a compaction hook: current lever, last N ledger verdicts, open hypotheses, hard rules, and a file map. Plus `loom_map` (symbol index of the generators: `def` to line range) and `loom_symbol name` returning one function's body, so a lookup costs 1-3 KB instead of a grep, a read and another read. |
| 5 | **Findings live only in thinking and a hand-written handoff.** Real knowledge ("SLC bit is page-table controlled on this APU, dropped from plan", "`sconv_commit` is rewritten inside `@llm_verify`") is lost at compaction unless written down. | handoff.md rewritten by hand each time; the user had to say "commit this to memory, don't make this mistake again" | Make rejection structured: when a lever is dropped, the ledger asks for `{lever, outcome, reason, evidence}`. `loom_levers` lists every lever with its status and **measured stop reason**, which `loom-optimize` requires. Corrections from the user are captured by pi-distro's memory capture, already present. |
| 6 | **Writes final reports by hand**, with tables of ratios, roofline percentages and deltas typed from memory. | final reports are multi-table prose; the user caught that `audit.py` read a stale value | `loom_report` builds the tables from the ledger (vs llama.cpp, vs previous round, % of roofline). The model writes only interpretation. A number cannot be mistyped and cannot be quoted without a ledger row behind it. |
| 7 | **Spends turns on latency, not thought.** 73% of turns make one call; 440 turns emit under 400 tokens yet take a median 8 s each. | 1.5 h of tiny turns at ~370k context | Compact earlier (cheaper time-to-first-token), a prompt rule to batch independent calls in one turn, and the composite tools above (one call instead of build + serve + wait + bench + compare). |
| 8 | **Shells out to another model by hand.** Never used pi's `subagent`, but ran `claude -p --model opus` 88 times with 9-11 KB briefs typed into heredocs. | 0 `subagent` calls; 26 `claude` invocations in commands | A first-class **`consult { model, question, files[], effort }`**: the brief is built from file references, answers are cached by hash of question + file contents, saved to the ledger, and it runs while a bench runs. Pair it with pi-distro's `multi_review` for IR changes. |
| 9 | **Reinvents scripts mid-session.** `ab.sh`, `bench_fast.py`, a JSON walker for compile reports, ready-loops. | ~600 KB of retyped bash; the agent built `ab.sh` itself and called it 26 times | **Fragment mining**: extend `tools/session-stats.py` to cluster near-identical heredoc/python fragments across sessions and print the top ones as "candidate tools". The backlog of domain tools then comes from the data, each time. |
| 10 | **Rediscovers workspace gotchas.** `perf.py --no-campaign` marks rows `ad_hoc`, and audit ignores them; `publish_package.py prepare` dropped `path` from parameter files; `pkill -9` on stray servers. | 81 thinking blocks admit an oversight or a discovery | **Post-conditions in tools, not in memory.** `loom_publish` runs prepare and then `loom-fetch` on `pub/model.json` before it may say "ready" (the rule from the user's last memory, enforced). Wrappers warn when a flag makes a row non-auditable. |
| 11 | **Good verification instincts, applied by hand.** Bit-exact tests, golden token-by-token comparison, near-tie analysis, "audit pass". | e.g. "80 tests, 10 cases, 8 adversarial spans, bit-exact" | Keep it. Make it a named, cached stage so it cannot be skipped under time pressure, and cache by package hash so a passing step is never rerun (`loom-model-port-hard-rules`: "avoid rerunning passing steps"). 13 bash calls were exact repeats. |

### Replay benchmark for the harness itself

Like `pi-distro/bench/edit`, but from real work. The session left
ground-truth fixtures: `kit_before_r6`, `kit_before_r7`, `kit_before_longctx`
and the later `kit/` are before/after pairs of real optimizations with known
outcomes. A task such as "add the `far_merge` flag to `_emit_flash2`" can be
replayed from the earlier snapshot with and without `clone_block` and
`loom_symbol`, scored by tests passing, output tokens, and edit failures.
That is how we decide whether a tool earns its place, instead of guessing.

### Parked (not designing yet)

- Per-turn thinking effort (`xhigh` for design turns, low for "run the script"
  turns): needs pi support for changing effort mid-run, unverified.
- A cheap "runner" subagent for script-running turns: the composite tools may
  make it unnecessary.
- Auto-generated roofline targets per lever (already `loom-roofline`).

## What weaver adds (loom-fun/weaver)

Weaver is a portable CLI that runs the loom skills headlessly on a **local**
agent (pi driving Qwen3.8-27B on loom-serve, about 22 tok/s). It is a different
product (a non-expert runs `weaver serve <hf-repo>`), but it solved harness
problems we have too. What we take, with the evidence it came from:

| Weaver idea | What it fixed | What we do with it |
|---|---|---|
| **`httpIdleTimeoutMs` raised to 1 h** in its pi settings | an agent died when a silent 63k prefill exceeded pi's 5-minute idle timeout | Our session lost a turn the same way: `error: terminated` after 316 s at 20:08, seven minutes before "no use xhigh give it more time". Ship `httpIdleTimeoutMs` in `config/settings.fragment.json`. |
| **Result-line contract** (`WEAVER_RESULT {json}` as the last line) and a **continue loop** that re-prompts when it is missing or the reply hit the output limit, counting only continuations with no tool call against a limit | unattended sessions that end silently | `lib/driver.ts` plus `scripts/loom-run.mjs`: a headless driver (`pi --mode json`, stdin closed, a `LOOM_RESULT {json}` line recorded into the ledger). |
| **Loop breaker**: the same tool call 25 times in a row stops the agent | a gemma4 port re-ran one `sed -n 280,360p` for about 9 h | `tool_call` observer in `loom-guard.ts`: block after N identical or whitespace-equivalent calls, with a message that says what it already saw. Insurance for overnight runs; our session had only 13 exact repeats. |
| **Hard deadline and budget** (`BUDGET_H`; `perf.py` verdicts CONTINUE / REVIEW / BUDGET / DONE; deadline = budget x 1.5 + 60 min) | open-ended runs | `/budget 3h`: reminders at 50/80/100%, and at 100% the agent is told to revert to the last kept build (a git tag). |
| **One session per task**, state passed in files (registry, `phases.log`), not conversation | none: it is how weaver is built | **The big one.** Our marathon session compacted 5 times and ran at a mean 373k context. With a ledger and an orientation pack, a fresh session per lever starts at about 30-60k context. Time-to-first-token drops, cost drops, and a bad lever cannot poison the next one. `loom-run` does this. |
| **Rules file true under this harness** ("run long scripts with output to a log file, not `\| tail`: a server they restart in the background keeps the pipe open"; "never stop to ask"; absolute script paths in the task prompt) | real hangs and guessed paths | `config/AGENTS.loom.md`; `job_start` makes the pipe hang impossible; tools take paths from config so the model cannot guess them. |
| **Skills rendered with absolute paths** (pi does not substitute `${CLAUDE_SKILL_DIR}`) | scripts that could not find their siblings | Our model started many commands with `export LOOM_SKILL_DIR=…`. A `tool_call` hook prepends it, and `LOOM_SKILLS_ROOT`, to every bash call. |
| **Cleanup of servers a job left** (stop only those recorded in the job's state dir) | an aborted agent left a model on :8160 | Ownership model: `loom_serve` records every pid it starts and stops only those, on exit as well. It never kills by name, so it cannot touch another run (this machine's optimization run, for instance). Our session used `pkill -9 -x loom-serve`. |
| **`weaver doctor`** | missing glibc, `/dev/kfd`, memlock (`ulimit -l` forces `--parameter_mode=preload` handling, ROCm/hrx-system#3332), disk | `/loom-doctor`, reading only. |
| **Registry keyed by package, invalidated by a skills content hash** | a port made with older skills being reused | Ledger rows carry SDK version, skills hash, kit git rev, GPU and clocks, and comparisons refuse to mix SDK versions. Weaver notes the same gap ("record the SDK version in cards and check it on serve"). |
| **Deterministic parts written by code, prose by the agent** (the model card dropped the `loom-fetch` line until weaver wrote that block itself) | omissions | The same principle as `loom_report`: numbers and fixed blocks come from code. |
| **Eval tiers and outcome grading** (tier 0 no GPU in CI; tier 3 agent task evals, 3 trials each because the agent is nondeterministic, graded by gates PASS, audit PASS, zero interventions, wall clock, perf; trials run on dedicated machines, never on a dev machine; trace each failure to skill, pi/model, or glue) | "does it work" claims | This is how we show loom-distro is effective. See "Evaluating the harness". A separate, optional lease package is what makes tier-3 trials runnable off the development machine. |
| **Own `PI_CODING_AGENT_DIR`** so `~/.pi` is untouched | surprising users' config | `install.sh --dir` as pi-distro already does; headless runs use a scratch agent dir. |

### Where the two projects meet

Weaver's agent is a 22 tok/s local model. At that speed a 25k-token edit takes
about 19 minutes, so edit economy matters roughly five times more there than
on the gateway model here. loom-distro is a pi package, and weaver launches pi
with its own config directory, so weaver could load these tools as they are:
`clone_block`, `loom_symbol`, the cheapest-first variant pipeline, the ledger.
That is worth proposing to the weaver maintainers once the tools have numbers behind them.

One difference to design for: weaver's agent shares the GPU with the thing it
measures, so its rules say to wait in the foreground. Here the agent is remote,
so benches can run while the model thinks, and `loom_variant` can queue. The
tools have a `quiet` flag for the local-agent case: the preflight then refuses
to start while the agent server (recorded in config) is generating.

## Evaluating the harness

Following weaver's tiers:

| Tier | Where | What | Status |
|---|---|---|---|
| 0 | here, no GPU | unit and integration tests with fake `loom-serve`, fixture compile reports, a fake `pi`, a fake lab-machine CLI. Deterministic. | build now |
| 1 | here, no GPU | offline replay of the Inkling session: how many output characters the same real edits cost when encoded with `clone_block`; how many of the 11 failed gate-like runs the cheapest-first pipeline would have stopped early (from logged stage data where it exists) | build now, `bench/` |
| 2 | a dedicated test machine (leasing is a separate, optional package) | smoke: the tools against a real `loom-serve` on a small model (Qwen3.5-0.8B, about 25 min per weaver's numbers) | after the user's optimization run is over |
| 3 | lab machines, never this one | task evals: the same optimization task with and without loom-distro, 3 trials each, graded by outcome (gates PASS, audit PASS), output tokens, edit failure rate, wall clock | after tier 2 |

Tiers 2 and 3 use the GPU, so nothing in them runs on a machine where an optimization run is in progress. Tier 0 and 1 never touch it: a guard in the code refuses to
spawn `loom-serve`, `llama-server` or `loom-compile` when `LOOM_DISTRO_TEST` is
set.

## Improvements from the research (consolidated)

Six literature surveys, checked against their sources (`docs/research.md` has the evidence and what was
and was not verified). Ordered by value for the least work. "Verified" means I confirmed it in the source;
"reasoned" means it follows from the statistics or from our own measurements; "lead" means a researcher
reported it and I did not open the source.

### A. Fix the statistics we built (found by looking at our own defaults)

`loom_try` defaults to 2 ABBA rounds, which is **2 measurements per arm**, and decides with a MAD threshold. MAD
of two values is a coarse scale estimate, and a perfectly repeatable kernel gives MAD 0, leaving only the 1% floor.

| # | Change | Why | Evidence |
|---|---|---|---|
| A1 | Default to 6 ABBA rounds (6 pairs per arm); escalate to 10 when the verdict is "noise" but the delta sits between the floor and twice the spread | 6/6 same-sign pairs gives a sign-test p of 0.031; 5/6 gives 0.22, so 6/6 is the confirmation and 5/6 is not | reasoned (arithmetic checked); CUDA-L1 measures over 30-minute windows in 7 buckets (verified), i.e. far more samples |
| A2 | Decide with a **paired bootstrap CI on the per-round ratio** (geometric mean, 10k resamples) and require the CI to exclude 0 *and* the delta to exceed the floor | ABBA already cancels drift within a pair; a paired CI uses that, MAD of 2-4 samples does not | reasoned; Kalibera and Jones is a lead |
| A3 | **A/A calibration**: champion against itself, same build; if it does not return "noise" the threshold is miscalibrated. Run at session start and after a thermal or clock change | calibrates the floor per device instead of a fixed 1% | reasoned; MongoDB's fixed 10% threshold missing small regressions and flagging noisy tests (verified) |
| A4 | A new verdict, **inconclusive: rerun**, when spread is too large to decide, with automatic extra rounds before any verdict | CUDA-L1 discards evaluations with inter-bucket variance above 0.005 rather than deciding on them | verified |
| A5 | **Outlier confirmation**: a win more than twice the largest previous kept gain (or above a configured ceiling) is re-measured from a fresh server process and cool start in a different order, and kept only if the two measurements agree within 10% | CUDA-L1: speedup above 3x or above twice the previous maximum is re-verified on a different GPU of the same type and accepted only within 10% | verified. We have one GPU here, so "fresh process, cool start, other order"; a second machine (the optional lab package) is the stronger version |
| A6 | **Winner's-curse audit** at every Nth keep and at finish: measure the final champion against the frozen baseline build and compare the total gain with the sum of the per-trial gains; report the shortfall | the best of K noisy tries is biased upward | reasoned; one blog is a lead |
| A7 | Log clocks, temperature and throttle counters for every round and reject rounds whose start state differs between arms; keep CPU-side activity identical in both arms | CPU activity and GPU bandwidth interact on this APU (CPU memory latency about 140 ns rising to 200-300 ns under GPU load) | verified (Chips and Cheese) |
| A8 | Report deltas truncated toward zero at two decimals; promote on the CI, never on the third digit | CUDA-L1's conservative rounding (1.118 becomes 1.11) | verified |

Correct form of the detectable-effect estimate (a researcher gave the single-sample value): minimum detectable
effect is about (t0.025,n-1 + t0.2,n-1) x sd / sqrt(n) for n pairs, roughly 1.4 sd at n = 6. Report it so the
harness knows when a sub-1% target is not resolvable.

### B. Better feedback and harder-to-game gates

| # | Change | Evidence |
|---|---|---|
| B1 | A ranked **diagnosis** attached to every trial (top 3 kernels: share of step, gap to roofline, one-line limiter, 3-4 witnesses, a lever from a fixed vocabulary), 700-1200 bytes, never raw counters | KernelPro: interpreted micro-profiling tools beat raw metrics, p < 0.0001 (abstract verified; the 4.00x vs 1.77x vs 3.35x figures are a lead) |
| B2 | **Roofline gap as the steering signal** and a stop rule: report distance to the ceiling per kernel and per step, stop a lever near it | speed-of-light guidance saves 19-43% of tokens at 95% or more of the speedup (verified) |
| B3 | **Protected gate files**: the golden references, gate scripts and audit are not writable by the agent (the guard blocks writes), and gate results are hashed so a kept build is provably the one that passed | Dr. Kernel adds reward-hacking checks to its environment (abstract verified); CUDA-L1 found a timing exploit worth a reported 18x (verified); hiding the checks is a lead (DGM) |
| B4 | An "it actually ran" check: expected kernels were dispatched (HAL dispatch count above zero) and expected WMMA instructions exist | lead (KernelPro, TritonRL); costs little because `loom_kernels` already counts WMMA |
| B5 | Flag any result beyond the roofline (or implausibly under the speed-of-light time) as suspect and send it through A5 | SOL analysis helps detect gaming (verified, abstract) |
| B6 | **Same-failure streak**: three rejections with the same cause in a row force a change of approach, or a companion consult, before the next try | lead (GEAK v1 debug cap); our loop breaker only catches identical calls |
| B7 | A small correctness case first, then the dev gate (increasing difficulty) | lead (AlphaEvolve) |

### C. Search

| # | Change | Evidence |
|---|---|---|
| C1 | A **parallel variant queue** (`loom_sweep`) when the GPU would otherwise idle (13.6 h of a 27.8 h span in our session) or a lever is a parameter grid; stay sequential for edits spanning several kernels | METR: the same models went from 1.05x to 1.81x with a parallel tree search of 8 attempts (verified, but the post credits scaffolding, prompt tuning and more compute together, so it is not proof that parallelism alone did it) |
| C2 | A **frontier view** in `loom_status` and "resume from any trial" as a first-class move, with a parent rule biased to high score and few children | DGM's archive of agents (real; ablation numbers a lead) |
| C3 | **Near-duplicate rejection** before a build: compare the diff and env against already-rejected trials | lead (ShinkaEvolve) |

### D. Harness and context

| # | Change | Evidence |
|---|---|---|
| D1 | Keep pi's `edit` and keep `clone_block` and `replace_range` as additions; do not adopt line-hash editing | hashline hurts Python (95% to 70%, 90% to 85%, 65% to 50% across three models) and is neutral on TypeScript and Rust (verified); matches our bench (+35% input) |
| D2 | A **lever backlog as JSON** where the agent may only change a lever's status, planned at session start from the roofline and the knowledge base; one session per lever, with the ledger as the handoff | Anthropic's long-running-agent harness: JSON feature list with a status-only field, progress file, git log, start by running the end-to-end test (verified) |
| D3 | **Per-feature switches** (`features` in `loom-distro.json`) so each tool and extension can be turned off for ablation | no public head-to-head harness ablation exists for kernel work; component effects vary by model, and stacking scaffolds can hurt (abstract-level for 2609.20804; the stacking result is a lead) |
| D4 | Track the **cache-read share** and count compactions that invalidate the prompt cache; a target of 90% or more of input tokens read from cache | lead (Codex write-up); our compaction changes the prefix, so this cost is unmeasured |
| D5 | Companion triggers modelled on the advisor pattern: suggest a consult before committing to an approach, when an error recurs, and before finish; never run automatically (a consult multiplies tokens) | lead (Anthropic advisor tool and multi-agent write-ups) |
| D6 | For a **local** agent: keep outcome-level tools, add a persistent plan scaffold (D2 is the plan), return tool errors as observations, append post-edit syntax diagnostics (we already roll back invalid Python) | lead for the quoted point gains (2609.20804 abstract confirms the study, not the numbers) |

### E. Memory sharing, with a correction

vLLM's sleep mode (verified) offloads weights to CPU memory at level 1 and discards weights and KV at level 2.
On a unified-memory APU, offloading to CPU memory frees nothing, so level 1 would not share memory here, and
level 2 equals our cold swap. loom-serve's `--parameter_idle_ms` (weights released, sessions kept) remains the
better path if it behaves as its help text says. That is still unverified on hardware: `bench/memshare-check.py`
on a dedicated test machine settles it, and llama-swap's `matrix` with eviction costs is the ready-made
controller if both models run under llama.cpp.

### What the research does not cover

No published harness targets a custom MLIR-like IR on gfx1151 (AMD's GEAK V3 validates RDNA4, not RDNA3.5);
APU-specific timing noise is unstudied beyond memory-latency measurements; and nothing measures context and
edit overhead per kept win. Our tier-2 and tier-3 evals, with D3's switches, are how we measure those.

### Suggested order

1. A1-A4 and A8 together (one change to `lib/stats.ts` and the trial's rounds; the tests already pin the decision
   rule), then A5-A7.
2. B1-B2 as a real `loom_profile` internal, and B3 plus B6 in the guard.
3. D3 (switches), then the tier-2 evals, which also settle E.
4. C1 and D2 together, since the queue needs a plan of what to queue.

## How we know it worked

Re-run `tools/session-stats.py` on the next long optimization session and compare:

| KPI | Now | Target |
|---|---|---|
| p95 output tokens per turn | >8k on 38 turns | under 4k |
| `edit` failure rate | 17% | under 5% |
| mean context | 373k | under 200k |
| cost per 1,000 turns | about $67 | under $30 |
| hours blocked in bash polling | 7.6 h | under 1 h |

## Suggested order

1. Config only: git init, compaction override, `httpIdleTimeoutMs`, `AGENTS.loom.md`.
2. Foundation libs with tests: config, exec guard, ledger, stats, jobs.
3. `job.ts`, `loom_serve` (ownership model), `loom_variant` with the cheapest-first stages, ledger.
4. `loom_kernels` and `loom_profile` parsers (fixtures only until the GPU is free).
5. `edit-economy.ts` (`clone_block`, `loom_symbol`, failure hints, budget nudge) and its replay benchmark.
6. `loom-guard.ts` (rules, loop breaker, budget), `orientation.ts`, `consult.ts`.
7. Remote test machines: a separate, optional package built on `loom-distro/api` (not in this repo).
8. `loom-run` headless driver (one session per lever), then tier 2 and 3 evals on lab machines.
