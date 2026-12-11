---
name: loom-distro
description: "How to use the loom-distro harness tools when optimizing a Loom model port (loom_try, loom_submit, loom_shootout, loom_profile, loom_release, loom_status, loom_note, loom_queue, loom_ask_user, loom_lead, loom_revert, loom_finish, clone_block, replace_range, loom_symbol, loom_map, job_start, companion). Use whenever optimizing kernels or running benchmarks in a workspace with loom-distro.json."
---

# Working with the harness

The harness does the mechanics (build, servers, baselines, noise, gates, snapshots, cleanup). You choose
what to try and write the change.

Loop: edit, `loom_try`, read the verdict, decide the next edit. `loom_try` compares against the current
champion, runs the cheapest checks first, and keeps a win or rejects with a one-line cause; your working
tree is left as you wrote it (a snapshot is saved). `loom_status` shows where things stand. If a try is
refused, someone else is using the GPU or memory is short: wait, do not work around it.

With recipes (loom-distro.json `submit.recipes`; the limits section names them), agents reason and scripts run: you
edit, propose and read results; the harness stages, queues, measures, decides, records and waits.
- A candidate a recipe covers goes through `loom_submit {lever, hypothesis, family}` (or `commit`, `env`). It queues at
  once; the harness stages, builds, benches in pairs against the champion, gates, decides and records, and retries busy
  machines and dropped connections without you. You are woken with the verdict (deltas with CIs, gates), a failure of
  your change (compile, runtime, test: the relevant log lines; repair and submit again), or "unmeasured" after its
  retries (not a verdict: submit it again as is later). Keep 2-3 candidates queued.
- Variants of one idea (sizes, knob sets, a few commits): `loom_shootout {variants: [...]}` when a shootout recipe
  exists. One locked microbench run, ranked; clearly worse ones get a closed door; nothing is kept: `loom_submit` the
  leader.
- A profile: `loom_profile {scenario, commit?}` when a recipe has a profile step. You get the hotspot table; reading it
  and choosing the next idea is yours.
- A release: `loom_release` when a release recipe exists. Publishing waits for a person's approval; never record one.
- Do not write per-candidate wrapper, sweep, profile or parse scripts for what a recipe covers, and do not poll
  (`job_status` loops, `gpu status`, HALT checks, inbox checks): each verdict says how long it waited for the lock and
  carries the mail that arrived meanwhile. `job_start` is for what no recipe covers: bisects, one-off probes.

Write things down with `loom_note`: findings and gotchas, decisions with their reason, and a conclusion
with a measured reason for every lever. These survive compaction; your reasoning does not. When asked for
a checkpoint, record anything unsaved and write one handoff note, then stop.

Keep calls small. Read a function with `loom_symbol`, list a file with `loom_map`, copy a function with
`clone_block` (cost: the substitutions only), replace lines with `replace_range`. Run anything over a minute
with `job_start` and do not poll. Use `consult` for a second opinion on a design question, naming files rather
than pasting them. Never kill processes by name, never upload to Hugging Face, and do not start GPU work while
`loom_try` or the guard says another run is using the GPU.
