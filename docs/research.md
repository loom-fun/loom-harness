# Research notes: what the literature says about harnesses for performance optimization

Method. Six researchers (DeepSeek V4.1 Flash, web search plus page extraction) surveyed one slice each:
kernel-optimization systems, long-running agent harnesses, noisy benchmarking, search strategies and
anti-cheating, profiler feedback, and local-model and companion patterns. Their reports contain real papers
with embellished or unconfirmed details, so every claim used below was checked against the source where
possible. Labels:

- **[verified]**: confirmed in the source text itself.
- **[abstract]**: the paper and its headline claim are confirmed from the abstract page; specific numbers in the
  body were not checked.
- **[unverified]**: reported by a researcher, not opened by me. Treat as a lead, not a fact.
- **[corrected]**: the researcher's claim was wrong or overstated; the correction is stated.

Checked 2026-11-23. Dates are arXiv or page dates.

## Verified sources

| Source | What was confirmed | Label |
|---|---|---|
| CUDA-L1, arXiv 2507.14111 v13 (2026-11-11), full text | Dedicated, exclusively allocated GPU ("shared GPU usage leads to significantly higher variance... even when utilization appears low"); paired reference and candidate runs with randomized order in each round; a 30-minute measurement window; 7 buckets, discard evaluations with inter-bucket variance above 0.005; median of bucket averages; conservative rounding toward 1.0 (1.118 becomes 1.11); strict verification: any speedup above 3x, or above twice the previous maximum, is re-measured on a different GPU of the same type and accepted only if it differs by under 10%; RL discovered a timing exploit with extra CUDA streams that produced a reported 18x speedup that was entirely artificial | verified. The "82 of 250 kernels" count a researcher reported was not found. |
| Dr. Kernel / KernelGYM, arXiv 2602.05885 (2026-02-05) | RL for Triton kernels; reward-hacking checks in the training environment; "lazy optimization" (trivial correctness over real speedup) | abstract. The researcher's term "decoy kernels" is not on the page. |
| KernelPro, arXiv 2606.26453 (2026-06-24) | Micro-profiling tools interpreted for the model beat raw metrics (p < 0.0001) | abstract. The specific multipliers a researcher quoted (4.00x vs 1.77x, raw counters worse than none) are not in the abstract: unverified. |
| Speed-of-light guidance paper, arXiv 2603.29010 (2026-03-30) | SOL-guided budgeting saves 19-43% of tokens while retaining at least 95% of geomean speedup; 1.68x efficiency gain; SOL analysis helps detect benchmark gaming | verified (abstract). The name "MANTIS" and a ">10% below SOL" threshold are not on the page. |
| CudaForge, arXiv 2511.01884 (2025-10-23) | Hardware feedback; 97.6% correctness, 1.68x average speedup, about 26.5 minutes and $0.3 per kernel | verified (abstract). The "24 curated metrics beat the full set" detail is unverified. |
| GEAK V3 blog (AMD, 2026-07-20) | Validated on MI300X, MI355X and RDNA4 (gfx1201) | **corrected**: a researcher said it validates gfx1151; the page does not. A Cascaded Evaluator and `max_perf_debug_num` are described for v1, not on the v3 page. |
| AgentKernelArena (AMD blog, 2026-07-03) | Score = 20 (compile) + 100 (correctness) + 100 x speedup; each run in an isolated workspace | verified |
| KernelEvolve, arXiv 2512.23236 (v4 2026-07-06) | Meta's agentic kernel framework; 100% pass on KernelBench's 250 problems | abstract. MCTS/evolution is not named in the abstract. |
| METR, "Measuring Automated Kernel Engineering" (2025-02-14) | Same models: 1.81x with a parallel-tree-search agent (8 attempts in parallel) vs 1.05x on the original KernelBench setup | verified, **with a caveat**: the post attributes it to scaffolding, prompt tuning and more test-time compute together, so it is not evidence that scaffolding alone did it. |
| Anthropic, "Managing context" (2025-09-29) | Context editing plus memory tool +39% over baseline, editing alone +29%, 84% fewer tokens in a 100-turn evaluation | verified; the evaluation's size and metric are not given. |
| Anthropic, "Effective harnesses for long-running agents" (2025-11-26) | Initializer agent plus coding agent; a progress file; a JSON feature list where only a `passes` status may be edited (chosen because the model is less likely to overwrite JSON than Markdown); `init.sh`; each session starts from git log and progress files and runs an end-to-end test | verified |
| nwyin, hashline vs replace edit benchmark (2026-03-23) | Hashline (line-hash anchored edits) hurts Python (e.g. 95% to 70%, 90% to 85%, 65% to 50% across three models), roughly neutral on TypeScript and Rust; small n; about half of replace failures were hallucinated content | verified. Matches our own bench: hashline cost 35% more input, so pi's `edit` stays. |
| Darwin Godel Machine, arXiv 2505.22954 | SWE-bench 20.0% to 50.0% with an archive of agents | abstract. The ablation numbers a researcher quoted (greedy 39.7%, no archive 23.0%) are not on the page: unverified. |
| "An Empirical Study of Harness Design for Coding Agents", arXiv 2609.20804 (2026-09-17) | Harness ablation over planning, action space and context management across four models, 176 matched settings | abstract (qualitative). The point gains a researcher quoted are unverified. |
| MongoDB, "Using Change Point Detection to Find Performance Regressions" (2023-01-30) | A fixed 10% threshold missed small regressions, flagged noisy tests, and flagged real changes at the wrong time; they moved to change-point detection to find *which change* altered performance | verified. The algorithm name (E-Divisive Means) is not on the page. |
| Chips and Cheese, "Strix Halo's Memory Subsystem" (2025-10-31) | CPU memory latency of about 140 ns rises to about 200 ns in games and passes 300 ns at one point under GPU load; cross-CCX latency 100-120 ns; Infinity Cache just under 1 TB/s; DRAM theoretically 256 GB/s | verified. A "215 GB/s sustained DRAM" figure a researcher quoted is not on the page. |
| Chen and Revels, arXiv 1608.04295 (2016-08-15) | A benchmarking strategy robust to timer error and OS jitter, used in CI (BenchmarkTools.jl) | abstract. That it recommends the **minimum** as the estimator is not in the abstract: unverified. |
| vLLM sleep mode docs | Level 1 offloads weights to CPU memory and discards the KV cache; level 2 discards weights and KV; selective wake-up by tag; HTTP endpoints in dev mode; supports ROCm | verified. **Implication for us**: on a unified-memory APU, "offload to CPU memory" frees nothing, so level 1 does not share memory; level 2 is equivalent to our cold swap. |

## Reported but not opened (leads)

ShinkaEvolve (parent sampling, embedding-based novelty rejection); KernelFoundry (quality-diversity over
kernel descriptors, 2603.12440); AIDE tree-search numbers; Makora's reward-hack classifier; Sakana's
robust-kbench; the "harness problem" hashline blog (stencil.so); OpenAI's Codex agent-loop and
harness-engineering posts; Claude Code context-window and best-practices docs; Anthropic's advisor tool;
llama-swap and Ollama keep-alive behavior; 2605.05716 (stacking scaffold components can hurt),
2603.13404, RAG-MCP; PEAR (flagged withdrawn). Mozilla's sheriffing wiki (t-test plus magnitude threshold), Kalibera and Jones (rigorous benchmarking in reasonable time), Hyperband, always-valid sequential inference, Triton's `do_bench` quantiles, AMD SMI violation counters.

## What this changes in our design

See DESIGN.md, "Improvements from the research", for the prioritized list. The headline points:

1. **Outlier confirmation** (CUDA-L1, verified): a suspiciously large win is re-measured fresh before it is kept.
2. **Abstain instead of decide when the spread is large** (CUDA-L1's variance discard, verified): rerun, do not
   call it noise.
3. **Interpreted feedback, not raw counters** (KernelPro, abstract): a ranked diagnosis with 3-4 witnesses.
4. **Roofline gap and a stop rule** (SOL paper, verified): steer and budget by distance to the ceiling.
5. **Same-failure streaks** trigger a change of approach or a companion consult.
6. **Protected gate files and an "it actually ran" check** against reward hacking (Dr. Kernel, CUDA-L1).
7. **A parallel variant queue** when the GPU is idle or a lever is a parameter grid (METR: 8 parallel attempts,
   confounded with extra compute).
8. **Per-feature switches** so each harness feature can be ablated; the literature has no head-to-head harness
   ablation on kernel work, and stacking scaffolds can hurt (unverified).

Gaps the literature does not cover: any harness for a custom MLIR-like IR on gfx1151; APU-specific timing noise
(shared GTT, thermal and fabric-clock behavior); the cost per kept win of context and edit overhead. Our tier-2
and tier-3 evals are how we measure those ourselves.
