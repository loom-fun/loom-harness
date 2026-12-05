# Borrowing ideas: leads from other people's kernels, with credit

Status: pipeline and clean-room check built (2026-11-23); design 2026-11-22. Inputs: nine DeepSeek V4.1 Flash research and pilot runs (four died on gateway errors;
three of those were rescued by notes they had saved), and spot checks of their citations with `gh`. Raw notes and
leads: `/tmp/kernel-leads/` (not kept in this repo).

The aim: while the optimization session runs, a cheap background pipeline finds techniques other people have
published or shipped, checks them, ranks them against the current profile, and hands the agent a few leads at a time,
each credited to its author. Leads are hypotheses; `loom_try` on our own machine is the only judge.

## 1. Where the ideas are (measured, not assumed)

Pilot on the Inkling-2 hot spots (MoE NVFP4 matvecs at 44% of GPU time, a 4-token head matvec, 1,767 dispatches per
step):

| Source | What it gave | Notes |
|---|---|---|
| **Same-hardware engines found by `gh search repos gfx1151`** | best vein: one from-scratch gfx1151 HIP engine (MoE + speculative verify) gave 8 verified leads with code, including two negative results | about 10 repos match; very high precision. Check licenses (the best one is AGPL-3.0) |
| **llama.cpp HIP/Vulkan PRs and issues** | 14 leads, mostly with gfx1151 numbers | open PRs hold the newest work; titles name new architecture families before any post |
| **Tuned tables shipped with ROCm libraries** | AMD's own search results for gfx1151: about 9,700 tuned shapes in hipBLASLt/rocBLAS, already on this machine in the llama.cpp ROCm bundle | readable with msgpack and zlib, no GPU needed |
| **AITER commits** | tuned gfx1151 Triton configs, an int8 fused-MoE path | every gfx1151 config fixes stages, waves per EU and split-K; only tiles and warps vary |
| **rocm-libraries and Triton AMD backend** | hand-tuned gfx1151 kernels (one PR: 2.2x and 10x on f32 GEMM), next-generation hardware work before announcement | high volume: filter by path and architecture names |
| **LLVM AMDGPU tablegen and MC tests** | authoritative instruction availability for gfx1151 (no FP8/FP4 math or conversion; `v_dot4_i32_iu8` signedness trap) | the first-principles source; cheap with `gh` |
| **Cross-platform papers and code** (Marlin, FLUTE, Machete, megakernels, HipKittens) | layout and dequant ideas that transfer; instruction-level tricks that do not | |
| **X, Reddit, Hacker News, blogs** | news and benchmark claims; one same-hardware write-up worth following | Reddit's JSON is blocked from this network; X needs search snippets. Code is rarely here |

## 2. The pipeline

`loom-pi scout [--max N] [--query TERM]...` (`lib/scout.ts`). Safe to run while an optimization session is going:
it uses no GPU, and each lead reaches the inbox as soon as it passes, so the next `loom_try` result can offer it.

Searching and fetching are plain code (`gh`), not a model browsing with tools: the pilot's failures (gateway errors
mid-browse, a context overflow, a content-filter block) all came from tool loops, and keeping the exact fetched text
is what makes the checks below possible. A cheap model (`scout.model`, e.g. DeepSeek V4.1 Flash) only reads, with no
tools, in three steps:

1. **Plan** (model): the champion's hot kernels from its profile -> 2 to 4 short search terms each. Kernel names are
   internal; searches need the words people put in PR titles ("mmvq", "mxfp4"). Long phrases find nothing.
2. **Search** (code): repositories that name the device (`scout.deviceTerms`), then pull requests in `scout.repos`
   that name the device or a hot kernel's terms. Sources already read (`scout/seen.jsonl`) are skipped.
3. **Fetch** (code): a PR's description, comments and diff, or a repository's README, file list and the source files
   whose paths match the terms; capped at `scout.maxSourceChars`. Provenance from the API: author login, license
   SPDX id (`NOASSERTION` when none), PR reference, date. The text is kept in `scout/sources/`.
4. **Extract** (model): up to 3 prose cards per source, for our hot kernels and device, each with 1 to 3 verbatim
   quotes from the source.
5. **Check** (code): every quote must be in the source (whitespace and markdown ignored), and the card must pass the
   ideas-only check (no code). This catches the pilot's failure mode: real links with wrong descriptions.
6. **Verify** (model, fresh context): the card without its quotes against the source: does it say what the source
   says, and does it fit the device (`scout.deviceFacts`): applies, adapt, or no. A data format the hardware lacks is
   not a reason for no (formats are decoded in software); a change to the model's outputs is (lossless only).
   Unfaithful and no-fit cards drop. The card's kernel mapping is ours, so the verifier does not see it.
7. **Inbox**: `addLeads`, credits from step 3 only; ranking against the current profile happens at delivery.

Robustness: a source is marked read only after its leads are added, so a run that dies loses at most the source in
progress, and a fetch error leaves the source for the next run. Model calls retry gateway errors with backoff; a
content-filter refusal retries once with a neutral preface, then fails that source.

First real run (2026-11-23, 4 repositories found by `gfx1151`, DeepSeek V4.1 Flash, 7 minutes, most of it paced
searches): before the extractor was told to keep our context out of the source's claims, the verifier rightly dropped
all 6 cards (our bandwidth figure and kernel names had leaked into them). After: 6 faithful cards, 2 of them lossy
(W4A4, fewer bits) and dropped by the lossless rule, 4 leads with correct credits.

Not built yet: triggers (session start, plateau, a new hot kernel), the ROCm tuning tables and LLVM ISA sources,
non-GitHub sources, and ranking by roofline gap and by which sources have paid off.

## 3. Delivery to the running agent

- Between trials, never mid-edit: leads ride on the next `loom_try` result message (already appended, so the prompt
  cache is untouched), or arrive when the agent plateaus.
- Two or three per delivery, ranked against the current profile; stale ones (kernel no longer hot) wait.
- The agent answers each: try, skip with a reason, or park. That answer and any trial outcome go back into the lead
  store, so sources and authors that produce wins on this hardware rank higher next time.

## 4. Attribution

- **Provenance on every lead:** URL, the author's GitHub login (from the API, never from the model), PR or commit and
  date, and the source's license (from the API, `NOASSERTION` when none is stated).
- **Ideas only, from every source.** hrx-loom is Apache-2.0 WITH LLVM-exception, and kits are published. Even MIT or
  Apache code would bring notice obligations, mixed-provenance files and corporate third-party review, for little gain:
  the sources are HIP, CUDA or Triton, and a Loom kernel has to be rewritten anyway (a translation of code is still a
  derivative of it). Techniques, layouts and published parameters are what we take.
- **Clean-room separation, enforced by the pipeline:** scouts and extractors read source code; lead cards carry prose
  only (mechanism, preconditions, measured effect, provenance), with no code beyond a one-line formula. The optimizing
  agent works from the card and is told not to open the source. At `loom_try`, the change's added lines are compared
  with the text the scouts fetched; a run of 3 matching lines, or 6 in all (short lines and includes ignored), is
  flagged in the result and the trace for a human to look at. It is a flag, not a rejection.
- **Exception path:** reusing actual code needs a human decision per source, a compatible license, and an entry in a
  third-party notices file. Default is no.
- **Credit follows the result:** a trial that uses a lead records its provenance in the ledger; a kept win credits it
  in the trial commit message and in a one-line comment at the kernel; `loom_finish` writes `CREDITS.md` for the
  model card. Leads tried and lost are credited in the run notes.
- **Credit the original author,** not whoever summarized the work.

## 5. Today's verified leads for Inkling-2 (credits as found)

| Lead | Source and author | License | Fit on gfx1151 |
|---|---|---|---|
| 4-row matvec reading weights once for all rows, dequant folded into two FMAs; no split-K for K <= 2560 | `shawnshekari/strixite` `kernels/linear_q8.hip` (shawnshekari, Cheblan) | AGPL-3.0: idea only | applies (same hardware) |
| Multi-column matvec must not re-dequantize weights per column (+30% end to end with speculative decoding) | llama.cpp #27062 (Eurekatic), merged | MIT | applies: check our gate+up at 1..5 tokens |
| Few-row MMQ with int8 WMMA, both half-waves must hold the same data | llama.cpp #32224 (am17an), open; from #31533 (anujj) | MIT | adapt: K=2304 qualifies, K=1152 does not |
| Pre-shuffled weights and block scales for one aligned load per lane | `gpu-mode/reference-kernels` amd_202602 moe-mxfp4 | none stated: idea only | adapt the layout, not the MFMA kernel |
| Check register spills before restructuring (256 to 104 VGPRs, -41%) | llama.cpp #31751 (ravel7524), open | MIT | applies |
| HIP graphs slower on gfx1151; fuse op pairs instead (router+topk, SwiGLU into gather) | strixite notes; llama.cpp #26301 (Annieren), #29393 (InflexCZE) | mixed | applies |
| Wave-uniform operand in scalar registers halves vector register reads; pad strides to avoid DRAM channel aliasing | rocm-libraries #14495 (mgehre-amd) | MIT | applies to the activation operand and expert strides |
| 16-entry FP4 lookup via `v_perm_b32`; unsigned int8 dot with a per-row `128*sum(a)` correction | LLVM AMDGPU tablegen and MC tests; FLUTE (arXiv 2407.10960) | Apache-2.0 with LLVM exception; paper | applies |

## 6. How we know it works

Replay: start the pipeline at the beginning of the Inkling run and check whether its leads point at the levers that
later won. Then the metric from `docs/learning-across-runs.md`: trials and GPU-hours to reach the target with and
without leads, and kept wins credited to outside sources.
