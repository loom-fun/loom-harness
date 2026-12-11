---
name: loom-overseer
description: "Cheat sheet for a Claude Code session overseeing loom-pi lanes in herdr: find, message, start, restart, move and answer agents with loom-pi pane, tell and digest. Use whenever you supervise loom agents, need another agent or overseer, or are about to call herdr or tmux directly."
---

# Overseeing loom agents

Prefer `loom-pi pane` over raw `herdr` or `tmux`. If a verb you need is missing, do it by hand once and note the
missing verb in your followups. TARGET is an agent name (`kernels`) or a herdr pane id (`w5:pA`).

```
loom-pi pane list [PROJECT]              # every agent: name, project, pane, state, folder ("gone" = recorded, not live)
loom-pi pane state|read TARGET [--lines N]
loom-pi pane ping TARGET "TEXT"          # types TEXT + Enter; busy (mid-turn) is not an error, never over a draft/dialog
cd <lane dir> && loom-pi tell "TEXT"     # the lane's inbox: reaches it at its next wake-up, even mid-turn
loom-pi digest --wait --project P --heartbeat 180   # THE watcher: background; returns when something needs you
loom-pi digest --changed DIR...          # a one-call look by hand: what moved since your last --changed
loom-pi pane wait TARGET [--until idle]  # one agent's state change
loom-pi pane new NAME DIR                # pi lane in your herdr workspace on DIR's piModel/thinking (-- ARGS to override)
loom-pi pane new NAME DIR --kind claude [--state FILE] -- --dangerously-skip-permissions "PROMPT"   # another Claude session (compact window 200k)
loom-pi pane answer TARGET yes|no|esc    # a pi or Claude select dialog
loom-pi pane keys TARGET ctrl+c esc enter down   # herdr key names (tmux C-c, Escape, Enter are translated)
loom-pi pane rename TARGET NAME | move TARGET WORKSPACE | close TARGET
loom-pi pane relaunch NAME [--resume]    # same folder, model, name; never beside a live copy
loom-pi pane restore [--all]             # after an OOM or herdr restart: this project's agents (or all), resumed
```

Overseer to overseer: `loom-pi pane ping <project>-overseer "TEXT"` (e.g. `qwen4-overseer`).
In raw herdr, keys are `ctrl+x`, `alt+x`, `esc`, `enter`, never `C-x`; agents are listed with `herdr agent list`.

## Waking: one watcher, no recurring crons

- Your only recurring trigger is one background `loom-pi digest --wait --project P --heartbeat 180`. It wakes you on a
  new stall flag, a question or approval, a verdict (kept, rejected, a new verdict.json), a new champion, an incident,
  ready-for-release, a session going down, or mail to you. The first line says why; act on that, then re-arm it.
  "nothing actionable in 3 h": re-arm and end the turn without a report.
- Never put `sleep` in front of it, never run two, never add a recurring CronCreate beside it: each wake re-reads your
  whole context. Crons are for one-off deadlines only (a reboot, a morning brief, a GO/NO-GO time); delete them after.
- For a job's result, read its `verdict.json` (the wake prints its line) instead of grepping logs.
- Leases are kept by `loom-pi lease keep` on a timer; do not extend them by hand unless it reported a failure.

## Your state survives compaction only in OVERSEER_STATE.md

Your session compacts at about 200k tokens. Keep OVERSEER_STATE.md beside your brief current as things happen: user
rules (with dates), goals, lanes, decisions, open questions and pending approvals, merge and release state, machines,
one-off next checks. A SessionStart hook prints it back after a compaction or resume (`loom-pi overseer install-hooks
DIR` shows the hook). Anything only in the conversation is lost at the next compaction.
