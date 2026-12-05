# The strict quality gate (quality.numericGate)

The strict quality bar for numeric changes (2026-11-26) runs at dev -> main promotion, not per trial:

1. Per trial: unchanged. The bitwise invariants and the existing gates apply; a numeric change still needs the user's
   approval to be kept (quality.needsUser holds it), but no strict gate runs per trial. Exception: a needsUser rule with
   `until: "numericGate"` (user decision 2026-11-28, qwen36's WY / chunked GDN prefill) does not wait for the user: a
   matching win is held (pendingApproval kind "numeric-gate") and job `numgate-<trial>` runs `scripts/numeric-gate.mjs
   WS --trial tN`, the strict gate against the exact build of the trial's own tree and the champion. Pass keeps it, fail
   rejects it with the gate report, a check that cannot run keeps it held (lib/approval.ts decideHeldByGate). Without
   quality.numericGate the rule waits for the user as before.
2. Dev: every kept champion releases as before.
3. Main: autoRelease.main batches (`batch: {minReleases, maxHours}`): main checks start once minReleases dev releases
   have accumulated since the last main, or maxHours have passed with at least one (lib/numericgate.ts mainBatchDue).
   Before promoting, scripts/main-promote.mjs runs the strict gate on the dev head against the exact build of its own
   tree (`referenceEnv`: the numeric knobs off) and against the current main (rebuilt from main's champion commit), then
   today's checks (full gates, self-consistency, perf vs main). The evidence records the gate and its cost.
4. On a failure the dev releases since the last main are bisected on the failing check (a binary search running only
   that check; every dev release's package is kept until main moves, `pkgsInUse.devSinceMain`), the first failing one is
   reported, main is held (`state.mainHold`, a promote-main-failed event) and a revert-or-fix item is opened for the
   agent. A check that cannot run (an instrument missing) holds main too, without a fix item. Thresholds are never relaxed.
5. Cost: every run reports GPU minutes per check (the time the GPU lock was held), build minutes, and the measurements it
   reused (ledger task `strict-gate`, `.loom-distro/numeric-gate/main-<label>.json`, the event, the evidence).

Its thresholds are constants in lib/numericgate.ts: the config may only tighten them, and a looser value refuses to run.
Every package's measurements are cached by its programs' hash (the exact arms, main, each release: the bisect and later
runs reuse them), and a comparison whose two packages have the same programs passes without measuring. Each GPU block
holds the GPU lock on its own for at most `blockMin` (<= 15) minutes. `loom-pi numeric [LABEL]` runs the gate on one
dev release by hand (report only).

Checks, cheapest first; the logit-level ones run against both references (`/exact`, `/main`):

| tier | check | pass |
|---|---|---|
| 3 op | `opNmse.cmd` (the trial tree's kit/tests/numeric_ops.py) prints JSON cases `{op, shape, nmse, finite}` vs an independent F32/F64 reference on uneven shapes around chunk boundaries | every case finite, NMSE <= 1e-7, at least one case per new kernel |
| 1 decode | commands.gate (gate_self_consistency.py: undrafted == drafted verify, seed for seed) on the candidate | exit 0 |
| 2 split | each split prompt prefilled in one pass vs a prefix request then the full prompt (the prefix cache splits it at the digest header's first_pos) | every row from the split point has the same row checksum as the one-pass row |
| 4 corpus | all positions of the fixed corpus (>= 2,000), exact vs exact split (noise floor) and exact vs candidate | mean KLD <= max(5e-4, 4 x floor), median <= max(2e-4, 4 x floor); top-1 >= 98.5%, >= 99.5% where the reference leads by > 1 logit; the paired-bootstrap 95% CI of the NLL change includes 0, overall and per category |
| 5 greedy | >= 50 prompts, greedy (T=0, thinking off) on both builds; at the first divergence the reference's lead is read (a decode-step logit capture); `agentCmd` on both builds | identical, except divergences where the reference leads by < 0.25 logit (listed); no agent fixture failing that passes on the reference |
| 6 backstop | GSM8K test split (pinned, sha256) on both builds; a needle-in-a-haystack long-context eval | GSM8K at most 3 points below the reference; no long-context case failed that the reference passes |

KLD is a lower bound from the digest's top-K (gufo's F32-fixture method): over the ids in both rows' top-K, plus one
grouped tail (the log-sum inequality), reported with the reference's tail mass. NLL is exact (the next corpus token's
logit and the log-sum-exp). The bootstrap resamples positions (2,000 resamples, fixed seed).

## The P11 digest (kit queue item q13; P01_HOOKS=1 test builds only)

The default build stays byte-identical (verified by program hash). A request with card `llm.logits=true` and
`"logits": {"positions": "all" | "last", "n": N, "digest": true, "k": K}` (`last`: the last N prompt positions; `k`: 256,
or 0 for a checksum-only record, which is all the split tier needs) makes the
prefill write one digest record per prompt position it computes (positions served from the prefix cache are not
computed, so not written) into GPU allocation 5 (`%outputs`), read with the existing `p01_readback` channel.

`kit/draft/gen_p01_hooks.py` exports the layout as constants; the harness imports them from the trial's tree:

- `P11D_HDR_OFF`: 4 x i32 `[magic = 0x50313144 ("P11D"), n_rows, first_pos, K]` (K as requested: 256 or 0); first_pos = the first computed
  position (the split point when the prefix cache served the rest).
- `P11D_DATA_OFF`: n_rows records of `32 + 8 * K` bytes (`P11D_REC_BYTES` for K = 256), little endian, position order:
  `[pos i32, argmax i32, next_id i32, checksum u32, lse f32, next_logit f32, top1 f32, top2 f32, ids i32[K], logits f32[K]]`
  - `next_id`: the prompt token at pos + 1 (teacher forcing; -1 for the last prompt position), `next_logit` its logit;
  - `lse`: log-sum-exp over the full vocabulary (f32 accumulate);
  - `top1`, `top2`: the two largest logits; `argmax`: the id of top1 (lowest id on ties);
  - `ids`/`logits`: the top K (K = 256), largest first;
  - `checksum`: FNV-1a 32 over the row's full-vocab f32 bit patterns in id order (bitwise equality of the whole row).
- `P11D_MAX_ROWS`: the most records one request can write.

## Fixed sets (bench/numeric/; drafted by the harness, signed off by the user before they become goldens)

- `corpus.json`: `[{id, category: docs|code|chat|tool|long, messages, positions: "all" | {"last": n}, source, license}]`, >= 2,000 scored positions.
- `split.json`: `[{id, messages, at: [token positions]}]`.
- `greedy.json`: >= 50 `[{id, category, messages, source, license}]`, 256 to 16K prefill.
- `gsm8k_test.jsonl`: openai/gsm8k main test split at a pinned revision (`gsm8k.lock.json`: revision, sha256).
- `tool_fixtures.json`: `[{id, messages, expect: {type: "tool_call", any_of, required} | {type: "exact", text}}]`, run at
  T=0 by `numeric_gate.py fixtures` (agentCmd: `{python} {harness}/scripts/loom/numeric_gate.py fixtures --pkg {pkg} --out {pkg}-fixtures --set <file>`).

## Cost (qwen35, gfx1151; estimates until the instruments exist)

A promotion run on a dev head that passes: about 55 GPU minutes for the head (op 4, decode 8, split 3, corpus 6 per
reference, greedy and fixtures 7 per reference, GSM8K and long context 26 per reference), plus about 40 for each
reference arm not cached yet (the exact build of the head, the current main). With 3 dev releases per main and the
references cached, a passing promotion costs about 1.5-2 GPU hours; a failure adds the bisect, about log2(N) runs of the
failing check only (N = 3: 1-2 runs).
