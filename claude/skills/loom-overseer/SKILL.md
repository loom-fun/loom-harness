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
loom-pi digest --wait 60                 # run in the background: returns when something moved or "overseer" got mail
loom-pi pane wait TARGET [--until idle]  # one agent's state change
loom-pi pane new NAME DIR                # pi lane in your herdr workspace on DIR's piModel/thinking (-- ARGS to override)
loom-pi pane new NAME DIR --kind claude -- --dangerously-skip-permissions "PROMPT"   # another Claude session
loom-pi pane answer TARGET yes|no|esc    # a pi or Claude select dialog
loom-pi pane keys TARGET ctrl+c esc enter down   # herdr key names (tmux C-c, Escape, Enter are translated)
loom-pi pane rename TARGET NAME | move TARGET WORKSPACE | close TARGET
loom-pi pane relaunch NAME [--resume]    # same folder, model, name; never beside a live copy
loom-pi pane restore [--all]             # after an OOM or herdr restart: this project's agents (or all), resumed
```

Overseer to overseer: `loom-pi pane ping <project>-overseer "TEXT"` (e.g. `qwen4-overseer`).
In raw herdr, keys are `ctrl+x`, `alt+x`, `esc`, `enter`, never `C-x`; agents are listed with `herdr agent list`.
