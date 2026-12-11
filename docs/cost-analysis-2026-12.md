# Where the money went: 2026-11-29 to 2026-12-06

Status: analysis (2026-12-06). Source: every pi and Claude Code session file on this machine modified since 2026-11-25
(475 files, 107k requests), repriced from the raw token counts. Days are UTC, as on the gateway dashboard.

## Method and calibration

Reproduce or rerun for another period with `python3 tools/cost-week.py --since 2026-11-29 --until 2026-12-07`
(stdlib only; prices from ~/.pi/agent/models.json). The replays in sections 7 and 9 were one-off counterfactuals
and are not in the tool.

pi's recorded cost is wrong for most gateway models: `~/.pi/agent/models.json` prices `cacheRead` at 0 for everything
except main-model. So every request is repriced from its token counts at main-model's gateway rates: $3/M
uncached input, $0.15/M cached input, $15/M output (docs/efficiency.md measured these).

That reproduces the dashboard: 12-04 comes to $2,816 against the dashboard's $2,853, and 12-03 and 12-05 match to within a
few percent. The breakdown below therefore accounts for the bill.

## 1. By model

| model | requests | uncached in | cached in | output | cost (week) |
|---|---|---|---|---|---|
| main-model (pi agents) | 67,086 | 1,462M | 20,515M | 76M | **$8,556** |
| claude-opus-5-5 (Claude Code overseer/supervisor) | 21,703 | 2M | 8,487M | 12M | dashboard: $150-290/day |
| DeepSeek, gpt-6.1-sol, Opus via pi | ~2,200 | 55M | 240M | 4M | < $40 |

main-model is about 90% of the spend. Everything below is about it unless stated otherwise.

Neon by day: 11-29 $314, 11-30 $327, 12-01 $588, 12-02 $733, **12-03 $2,073, 12-04 $2,816, 12-05 $1,557**, 12-06
(partial) $149.

## 2. Input or output? Input: 87%

| component | $ | share |
|---|---|---|
| uncached input | 4,368 | 51% |
| cached input (cache reads) | 3,049 | 36% |
| output (including thinking at xhigh) | 1,139 | 13% |

Output is not the problem. Input is, and it splits into two drivers:

- **Context size** drives the cache reads. The median request carries 317k tokens of context (p90 556k, p99 635k).
  Requests above 200k are 87% of the cost.
- **Cache misses** drive the uncached input. Only $792 of the $4,368 is genuinely new content (tool results and the
  user's messages). The rest re-sends the whole context.

## 3. Where the uncached $4,368 went

| cause | requests | $ | share of uncached |
|---|---|---|---|
| new content per turn (unavoidable) | 60,867 | 792 | 18% |
| **cold re-send after an idle gap > 2 min** (cache expired) | 1,584 | 1,663 | 38% |
| **provider-side miss on a hot cache** (idle ≤ 2 min, median 0 s) | 2,228 | 1,841 | 42% |
| first request / just after a compaction | 378 | 72 | 2% |

### Cold re-sends after an idle gap: $1,663

The gateway's implicit cache lives 1.5-2 minutes (docs/efficiency.md). Hit rate by idle gap: 96% under 15 s, 88% at
1-2 min, 76% at 3-5 min, 57% at 10-30 min, 23% over 30 min. What the agent was doing during the gap:

| what preceded the wake-up | requests | $ | idle median / p90 |
|---|---|---|---|
| **a blocking bash call** (the agent waited inside the tool) | 2,724 | 895 | 5.5 / 16.7 min |
| **a "user" message**, mostly overseer/supervisor broadcasts | 1,218 | 569 | 9.0 / 37.7 min |
| a job or trial result woke it | 627 | 178 | 7.1 / 20.0 min |
| inbox, other injections, `job_status` waits | ~330 | 100 | |

(This table counts every request after an idle gap over 2 minutes, partial hits included, so it sums a little higher.)

- **Blocking bash is mostly sleeping.** Of 3,446 bash calls over 2 minutes, 1,351 are `sleep` or polling loops
  (`sleep 300; check`, `for i in $(seq 1 36); do if [ -f ...`, a lab tool's `wait`). That is 232 hours of blocked session
  time. The others are synchronous benchmarks (86 h), gates (50 h), builds, servers, profiling and ssh. Each wake-up
  re-sends a 300-400k context cold, about $1.
- **Broadcasts wake every lane.** Messages such as "Dev push NN is LIVE", "CREDIT RULE", "FINISH RULE", "POLICY
  CHANGE" and "URGENT SYSTEM RULE" go to 15-20 idle lanes at once. Each one pays a cold re-send.
- Waiting on harness jobs and trials, the designed path, is the smallest part.

### Provider-side misses on a hot cache: $1,841

2.2% of requests sent within seconds of the previous one still miss the cache entirely. The rate rises to 5-10% in the
busiest half-hours (e.g. 12-05 21:00-23:00 UTC, 12-04 05:30-06:30). They follow an ordinary tool result, not a
harness injection, and do not depend on context size. The harness does not cause them, but each one re-sends the
whole context, so their cost scales with context size. Smaller contexts are the only lever.

## 4. Why contexts are so large

- **Most sessions compact at about 650k.** pi's own auto-compaction fires at contextWindow (1,048k) − `reserveTokens`
  (400k, the neon override in `~/.pi/agent/settings.json`). Compactions in the top 40 sessions: median tokensBefore
  610k. The harness's 200k/350k defaults applied nowhere: the qwen38dual lanes override them to 600k/680k, inkling2 to
  400k/450k, and the qwen38flash/qwen4 lanes ran without the harness at all.
- **A compaction only gets back to about 100k.** The next request carries the ~6k summary, ~56k chars (likely 70k+
  tokens) of recent messages kept by `keepRecentTokens: 40000`, and the 10-15k system prompt. A fresh session reads
  its way from 10k to 100k within 5 requests and to 140k by request 10.
- So contexts sawtooth between about 100k and 650k, with a median of 335k.

## 5. Who spent it

| population | sessions | requests | cost | $/request | cold re-sends |
|---|---|---|---|---|---|
| **plain pi, no harness** (qwen38flash and qwen4 lanes, loom-distro, agents-clean, pi-subagents) | 119 | 32,866 | **$5,237 (61%)** | $0.159 | 26% of their cost |
| harness lanes (inkling2, qwen38dual) | 15 | 32,191 | $3,320 (39%) | $0.103 | 12% of their cost |

- The harness lanes cost 35% less per request. Async jobs, checkpoints and the wait logic already help.
- **Concurrency is the multiplier.** The weekly total is spread over about 35 workspaces, none above 8%. Concurrent
  sessions per hour went from a maximum of 4-5 (11-29, 11-30) to 17-23 (12-01 onward). The 3-4x jump in daily spend
  follows the lane count, not a change in behaviour per lane.
- The top single sessions: inkling2 $518 (76 h, 58 compactions), qwen-declong $491, dual-platform $456,
  dual-gfx1201 $401, qwen-deckern $393, loom-distro $386.

## 6. The Opus overseer

The Claude Code sessions in `~/Projects/loom` (the overseer/supervisor) made 3,000-4,600 requests a day at a mean
context of about 490k, reading 1.5-2.2B cached tokens a day. That is the same big-context polling pattern as the
lanes. Repriced at Opus gateway rates it comes out higher than the dashboard's $150-290/day, so some of it is probably
not billed through the gateway. Its token volume is reliable; its dollar figure is not.

## 7. What changes would save (replay of the week)

The week's actual request stream, replayed under other context policies. Each request keeps its new content, output
and miss pattern; only the context it rides on changes. The replay of the recorded policy comes to $8,830 (actual
$8,556).

| policy | cost | change |
|---|---|---|
| as recorded | $8,830 | |
| context capped at 200k (restart at 40k at the cap) | $5,260 | −40% |
| context capped at 150k | $5,176 | −41% |
| fresh session at every idle > 5 min, 30k base | $5,910 | −33% |
| fresh session at every idle > 10 min, 30k base | $6,492 | −27% |
| fresh session at idle > 10 min + 150k cap, 40k base | $5,148 | −42% |
| **as above but a fresh session costs what it does today** (80k base, re-reads 60k over 8 requests) | $8,025-8,639 | **−2 to −9%** |

- **The saving depends almost entirely on how cheaply a fresh session gets oriented.** With today's orientation
  (~100k within 5 requests) ephemeral sessions save little. With a 30-40k start and little re-reading they save a
  third or more. Better notes and handoffs are the core of the design, not a side issue.
- A fresh session at a long wait costs almost nothing extra: the cache is cold anyway, so a cold 40k replaces a cold
  350k.
- Smaller contexts also shrink the provider-side misses, the largest uncached item, at no extra cost.
- For this to happen, the agent has to go idle during waits rather than sleep inside bash. That is also a
  precondition for discarding the session.

## 8. Ranked: where the money is

1. Context size (median 335k): about $3,000 of cache reads, plus it multiplies every miss. Root cause: compaction at
   ~650k and a ~100k floor after it.
2. Provider-side misses on a hot cache: $1,841. Not ours to fix; proportional to context size.
3. Cold re-sends after waits: $1,663. More than half is agents sleeping in bash and overseer broadcasts.
4. Output: $1,139 (13%).
5. Concurrency: 17-23 lanes at once from 12-01 multiplies all of the above.

## 9. Savings that keep the 600k compaction (round 2)

The user's constraint (2026-12-06): no compaction before 600k; long sessions stay. Savings must cost nothing in
performance, or very little. Each saving below is for the week's neon spend ($8,556) unless stated otherwise. The rows
overlap, so they do not add up.

### What the requests were doing

| activity of the request (by the tools it called) | requests | $ | share |
|---|---|---|---|
| run, build, bench, gate, poll (bash that is not a search) | 28,367 | 3,968 | 46% |
| edit, write | 10,141 | 1,753 | 20% |
| read, search | 16,897 | 1,732 | 20% |
| harness tools (job_status, todo, loom_note, loom_try, ...) | 5,467 | 698 | 8% |
| thinking or answering with no tool call | 4,185 | 405 | 5% |

Two thirds of the money goes on execution turns. Each one carries the full 335k context, which execution does not
need.

### Candidates

| # | change | saving | performance cost | notes |
|---|---|---|---|---|
| A | **The main agent (neon) delegates implementation episodes to fresh subagents** (edit, build, bench, gate runs of 3+ requests) with a detailed brief. They return a summary and the paths to full logs | neon subagent **−15%**. the implementer model **−26%** (−20% if it needs 1.5x the steps). Flash −35% | neon subagent: about none (same model; the main agent keeps every decision). the implementer model and flash: unknown, needs an A/B | The main session reaches 600k later, so sessions run longer. The cold re-sends of waits move into small contexts. Also delegating read/search: −42 to −54% with implCompanion, but that takes code understanding away from the main agent. Not recommended |
| B | **Waiting without polling**: a harness wait that blocks with no model turn until the job ends; `sleep` loops in bash become that wait | **$491** (intermediate poll wake-ups; 2,046 requests) | none | 93% of it is in the lanes that ran without the harness. It is also needed before A: the agent must hand off waits, not sleep through them |
| C | **Deferred broadcasts**: overseer and supervisor messages that are not urgent wait in the lane's inbox until its next natural wake-up instead of waking it | up to **$569** of cold re-sends (1,218 wake-ups; urgent ones still go at once) | none for non-urgent rules | Today one broadcast wakes 15-20 idle lanes |
| D | **Overseer checks**: scheduled checks run as a script (tmux and ssh capture, diff against the last check) and wake Opus only when something changed. Or they run in a fresh small subagent | ≥ 26% of the overseer's cache reads (scheduled checks); peer notifications are another 26% | none | Each check is about 3.5 requests at a 540k context |
| E | **Spill large tool results**: over 16k characters, keep head, tail and error lines and store the full output on disk | **$244** (3%) | very small (one read away) | At 8k: $566, but that starts hiding output the agent uses |
| F | **ETA-bounded keep-warm** (built, off: `keepWarm.enabled`, pi `cacheWarming` and the model's `promptCache`) | at most **$453** with perfect knowledge of each wait; realistically $150-250 | none | Warming blindly loses money at every window: a 45 s refresh at 350k costs ~$0.08 and short waits mostly hit anyway |
| G | **Put the plain-pi lanes on the harness** | they cost $0.159 against $0.103 per request | none | Mostly B, C and the existing async jobs |
| H | **Questions for the gateway team** (free to ask): why 2.2-10% of hot requests miss the cache (sticky routing, `prompt_cache_key`); whether Gemini's stateful mode or explicit context caching is available; the real cached price for each model | hot misses are **$1,841** | none | The largest single item that the harness cannot reach |

### Rejected

- **Stripping thought signatures.** About 20% of every context is thought signatures, embedded in the tool-call IDs
  (`call_…||thought_signature||<base64>`; median ID 776 chars, p90 7,256). They are billed at about 0.14 tokens per
  character (regression of the per-step token growth, R² 0.97); thinking text is not re-sent. Google: "You MUST
  always resend all thought blocks exactly as they were received … should NOT remove or modify thought blocks from the
  history." Not trade-off-free.
- Lower thinking effort, earlier compaction, ephemeral main sessions: these cost performance or long context.

### Ephemeral sessions, revisited

Under the 600k constraint, the ephemeral idea fits best one level down. The main agent stays long-lived. The
subagents are the ephemeral sessions: fresh, started from a brief, discarded after their episode. They pay for waits
and build logs at a small context. The handoff work the first round called necessary (good briefs, structured
results, logs on disk) is the same work.

## 10. Built (2026-12-06, branch cost-ephemeral-sessions)

| item | where | switch |
|---|---|---|
| A, implementer: `loom_implement` hands a decided change to the `implementer` companion (write tools, guard and spill loaded, fresh context, structured report); the main agent's edits and `loom_try` wait while it runs | extensions/companion.ts, lib/companion.ts | `implement.enabled` (on); model `companions.implementer.model` (default piModel; set `provider/implementer-model` for Neon workspaces) |
| B, no waiting by sleeping: bash sleep waits refused; `job_status` waits up to an hour; the long-tool watchdog ignores `job_status` waits | lib/guard.ts sleepWait, extensions/jobs.ts | `rules.maxSleepS` (60), `jobs.maxWaitS` (3600) |
| C, deferred messages: `loom-pi tell --wake` and non-urgent mail ride on the next wake-up | lib/inbox.ts, extensions/supervise.ts, lib/mail.ts | `supervise.wakeMaxHoldMin` (120) |
| D, overseer digest: `loom-pi digest --changed WORKSPACE...` | lib/digest.ts, scripts/launch.mjs | none; the overseer's check prompts must call it |
| E, spill results over 16k characters | lib/spill.ts, extensions/spill.ts | `spill` (on, maxChars 16000) |

Not built: F (keep-warm is already built and off; the replay says it pays at most $453 a week with perfect knowledge
of each wait), G (an operational change: start the plain-pi lanes with `loom-pi`), H (questions for the gateway team).
The effect of A on kept wins is unmeasured: compare workspaces with `implement.enabled` on and off.
