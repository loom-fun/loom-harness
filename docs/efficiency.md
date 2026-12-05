# Token efficiency without stifling the agent

Status: proposal (2026-11-22). Inputs: the two Inkling-2 pi sessions measured with `tools/token-cost.py`, a check of
this repo's hooks, and three literature surveys (DeepSeek V4.1 Flash). Claims checked in the primary source are marked
(verified); the rest (lead).

The rule: **cut what is re-sent, never what is thought.** Almost all spend in a long optimization session is the
context being re-sent on every request; the agent's reasoning and its novel ideas are a small share. So the harness
saves by keeping the context small, stable and cached, and by doing the measurement work itself. It does not cap
thinking, shorten designs or ration trials by default.

## 1. Where the tokens went (Inkling-2, main-model at xhigh)

| | Session 1 | Session 2 |
|---|---|---|
| requests | 723 (+93 Opus consults) | 908 |
| input re-sent from cache | 204M | 317M |
| uncached input | 16.6M | 13.0M |
| output | 0.8M | 1.2M |
| context per request, median / p90 / max | 308k / 549k / 801k | 335k / 656k / 842k |
| recorded cost | $61.65 + $7.62 Opus | $57.01 |
| uncached input caused by requests after an idle gap > 5 min | 45% (31 requests) | 41% (51 requests) |

- **The recorded cost excludes cached input.** `~/.pi/agent/models.json` prices `cacheRead` at 0 for the gateway
  models, so 204M and 317M cached tokens cost "nothing" in pi's accounting. At a typical 0.1x of input that would be
  about $60 and $95 more. Fix the price table before comparing runs.
- **The gateway's cache, measured (2026-11-24, an OpenAI-compatible gateway):**
  - **Lifetime.** The implicit prompt cache lives 1.5 to 2 minutes idle, not 5. On fresh ~30k-token prefixes, the
    cached share after 0.5, 1 and 1.5 min idle was full; after 2, 2.5, 3, 5 and 8 min it was 0.
  - **Price.** Cached input costs $0.15/M against $3.00/M uncached (5%). Derived from the gateway's own
    `usage.total_cost`, with a 1-token output cap so output and thinking are negligible: $0.2129 for 70,966 uncached
    tokens; $0.0165 for 68,917 cached plus 2,049 uncached. This matches Google's list price. (An earlier $0.37/M
    folded output cost into input and was wrong.)
  - **What breaks the prefix.** A system message in the middle of the conversation is never cached. A change at the
    end of the leading system prompt keeps only the system part cached: the conversation after it is re-read.
  - **Keep-alive.** It would need a refresh every ~1.3 min, and a miss costs as much as about 19 refreshes, so it
    breaks even at a wait of about 25 minutes. Trial waits are 20-40. The user chose not to build one; an ETA-bounded
    keep-alive (warm only when the result is due within ~25 min) is parked.
  - **Rules.** Standing rules therefore reach the agent as messages and enter the system prompt only at a compaction
    (lib/prompt.ts, extensions/supervise.ts).
- **Most of the re-sent tool traffic is the measurement loop.** Of session 2's bash output, build, benchmark,
  profile, gate and server commands make up about 70% of what was re-sent (the classifier is a regex over the
  command, so this is approximate). `loom_try` replaces this with one report of about 600 characters.
- **Long tool calls are expensive twice:** edit and bash arguments were 27% of re-sent tool traffic. Edit economy
  targets this (replay estimate: -58% characters).
- **Large results:** results over 10k characters were 6-8% of results and 37-48% of re-sent tool tokens. Capping
  results at 8k characters would save at most 6-9% of input, before the re-reads a cap causes.
- **Opus consults** spent two thirds of their cost on cache writes (642k tokens written over 93 requests): a consult
  that is asked once pays the write premium without many reads.

## 2. What the literature says

- **Cache-stable layout:** 41-80% lower API cost over 500 agent sessions, by keeping the prefix immutable and dynamic
  content last (verified, arXiv 2601.06007). Cached reads cost 0.1x of input (0.05x on Opus 5.5); writes 1.25x
  (5 min TTL) or 2x (1 h). Anthropic's cache lives 5 min, refreshed on read; changing tools, system prompt, model,
  effort or thinking invalidates it (verified, Anthropic docs). Gemini 4 only re-caches when a request adds at least
  about 2,050 tokens (verified, Gemini docs).
- **Observation masking** (replace old tool output with a placeholder) cut cost 52-56% with equal or better solve
  rate on SWE-bench, but cost 9.9 points of solve rate for one thinking model (verified, arXiv 2508.21433).
  Summarizing instead made trajectories 15% longer. Masking every turn breaks the cache; masking must be batched
  (lead: about 2.6x raw cost when masking per turn with caching priced).
- **Interpreted feedback beats raw logs for kernels:** raw profiler counters did worse than no feedback, interpreted
  diagnostics better (lead, KernelPro arXiv 2606.26453). KernelAgent's profile, diagnose, prescribe loop with written
  reflections reached 2.02x geomean on KernelBench L1 (verified, blog 2026-03-06).
- **Spend buys little past a point:** agents cost $600-3,300 per 1% NanoGPT speedup against about $2,500 for a human,
  and only 50-60% of top-model gains were judged mergeable (verified, METR 2026-07-21). Effort tiering (start low,
  escalate on failure) matched fixed top effort at far lower cost (lead, arXiv 2610.34491), but no study measures it
  on kernel work.
- **The GPU, not the context, sets the wall clock:** a profiled kernel agent kept its GPU busy 3.4% of the time
  (verified, KREX arXiv 2609.30057). Cheap screening before expensive measurement saved up to 48% of optimization
  time (verified abstract, KernelBrain arXiv 2608.02611).
- **Nobody has measured whether cost cuts reduce the novelty of optimizations found.** So every cut below is judged
  by trials-to-target and kept wins per model, not by tokens alone.

## 3. What the harness already does right (checked in this repo)

- Tools are deactivated only at session start (`lib/features.ts:21`); nothing changes the tool list mid-session.
- Injections are appended: job and trial results (`followUp`), budget and checkpoint (`steer`), orientation after
  compaction (`nextTurn`). `tool_result` hooks append notes to the current result only. The memshare request hook
  does not rewrite the payload.
- Fixed cost is small: all 13 harness tools come to about 1.8k tokens; AGENTS and SKILL text about 0.7k. Not worth
  trimming.

## 4. Plan, by expected saving

| # | Change | Expected saving | Risk to exploration | State |
|---|---|---|---|---|
| 1 | Compaction at 200k soft / 350k hard with a ledger-built summary (sessions ran at a 335k median, 842k max) | re-sent volume to about 36% (compaction-sim) | lost details; mitigated by the checkpoint, `loom_note` and the handoff | built; to verify on a real session |
| 2 | Measurement through `loom_try`: compact interpreted report, raw logs in the trace store by path | most of the ~70% of bash traffic that was build, bench and profile | none if the raw log stays one read away | built |
| 3 | Price table: report cached input at its real price; `token-cost.py` per session and per trial | makes every other row measurable | none | tool built; prices need the gateway's real rates |
| 4 | Idle gaps: keep the agent working during trials (async), and before a wait longer than the cache TTL with a large context, compact first so the cold re-send is small | most of the 41-45% of uncached input (48% in the third session) | compaction at a natural boundary is the safe point | built: when the agent goes idle with a trial in flight expected to outlast `compaction.cacheTtlMin` (from the ledger's typical trial time) and at least `compaction.beforeWaitTokens` (100k) of context, it asks for a checkpoint on the warm cache, then compacts; never with a message already queued. Off for a local agent |
| 5 | Batched masking: at each compaction, replace build, bench and profile outputs whose trial is in the ledger with a one-line pointer | at most about 1.5%: pi keeps only the last 20k tokens through a compaction, so there is little left to mask | low | not built: not worth it (measured 2026-11-23) |
| 6 | Result caps with spill: over 8k characters keep head, tail and error lines, store the full output in the trace store with a path | measured per tool (`token-cost.py --cap`): bash 2.4-4.2%, read 2.8-4.0% of input, before re-reads. Most large bash output was build, bench and profile, which `loom_try` already reduces to one report | hides the failing line; capping reads forces re-reads | not built: the bash share left after `loom_try` is small; revisit if a session shows otherwise |
| 7 | Edit economy: line-range edits and clone-and-modify instead of retyped blocks | -58% edit characters (replay) | none measured | built |
| 8 | Consults: routine reading (logs, searches) goes to a cheap subagent that returns a summary; the state packet replaces retyped numbers | the state packet cuts brief size. Skipping the cache would cost more: a consult averaged 4.4 requests and its 49.7M cached reads would be billed as full input | subagent misses context; the main agent keeps design and decisions | built (companions); skip-caching dropped |
| 9 | Effort per phase, not per turn (changing effort breaks the cache): lower effort for mechanical phases (finish, cleanup) only after an A/B on two agent models | unknown for kernel work | highest: design needs depth. Off by default | proposed, needs an A/B |

Not proposed: capping thinking during design, limiting trials by count, or running candidates in parallel on the
one GPU (sharing inflates timing by up to 3.9% for short kernels, above our 1% floor).

## 5. How we know it worked

Per session and per agent model: dollars and tokens per kept win, trials and GPU-minutes to reach the target, cache hit
rate, and the number of distinct principles tried (the novelty check). A change is kept only if cost per kept win falls
and neither trials-to-target nor principles tried get worse, on the worst agent model rather than the average.
