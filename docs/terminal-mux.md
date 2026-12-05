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
| Pane address | `%N`, fixed for the pane's life | `w1:p2`, changes when a pane moves workspace; agent names (`agent.list`) | name agents, address them by name |
| Type into a pane | `send-keys` | `pane.send_text`, `pane.send_keys` | |
| Never type over a human draft | no | no (herdr #4001, won't fix) | `paneDraft` check before typing (`lib/mux.ts`) |
| Read a screen | `capture-pane` | `pane.read` (visible, recent) | |
| Which agent is in a pane | grep the screen for the model name | `agent.list` | |
| Is the agent busy, idle or blocked | grep for `Working…`/`Thinking…` | `agent_status` (screen rules; an agent can report its own state) | |
| Wait until an agent is idle or blocked | poll the screen | `agent.wait`, `events.subscribe` | |
| A session's own pane | `$TMUX_PANE` | `$HERDR_PANE_ID` | `myRole` reads both (`lib/mail.ts`) |
| Lab boxes | a pane running `ssh` | the same, or `herdr --remote ssh://` (installs herdr on the box) | keep `ssh` in a pane |
| Attention | window bell | toasts and system notifications on blocked and done | |
| Keys, mouse, zoom, copy mode, indexed windows | `.tmux.conf` | `[keys]` (prefix, bindings, 1-9 jumps), mouse-native, `prefix+z`, `prefix+[` | port the prefix and split keys |
| Clipboard on GNOME Terminal (no OSC 52) | `copy-command wl-copy` | `wl-copy`/`xclip` locally, OSC 52 only over SSH | |

Two caveats: tmux inside a herdr pane hides the agent from herdr, but herdr inside a tmux window works, so agents can
move one at a time. And messaging stays keystrokes in both: real delivery to pi agents is the harness inbox
(`loom-pi tell`, `lib/mail.ts`), which neither multiplexer replaces.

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

## Order of work

1. `lib/mux.ts` ping over both (done), used by autorelease, release-lane and mail roles.
2. Agent state and identity through `lib/mux.ts`, and a `loom-pi pane` command over it, so scripts stop grepping
   screens and calling `tmux` directly.
3. Move agents into herdr one at a time, named, starting with one that is not running a campaign.
4. Wait on state (`agent.wait`, events) where scripts poll today.
