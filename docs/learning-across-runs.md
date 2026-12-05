# Learning across runs: the next port should find better kernels, faster

Status: proposal (2026-11-23). This replaces "self-evolving" as the focus. The harness exists to produce Loom kernels;
what it should learn is whatever makes the *next* optimization run (a new model, a new device) reach a better kernel,
including a novel one, in fewer trials. Self-healing of the test plumbing stays, as support
(`docs/self-healing-and-evolution.md`).

Inputs: three literature surveys and one extraction of lessons from the Inkling-2 run (DeepSeek V4.1 Flash), with
claims checked against sources marked (verified) and the rest (lead). Every Inkling lesson quoted below was checked
against the file it cites.

## 1. What a run should leave behind

Five kinds of knowledge, from most to least transferable:

| Kind | Example from Inkling-2 | Transfers to a new model | to a new device |
|---|---|---|---|
| **Mechanism** (why it was fast) | MoE combine was bandwidth-bound on f32 scratch; f16 plus a vec4 epilogue, 183 to 98 ms | high | medium: re-price against that device's roofline |
| **Negative result with its reason** | norm+quant fusion: -1% step here, but on Qwen3.5-0.8B norm+quant time went 160.7 to 191.2 ms (`loom-kb/topic/decode.md:131`) | high, *if the precondition is recorded* | medium: re-test, do not skip |
| **Code pattern** | f32 tensors that are bf16-exact (low 16 mantissa bits zero; 168 tensors, about 160 MB) get an exact load-time bf16 copy: -1.7% step, bit-identical (`work/inkling2/handoff.md:149,255`) | high | high (it is a data property) |
| **Device fact** | measured gfx1151 read ceiling 246-252 GB/s (verified, project-maya #3), not the 228 GB/s our roofline used | none | defines the device |
| **Tuned parameter** | prefill capacity 4096, DSpark depth 3 | low | low |

The literature agrees on the order: tuned parameters transfer least and mechanisms most; cross-vendor reuse should
strip instruction-level detail and keep the strategy (lead, KLineage arXiv 2605.28213: real paper, its numbers are
not in the abstract). Keeping trajectories *with* correctness and performance feedback and their alternative branches
raised pass rate from 55.2% to 84.6% with a 1.43x geomean speedup in KOPE (verified, arXiv 2608.25570), and managing
what is injected cut tokens from 15.9 B to 1.1 B: storing everything and dumping it into context is the failure mode.

**Contradictions are a first-class output.** The knowledge base says launches are "nearly free under graph replay"
(`loom-kb/topic/decode.md:114`); the Inkling run measured about 7 ms per step in 1,767 small dispatches
(`work/inkling2/handoff.md:217,251`). Both are probably true under different preconditions. A run that finds its
measurement disagreeing with the knowledge base should say so, with the conditions on each side.

## 2. The lever card

One record per lever, written by the harness from the ledger, completed by the agent where only it knows (the
mechanism), merged into loom-kb by its existing authoring rules (`loom-kb/topic/kb-authoring.md`: family > facet >
device > quant > topic).

```
id, run, date, model_slug, gguf_sha, cfg_sha
kind:          win | loss | gotcha | contradiction
principle:     fusion | layout | precision | pipelining | tiling | algorithm | scheduling | speculation | memory
mechanism:     one causal sentence: what the hardware or compiler did differently
binding:       the constraint before and after, from the profile (bandwidth %, TFLOP/s, drains, LDS, dispatches/step)
preconditions: arch family, facets (moe, drafted, sliding-window, hybrid-gdn, looped), quant, shapes, prior levers
effect:        per metric: before, after, unit, interval, pairs, normalized as (step ms, not tok/s, when drafting)
correctness:   bit-identical | gate tier and result | how it failed if reverted
code:          file, symbol or env choice, commit (the harness's trial ref)
scope:         what it was verified on: device key, SDK, OS
tier:          T1 bit-identical + interleaved | T2 gated, not bit-exact | T3 one session | T4 isolated kernel | T5 bound
transfer:      per axis (model, device), updated each time a later run reuses it
```

Only T1 and T2 may read as default-on in the knowledge base; T3 and T4 read "opt-in, one session"; T5 is a bound,
not a recommendation. A lever with no matching facet is invisible to `kb.py route`, so the distiller must tag
existing facets rather than invent new ones.

## 3. Using it: seeding the next run

At session start, after measuring the device (A/A noise floor, read-bandwidth ceiling, available memory):

1. Route by model and device (the knowledge base already does this).
2. Build a **lever backlog**: applicable cards ranked by (roofline gap of the kernel family they touch) x (transfer
   prior for this model and device) x (tier). Losses come first as a "do not repeat without the precondition changed"
   list, with the condition that would make each worth re-testing.
3. Mark every card that has not been verified on this device as a hypothesis. A lever that was a win elsewhere still
   goes through the full trial.
4. `loom_status` shows the backlog's untried items, so the agent starts from the best-known ideas, not from scratch.

## 4. Novelty: getting past the familiar

- **Search collapse is common and diversity injection does not fix it.** Across 161 runs in three domains
  (including GPU-kernel optimization) 78.3% showed support for collapse to a narrow set of design principles, while
  candidates kept varying; higher temperature, multiple LLMs and web search gave limited and inconsistent benefit
  (verified, arXiv 2610.24291; the per-domain split is in the body). So: detect it, then force a structural move.
- **Detection:** every trial carries a `principle` from the fixed vocabulary above. Plateau = no new principle in the
  last N trials while results stay within noise. The streak rule already catches repeated identical failures; this
  catches repeated *kinds* of idea.
- **Escalation on plateau,** chosen by the largest unexplained gap, not by taste: the kernel family furthest from its
  floor gets a structural lever from a principle not yet tried on it (cross-kernel fusion, layout, precision,
  algorithm swap). AdaEvolve escalates local, then global, then "meta-guidance" that generates new tactics when
  progress stalls (verified, arXiv 2602.20133; effect sizes are in the body).
- **External idea sources,** with their assumptions spelled out: llama.cpp, vLLM, Composable Kernel and FlashAttention
  kernels as strategy sources, each tagged with the hardware assumption it encodes (wave size, LDS size, matrix-core
  availability), and the agent states which assumptions fail on this device before porting the idea. KernelEvolve
  retrieves per-hardware constraint documents for exactly this reason (lead).
- **The companion for breadth:** at a plateau, ask a different model family for structurally different options, not
  for a tweak (AlphaEvolve pairs a fast model for breadth with a strong one for depth, lead).

## 5. Fewer trials

- **Fidelity ladder:** compile-report resources (seconds), then a single-kernel measurement, then the interleaved
  benchmark, then the gate, so most candidates die cheaply. On the lab machine today a trial is about 33 s build,
  145 s for 3 interleaved pairs, 33 s gate and 17 s profile; the benchmark dominates.
- **Numeric knobs** (tiles, depth, split counts): successive halving over the grid with the ledger's priors, instead
  of one trial per value. Code-change levers have no cheap surrogate; they are ranked by the profile and the roofline
  gap (SOL-guided budgeting saved 19-43% of tokens at 95% of the speedup, verified, arXiv 2603.29010).
- **Cost models are a later step:** learned efficiency-over-roofline models predicted an unseen GPU generation's
  kernel latency to 12.1% error, and to 3.8% after one microbenchmark sweep on the target (verified, arXiv
  2606.28565); that the learned efficiency transfers for GEMM but not attention is in the body (lead). Useful for
  ranking, never for deciding.

## 6. What the ledger must record that it does not yet

From the Inkling extraction, the fields a distiller needs:

- the hypothesis and predicted mechanism **before** measuring, and the `principle`;
- the binding constraint before and after, from the profile (the per-kernel table already has the data);
- every generator knob and choice in effect, and the shapes (prefill capacity, context, draft depth);
- the correctness tier actually run, and how it failed if reverted;
- the scope touched: files, symbols, knobs, kernels;
- whether a loss was ablated to a bound (a loss without a bound is not reusable).

## 7. How to know it works

The metric is **trials and GPU-hours to reach a target on a new model**, and the final quality, compared with and
without the carried knowledge, on at least two agent models (a change can help a weak model and hurt a strong one).
The first test: seed a fresh run on another MoE or another device with the Inkling cards and compare against a run
without them.

## 8. First steps

1. **Seed the card store from Inkling now** (small): the 16 checked lessons as cards, tiers assigned, as a proposed
   patch to loom-kb in its own format, for a human to merge.
2. **Ledger fields** (small): `principle`, `hypothesis` and `mechanism` on `loom_try`; the harness fills knobs,
   shapes, scope and binding constraint from what it already has.
3. **End-of-run distiller** (medium): ledger to cards plus knowledge-base patch proposals and contradiction reports.
4. **Session-start backlog** (medium): route, rank, show in `loom_status`.
5. **Principle-level plateau detection and structural escalation** (medium).
6. **Fidelity ladder and knob halving** (larger; needs a single-kernel measurement path in Loom).
