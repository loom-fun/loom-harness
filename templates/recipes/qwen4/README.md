# qwen4: a worked loom_submit recipe

This directory is one project's answer to "how does `loom_submit` measure my candidate?" (docs/submit.md). It is an
example to copy, not something the harness loads by itself. Another project, on other hardware, writes the same five
pieces for its own benchmark and gates; the harness only needs their output lines.

| File | Runs on | What it does |
|---|---|---|
| `recipe.json` | config | Two recipes: `default` (a Linux box over ssh, transport `boxjob`) and `windows` (a Windows machine driven by a lab CLI, transport `cli`). Copy the `submit` block (`submit.recipes`) into the workspace's `loom-distro.json`. |
| `workspace-config.example.json` | config | The box variables the recipes use, and a `cli.machines` entry for the Windows machine (`mylab` stands for your CLI). |
| `stage.sh` | laptop | Puts a commit's `pkg/` and `scripts/` on the machine (git archive over ssh, or the CLI's ship + a PowerShell copy), links the weights instead of copying them, adds this directory's adapters under `submit/`, and marks the dir with the commit so a second call is free. |
| `qwen4_abba.py` | machine | The bench adapter: paired ABBA of champion against candidate, prints one `LOOM_PAIR` line per pair. |
| `qwen4_gate.py` | machine / laptop | The gate adapter: `full50` (the routing gate with 50 fuzz seeds) and `check_pkg` print `LOOM_GATE`. |
| `shadow-converters.mjs` | laptop | How the shadow replay (tools/submit-shadow.mjs) reads this project's old A/B summaries into pairs. |

## What the bench measures (and why it looks like this)

It is the lanes' own procedure, made into one parameterized script instead of a copy per candidate (lanes had 16-37
per-candidate copies each, and copy-and-edit mistakes were the biggest cause of failed jobs):

- a discarded warm-up leg on the champion covering every row type, so a cold box never biases pair 1;
- legs in ABBA order, each a fresh server: pair 1 is A B, pair 2 B A, pair 3 A B (`--offset` continues the order
  across looks, so a second look of 2 pairs after 2 is A B B A again, not A B A B);
- per leg, the pinned loom-benchmark `perf.py`: prose short and 2k, `--long` 32k, `--structured-only` code, math and
  tool, each greedy and sampled (`t1_p0.95_k20`), and `c4_steady.py` 4 streams greedy and sampled;
- a foreign GPU process guard (back off 5 minutes at a time, up to 45; then exit 96) and an 8 s cooldown per leg.

Metric names in the `LOOM_PAIR` lines: `decode_tps_{short,2k,32k,code,math,tool}` (greedy), the same with
`_sampled`, `c4_agg_tps[_sampled]`, `prefill_tps_{1k,2k,8k,16k,32k}` (not `_s`: the harness reads a trailing `_s` as
seconds, lower is better). The recipe's primary metrics are short, 2k and code
decode; every other metric still vetoes a keep when it drops more than `keep.maxRegressPct`.

The Linux recipe runs 2 pairs per look (looks 2 then 4: the verdict needs at least 3 pairs to resolve anything, so a
candidate that is not clearly worse after 2 gets 2 more); the Windows recipe runs 3 pairs (A B B A A B), then 6.

Exit codes: 1 the candidate's arm failed (its server died, a benchmark failed: the candidate's problem), 2 the
champion's arm failed (the harness's problem), 96 foreign GPU processes.

## Keep rule (recipe `keep`)

Written down from what the lanes did by hand: keep when every primary metric's paired confidence interval is above
the noise floor (0.5%), no metric is down more than 2%, and the full50 gate passes; reject when any metric is clearly
worse or down more than 2%, or the gate fails; a gain inside the noise is a reject; anything else is inconclusive and
goes to the agent. Before switching a lane to it, run the shadow replay over the lane's history
(`node tools/submit-shadow.mjs --converters templates/recipes/qwen4/shadow-converters.mjs --recipe ... WORKSPACE`) and
read every disagreement.

## Writing yours

1. A bench script that runs your champion and candidate alternately and prints, after each pair,
   `LOOM_PAIR {"order":"AB","champion":{"metric":value},"candidate":{"metric":value}}`. Take `--pairs` and `--offset`.
2. A gate script per correctness check that prints `LOOM_GATE {"name":...,"pass":true|false,"detail":...}`; print
   nothing when the check itself crashed.
3. A stage command that puts a commit where the bench can find it (`{candDir}`), cached by commit.
4. A recipe naming the transport for your machine (`local`, `boxjob`, `safeRun`, or `cli` with a `cli.machines`
   entry), the primary metrics and the keep rule.
5. Converters from your old result files to pairs, so the shadow replay can show what the rule would have decided.
