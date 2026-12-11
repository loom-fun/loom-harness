# A loom_submit recipe for one workstation GPU

No boxes: every step runs on this machine through the local transport, timed steps under the local GPU lock.

- `recipe.json`: the `submit` block to put in loom-distro.json.
- `bench.sh CHAMPION_DIR CANDIDATE_DIR PAIRS OFFSET`: runs both arms in ABBA order from OFFSET and prints one
  `LOOM_PAIR` line per pair. Replace `measure` with your own benchmark; keep the output line.
- `gate.sh CANDIDATE_DIR`: compares the candidate's output with a stored reference and prints one `LOOM_GATE` line.

- `microbench.sh CHAMPION_DIR VARIANTS_JSON PAIRS`: the `shootout` recipe's command (loom_shootout): every variant
  against the champion in one run, one `LOOM_PAIR {"variant":...}` line per pair and variant.

- `profile.sh BUILD_DIR SCENARIO OUT_DIR` and `hotspots.sh KERNELS_CSV`: the `profile` step (loom_profile, and the
  profile of a keep) and its parser, which turns the fetched CSV into the table the agent reads.

- `release.sh STEP BUILD_DIR COMMIT`: the `release` recipe's steps (loom_release, `loom-pi submit release`): verify,
  card, then the gate, then publish, which runs only after `loom-pi submit approve-release release COMMIT` by a person.

Then `loom-pi submit list` (is it runnable?), `loom-pi submit calibrate` (the champion on both arms: the floors this
machine can resolve), and the lane uses `loom_submit`. See docs/submit.md.
