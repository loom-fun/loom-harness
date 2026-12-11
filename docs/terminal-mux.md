# Terminal multiplexer: tmux and herdr

The harness and the scripts around it drive agents through a terminal multiplexer: they type messages into an
agent's input box, read its screen, and find out which agent a pane holds and whether it is busy. That was tmux. This
note maps what tmux gives us to [herdr](https://github.com/herdrdev/herdr) (0.9.5, Apache-2.0), says what herdr adds,
and what we build ourselves. `lib/mux.ts` is the one place that talks to either; a full swap to herdr is fine once it
covers everything below.

## What we use, and where it lands

| What we use | tmux | herdr | Ours |
|---|---|---|---|
| Sessions that survive a closed terminal | server | server (`herdr server` headless) | |
| ...and a restart | lost | layout restored; pi and Claude resume their session | |
| Layout | sessions, windows, panes | workspaces, tabs, panes | |
| Pane address | `%N`, fixed for the pane's life | `w1:p2` (past nine in letters: `w5:pA`), changes when a pane moves workspace; agent names (`agent.list`), lost when the agent exits | name agents, address them by name; a registry to name them again (below) |
| Type into a pane | `send-keys` | `pane.send_text`, `pane.send_keys` | |
| Never type over a human draft | no | no (herdr #4001, won't fix) | `paneDraft` check before typing (`lib/mux.ts`) |
| Read a screen | `capture-pane` | `pane.read` (visible, recent) | |
| Which agent is in a pane | grep the screen for the model name | `agent.list` | |
| Is the agent busy, idle or blocked | grep for `Working…`/`Thinking…` | `agent_status` (screen rules; an agent can report its own state) | |
| Wait until an agent is idle or blocked | poll the screen | `agent.wait`, `events.subscribe` | |
| A session's own pane | `$TMUX_PANE` | `$HERDR_PANE_ID` | `myRole` reads both (`lib/mail.ts`) |
| Lab boxes | a pane running `ssh` | the same, or `herdr --remote ssh://` (installs herdr on the box) | keep `ssh` in a pane |
| Attention | window bell | toasts and system notifications on blocked and done | |
| Key names | `C-x`, `M-x`, `Enter`, `Escape` | `ctrl+x`, `alt+x`, `enter`, `esc` | `loom-pi pane keys` takes either |
| Keys, mouse, zoom, copy mode, indexed windows | `.tmux.conf` | `[keys]` (prefix, bindings, 1-9 jumps), mouse-native, `prefix+z`, `prefix+[` | port the prefix and split keys |
| Clipboard on GNOME Terminal (no OSC 52) | `copy-command wl-copy` | `wl-copy`/`xclip` locally, OSC 52 only over SSH | |

Two caveats: tmux inside a herdr pane hides the agent from herdr, but herdr inside a tmux window works, so agents can
move one at a time. And messaging stays keystrokes in both: real delivery to pi agents is the harness inbox
(`loom-pi tell`, `lib/mail.ts`), which neither multiplexer replaces.

## When herdr itself dies

`herdr server` ran inside the GNOME Terminal scope, so on 2026-12-08 systemd-oomd's kill of that scope took the server
and every agent with it. `templates/systemd/` has a `herdr-server.service` (its own cgroup) with an
`OOMScoreAdjust=-500` drop-in (an unprivileged user manager ignores values under its own 100; the unit still starts)
and `loom-watchdog.service` + `.timer` (every 2 min; scripts/watchdog.mjs, lib/watchdog.ts): herdr's server not
answering on its socket, registered agents missing from `agent.list`, a lane whose pi exited and left its pane at a
shell (a pane in the agent's directory with no agent). `loom-pi watchdog install` prints the commands; nothing is
installed by the harness.

## Agent state

pi 1.5 reports its own state (idle, working, done, blocked, error) to the terminal over OSC 7501. herdr's main branch
reads it (3e31b84e, #6349) but no release has it yet, so `extensions/herdr.ts` forwards it (delete it once a release
does). Claude Code's state in herdr comes from screen rules.

## Pilot (2026-12-05)

A scratch pi agent in its own herdr session, driven only through `loom-pi pane`:

- herdr found the pi agent by itself; `herdr agent rename` gave it a name, and `loom-pi pane ping scratch ...` reached
  it (herdr keeps the kind, `agent: pi`, apart from the name, `name: scratch`; `lib/mux.ts` resolves name, then kind).
- herdr 0.9.5 reported the agent `idle` while it showed `Working…`, and `idle` while pi's "Trust project folder?"
  dialog waited for an answer. `lib/mux.ts` therefore reads the screen too: a busy screen is `working`, a pi selector
  dialog (`↑↓ navigate  enter select`) is `blocked`, and ping refuses both.
- So herdr's own state, sidebar and `agent wait` were not reliable for pi.

With `extensions/herdr.ts` (pi's own OSC 7501 state forwarded with `pane.report_agent`; `loom-pi` sets
`PI_PROGRAM_STATUS=1` inside herdr), a second pilot read herdr's own `agent.list`: idle, working from the moment a
message landed, idle when the run ended; blocked while a confirm dialog waited and idle once it closed; and the agent
released when pi quit. One gap: pi's project-trust prompt comes before pi loads extensions, so herdr still says idle
there; `loom-pi pane state` reports it blocked from the screen.

## Overseers (Claude Code sessions supervising lanes)

Overseer transcripts from 12-06 to 12-10 showed 35 `herdr --help` lookups, guessed commands (`herdr list`,
`loom-pi pane list`), tmux key names, a 12-call hunt for another overseer, 3-5 lanes started on the wrong model, two
failed Claude launches and names lost after an OOM and after moves (`~/.cache/improve-round3/opus.md` 1.1). So
`loom-pi pane` covers what they need, all by agent name or pane id:

- `list [PROJECT]`: every herdr agent (name, project, pane, state, folder) and recorded agents that are gone.
- `ping`: an agent mid-turn has no input box; that is reported as busy (exit 0, "use `loom-pi tell`, its inbox
  reaches it on wake"), not as an error. A draft or a blocking dialog is still refused.
- `close`, `rename` (the agent and its tab), `move TARGET WORKSPACE` (a new tab there, or a new workspace; the name
  is set again when the move dropped it), `keys` (tmux spellings translated), `answer yes|no|esc` (pi and Claude select
  dialogs: the cursor goes to the first yes-like or no-like option, then enter; nothing is sent without a dialog).
- `new`: pi on the workspace's `piModel` and `thinking` unless given, refused with no model; the caller's herdr
  workspace (`$HERDR_WORKSPACE_ID`) unless `--herdr-workspace`; `--kind claude` pre-trusts the folder in
  `~/.claude.json` (`projects[dir].hasTrustDialogAccepted`, skipped when it or a folder above is trusted) and starts
  Claude on its own `--session-id`, with `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in its tab's environment (`--compact-window
  N|200k|0`, else the folder's `claudeAgent.autoCompactWindow`, else 200000; 0 leaves it unset) and, with `--state
  FILE`..., `LOOM_OVERSEER_STATE` for its SessionStart hook (docs/supervision.md, "Overseer state"). Both are recorded
  and given again on relaunch and restore; a Claude agent recorded without the window gets the default then.
- The registry, `~/.cache/loom-harness/agents.json` (`$LOOM_AGENTS_FILE`; lib/agents.ts): `new` records name, kind,
  project, folder, arguments, mail env and session id. Every read is reconciled with `agent.list` (pane, project and
  session taken from herdr), and `relaunch NAME [--resume]` / `restore [PROJECT] [--all]` never start a live agent
  twice: live by name is left; an unnamed agent of the same kind in the same folder (herdr restored the process, not
  the name) is named again, told apart by tab label when several share a folder, else left for a human. `close`
  forgets the agent, so restore does not bring back what was closed on purpose. `--resume` continues pi's latest
  session in its folder and Claude's recorded session id.

Claude Code reads the cheat sheet `claude/skills/loom-overseer/SKILL.md`; install it with
`cp -r claude/skills/loom-overseer ~/.claude/skills/`. It is not under `skills/`: that directory is pi's, loaded into
every lane.

## Order of work

1. `lib/mux.ts` ping over both (done), used by autorelease, release-lane (no direct `tmux send-keys` left) and mail
   roles.
2. Agent state and identity through `lib/mux.ts`, and a `loom-pi pane` command over it, so scripts stop grepping
   screens and calling `tmux` directly (done).
3. Move agents into herdr one at a time, named (`loom-pi pane new NAME DIR [--herdr-workspace LABEL]`, lib/herdrlaunch.ts:
   a tab NAME in the herdr workspace, `LOOM_MAIL_ROLE=NAME` so mail finds it by name, the directory trusted for pi
   first, the agent renamed once herdr sees it). Tried 2026-12-06 on a scratch workspace: named, idle, `pane wait`
   returned, role in the agent's environment. First real agents: the qwen38dual pilot mains.
4. Wait on state instead of polling: `loom-pi pane wait NAME [--until STATE] [--timeout MIN]` (herdr `agent wait`).
5. Outside this repo: the workspaces' watcher scripts (qwen38dual `neon_watch.py`, `lane_event_watch.py`) and the
   overseer's scheduled prompts still read and type into tmux panes; they move to `loom-pi digest`, `pane state`,
   `pane wait` and `tell`. Then the herdr server set up to outlive a logout, the tmux key bindings ported, and the
   overseer itself moved last.
6. Delete extensions/herdr.ts once a herdr release reads pi's OSC 7501 state itself.
7. Overseer verbs and the agent registry (above; 2026-12-10).
