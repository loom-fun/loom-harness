# loom-benchmark skill patch (quality spec P0.2, 2026-11-24)

`orig/` holds the skill's scripts as they were, `new/` the patched copies; `apply_spec_check.py` and `apply_rest.py`
turn the one into the other (`python3 apply_spec_check.py DIR/spec_check.py && python3 apply_rest.py DIR` on a copy of `orig/`).
Install: copy `new/*` into `$LOOM_SKILLS/loom-benchmark/scripts/` (not while a gate runs: bash reads
gates.sh as it goes). Revert: copy `orig/*` back. Not yet upstreamed to loom-skills.
Tests: test/loom-benchmark-patch.test.ts.

hrx-loom 0.3.0 (2026-11-25): `proposed_tokens` is nullable. A service ABI 1 controller reports none, so /metrics omits
`draft_proposed_tokens`; an ABI 2 controller reports the candidates actually presented. `new/draft_telemetry.py` is
upstream's (loom-fun/loom-skills branch sdk030, verbatim). `new/bench_common.py` re-exports it (`orig/bench_common.py` is
the installed copy before). `new/spec_check.py` keeps the "drafting must run" check: proposals reported and above 0, or
none reported but drafted tokens accepted. Acceptance is the reported value only, never reconstructed from the depth.
Install also on each box's skills directory (`boxes[].vars.skills`).

Card Quick start, hrx-loom 0.3 (2026-11-28): 0.3.0's loom-serve has no `--parameter_mode=preload` (file|direct only),
so the card's Quick start failed to start. `apply_card_preload.py` turns `orig/card/{card_lib,render_card}.py` into
`new/card/`: for a package whose hrx-loom (llm_config.json "sdk", else the generator's) is 0.3 or later, the Quick
start (and the info.json `quick_start` make_info.py records) drops the flag, its note goes, and the stock-host
memlock line is not printed (0.3.0's default mode served t136 under `ulimit -S -l 8192`, rig3). 0.2 packages are
unchanged. Install: copy `new/card/*` into `$LOOM_SKILLS/loom-benchmark/scripts/card/` (the card
is built on the laptop); revert: `orig/card/*`. The loom-skills upstream fix is a parked follow-up.

Second-token check and one-word answers (2026-11-28): `new/sampling_check.py` counts the end-of-turn token (the package's
`eos_id`) as a draw's next token when the draw stopped (`finish_reason: stop`) before its 8 tokens, so a one-word answer
(Qwen3.6-35B-A3B answers the fruit prompt with 'banana' and ends) is compared with llama.cpp's probability of ending there
instead of failing for want of second tokens. A draw cut by `max_tokens` is unchanged; ending where llama.cpp continues
still fails. Install into `$LOOM_SKILLS/loom-benchmark/scripts/` and each box's skills directory.

Plain headline perf cells (2026-11-30, user request): `apply_card_plain_perf.py` (run after `apply_card_preload.py`)
makes the headline performance table's Loom cell the number only (`54.2 † [54.0, 54.4] (95% CI) (acceptance 20 %)`
becomes `54.2`) and drops the footnotes for the marks no longer shown (session marks, the stale †, the confidence-interval
line unless the content-class table shows intervals). Install: copy `new/card/render_card.py` into
`$LOOM_SKILLS/loom-benchmark/scripts/card/` (cards are built on the laptop).

decode_code row and DSpark (2026-11-30, user request): `apply_card_decode_code.py DIR` (DIR holds `perf.py` and `card/`; run
after the two card patches) adds the card row "decode tok/s, code prompt". `perf.py` times one more request per plain run,
a fixed code-generation prompt (the content-class code prompt, 300 tokens), on Loom and llama.cpp alike, logged as
`decode_tps_code` with its acceptance; `make_info.py` reads it into `decode_code` (medians and acceptance as decode; a
drafted roofline ceiling from the row's own acceptance, only when a session measured it); `render_card.py` shows the row
after the prose decode rows only when measured, so cards measured before it render unchanged. Inkling's drafter (draft
`dspark_inkling2` / a `dspark-*.gguf` on the dflash path) is named DSpark; a card built before says what its info.json
says until `make_info.py build` rebuilds it. `orig/perf.py` and `orig/card/make_info.py` are the installed copies before.
Install: copy `new/perf.py` into `$LOOM_SKILLS/loom-benchmark/scripts/` and each box's skills directory
(card sessions run perf.py there), `new/card/{card_lib,make_info,render_card}.py` into `.../scripts/card/`.
