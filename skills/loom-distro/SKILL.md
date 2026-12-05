---
name: loom-distro
description: "How to use the loom-distro harness tools when optimizing a Loom model port (loom_try, loom_status, loom_note, loom_queue, loom_ask_user, loom_lead, loom_revert, loom_finish, clone_block, replace_range, loom_symbol, loom_map, job_start, companion). Use whenever optimizing kernels or running benchmarks in a workspace with loom-distro.json."
---

# Working with the harness

The harness does the mechanics (build, servers, baselines, noise, gates, snapshots, cleanup). You choose
what to try and write the change.

Loop: edit, `loom_try`, read the verdict, decide the next edit. `loom_try` compares against the current
champion, runs the cheapest checks first, and keeps a win or rejects with a one-line cause; your working
tree is left as you wrote it (a snapshot is saved). `loom_status` shows where things stand. If a try is
refused, someone else is using the GPU or memory is short: wait, do not work around it.

Write things down with `loom_note`: findings and gotchas, decisions with their reason, and a conclusion
with a measured reason for every lever. These survive compaction; your reasoning does not. When asked for
a checkpoint, record anything unsaved and write one handoff note, then stop.

Keep calls small. Read a function with `loom_symbol`, list a file with `loom_map`, copy a function with
`clone_block` (cost: the substitutions only), replace lines with `replace_range`. Run anything over a minute
with `job_start` and do not poll. Use `consult` for a second opinion on a design question, naming files rather
than pasting them. Never kill processes by name, never upload to Hugging Face, and do not start GPU work while
`loom_try` or the guard says another run is using the GPU.
