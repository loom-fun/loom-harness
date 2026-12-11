# Getting started: run and watch your agents

How to start a project's agents, open them, see what they are doing and talk to them. The agents run in
[herdr](https://github.com/herdrdev/herdr), a terminal workspace manager that knows about agents; `loom-pi` (this
repo's `bin/loom-pi`) starts and drives them. Why things work the way they do is in DESIGN.md and
docs/architecture.md; this page is only the how.

## 1. Once per machine

You need:
- **Node.js** and **pi** 1.5 or newer (`pi --version`), with your model provider set up in `~/.pi/agent/models.json`.
- **This repo**, and `bin/loom-pi` on your PATH (or call it by its full path), e.g.
  `ln -s ~/Projects/loom-harness/bin/loom-pi ~/.local/bin/loom-pi`.
- **herdr** 0.9.5 or newer (`herdr --version`). Start its server once: running `herdr` starts it and attaches you.
  Closing the terminal or detaching (`ctrl+b q`) leaves every agent running; `herdr server stop` stops them all.

## 2. A project is a workspace; its agents are named herdr agents

A **workspace** is a directory with a `loom-distro.json` (start from `config/loom-distro.example.json`; `loom-pi init`
writes one). One herdr **workspace** per project holds that project's agents, one tab each:

```sh
loom-pi pane new NAME DIR --herdr-workspace PROJECT
```

- `NAME` is the agent's name: lowercase letters, digits, `-` and `_` (herdr's rule). Everything else addresses it by
  this name: `loom-pi pane ...`, mail and posts.
- `DIR` is the workspace. `--herdr-workspace` is the herdr workspace (created when missing). Without it the agent goes
  into the herdr workspace you run the command from (`$HERDR_WORKSPACE_ID`), and outside herdr into one named after
  DIR's parent folder.
- pi runs on `piModel` (a `provider/id`) and `thinking` from DIR's `loom-distro.json`. Everything after `--` goes to
  pi and wins (`-- --model provider/main-model --thinking xhigh`); with no model in either, `pane new` refuses
  instead of starting pi on its global default. Add `--continue` to pick up that workspace's last conversation.
- It opens a tab `NAME`, starts loom-pi there, trusts the folder for pi, sets the agent's mail role to `NAME`, names
  it in herdr once it is up, and records it in `~/.cache/loom-harness/agents.json` (name, project, folder, model) for
  `pane list`, `relaunch` and `restore`. The agent then waits for its first message:

```sh
loom-pi pane ping NAME "Read KICKOFF.md, then start the work queue."
```

A project's overseer (Claude Code) lives in the same herdr workspace as its agents:

```sh
loom-pi pane new qwen4-overseer ~/Projects/loom --herdr-workspace qwen4 --kind claude -- --dangerously-skip-permissions "Read ~/Projects/loom/work/qwen4-35b/OVERSEER.md fully and follow it, starting with First steps."
```

With `--kind claude`, herdr starts Claude Code in the new tab and names it; the arguments after `--` go to claude.
The folder is trusted for Claude first (`~/.claude.json`), so its folder-trust dialog does not stop the start, and
the session gets its own id (`--session-id`), so `loom-pi pane relaunch NAME --resume` finds it again.
It also gets `CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000` (`--compact-window N` to change, 0 to leave it unset), so its
context stays small; with `--state FILE` its SessionStart hook re-reads that file after each compaction. Once per
overseer folder, print the hook and add it yourself (nothing is written):

```sh
loom-pi overseer install-hooks DIR          # the fragment for DIR/.claude/settings.json (OVERSEER.md, OVERSEER_STATE.md)
cp templates/overseer/OVERSEER_STATE.md DIR/ # then fill it in: user rules, lanes, decisions, open questions
```

Overseers: copy the cheat sheet into Claude Code once, `cp -r claude/skills/loom-overseer ~/.claude/skills/` (or into
`~/Projects/loom/.claude/skills/` for sessions started there).

The current fleet (2026-12-06), for example:

| herdr workspace | agent | workspace directory | what it does |
|---|---|---|---|
| `qwen38dual` | `kernels` | `~/Projects/loom/work/qwen38dual-mains/kernels` | main for tracks gfx1201, igpu, prof, bench |
| `qwen38dual` | `system` | `~/Projects/loom/work/qwen38dual-mains/system` | main for tracks platform, longctx, design, research |
| `qwen4` | `qwen4` | `~/Projects/loom/work/qwen4-35b` | queue: review HF PR #1, then idea scouting |
| `qwen38dual` | `qwen38dual-overseer` | `~/Projects/loom` (Claude Code) | oversees kernels and system; brief `qwen38dual/OVERSEER.md` |
| `qwen4` | `qwen4-overseer` | `~/Projects/loom` (Claude Code) | oversees qwen4; brief `qwen4-35b/OVERSEER.md` |

A lane's loom-distro.json can start with `"extends": "../loom-distro.json"` to take the project's settings (piModel,
compaction, locks, boxes, ...) and override only what differs; the nearer file wins key by key.

## 3. Open your agents

```sh
herdr                      # attach to herdr (starts it if needed)
herdr agent attach kernels # go straight to one agent's terminal
```

Inside herdr (prefix `ctrl+b`: press it, release, then the key; `ctrl+b ?` lists every binding):

| keys | does |
|---|---|
| `ctrl+b w` | pick a workspace (one per project) |
| `ctrl+b g` | goto picker: every agent by name, jump to one |
| `ctrl+b 1`..`9`, `n`, `p` | tab by number, next, previous |
| `ctrl+b b` | toggle the sidebar (agents and their state: idle, working, blocked) |
| `ctrl+b z` | zoom the pane |
| `ctrl+b q` | detach; the agents keep running |

In an agent's pane you are typing to pi: `esc` interrupts the current run, `ctrl+c` twice (or `ctrl+d` on an empty
input) quits that agent. Typing into a pane works, but prefer the commands below: they never clobber a half-typed
draft and they do not wake an agent for nothing.

## 4. See what they are doing without opening them

```sh
loom-pi pane list [PROJECT]          # every agent: name, project, pane, state, folder; "gone" = recorded, not live
loom-pi pane state kernels           # idle / working / blocked, and any draft in its input
loom-pi pane read kernels --lines 40 # its screen
loom-pi pane wait kernels            # block until it is idle, done or blocked
loom-pi digest --changed ~/Projects/loom/work/qwen38dual-mains/* ~/Projects/loom/work/qwen4-35b
                                     # one line per workspace and its new events, or "no changes"
loom-pi digest --wait --project PROJECT --heartbeat 180
                                     # an overseer's only recurring trigger: blocks, with no model, until something
                                     # needs it (new stall flag, question, verdict, champion, incident, release,
                                     # mail to it), at most 3 h; run it in the background and re-arm it on return
loom-pi status                       # in a workspace: champion, queue, trials, jobs, events, lever health
                                     # (kept of concluded, non-keep streak, champion-curve AUC)
node scripts/seed-closed-doors.mjs --rejected ~/Projects/loom/work/qwen4-35b/lanes/REJECTED.md WS
                                     # once per workspace: closed doors from past lever notes and REJECTED.md
loom-pi gpu status dualrig            # who holds the box and who is queued
LOOM_MAIL_PROJECT=qwen4 node scripts/mail.mjs posts   # what a project's agents told each other (loom_post)
python3 tools/cost-week.py --since 2026-12-06   # what it cost, and why
```

## 5. Talk to them

From inside the agent's workspace directory:

```sh
loom-pi tell "TEXT"         # with its next wake-up if it is idle waiting on a job, else when its run ends
loom-pi tell --now "TEXT"   # at its next turn boundary (only when it changes what the agent is doing now)
loom-pi tell --next "TEXT"  # when its current run ends, even if it is waiting on a job
loom-pi tell --rule "TEXT"  # a standing rule it keeps for the rest of the run
loom-pi queue add "TITLE" --detail "..."   # work items, done in order; loom-pi queue lists them
```

Or from anywhere, by name: `loom-pi pane ping NAME "TEXT"` (types it in; refuses over a draft or a dialog; an agent
mid-turn has no input box, so ping says it is busy and types nothing: use `tell`, which reaches it on wake). One
overseer reaches another the same way: `loom-pi pane ping qwen4-overseer "TEXT"`.

A dialog in an agent's pane (pi's "Remember this?", a Claude permission prompt): `loom-pi pane answer NAME yes|no|esc`.
Keys: `loom-pi pane keys NAME ctrl+c` (herdr's names; tmux's `C-c`, `Escape`, `Enter` are translated). Tidy up with
`loom-pi pane rename NAME NEW`, `move NAME WORKSPACE` (keeps the name) and `close NAME` (also forgets it).

Work for later goes in a `BACKLOG.md` (one `- item` per line; `- @lane item` for one lane; `- [x]` is done) in the
workspace, or for a whole project in a shared file named by `supervise.neverPark.backlogFile` (e.g.
`"../BACKLOG.md"`). A lane that runs out of work takes the next item itself instead of standing by; each item goes to
one lane. `supervise.doneWhen` gives a lane its finish line (docs/supervision.md, "Never park").

When an agent needs you it says so: a `question` or `stalled` event (`loom-pi status`, `loom-pi digest`), or a
`loom_block` it raised (an approval with its recommendation). Answer with `loom-pi tell` in its workspace; the
answer wakes it and ends the block.

## 6. GPU boxes

GPU work on a box with its own runner (`boxes[].safeRun` in loom-distro.json, e.g. dualrig's safe-run) goes through
the harness: agents call `job_start` with `box`, it queues by priority, runs, and wakes them with the result. When a
run halts the box, the agent that hit it gets a fault report, and clearing the halt is your call:

```sh
loom-pi gpu halt-clear dualrig --reason "reviewed dmesg; the faulting script is in DENY"
```

It shows the HALT, checks the box's health and moves the HALT aside with your reason.

Machines the harness cannot run on but lanes share (the Windows win-rig boxes) go in `gpuLocks.lockOnly`; lanes then
queue for them instead of claiming them by mail:

```sh
loom-pi gpu acquire win-rig-04 --purpose "rung d head_q6" --who qwen4-prof --hold-min 180   # waits its turn (run it
                                     # as a job: its end means the lane holds it); held until release or 180 min
loom-pi gpu status win-rig-04       # holder and queue
loom-pi gpu release win-rig-04 ID   # the id acquire printed
```

On a box with `devices` (e.g. dualrig `["igpu", "r9700"]`), `loom-pi gpu status dualrig` shows a line per device, and a
job with `device: igpu` waits only for igpu work.

## 6b. Recipes: lanes submit, the harness runs

When a project's candidate cycle is always the same (stage, build, bench against the champion, gates), write it down
once as a recipe in loom-distro.json `submit.recipes` (docs/submit.md; an example for one workstation GPU is in
templates/recipes/local-example/). Lanes then call `loom_submit` with a lever and a hypothesis and keep working; the
harness runs the steps, retries busy machines and dropped connections itself, decides from the pairs and wakes the lane
only with a verdict, a failure of its change, or "unmeasured". Without `submit.recipes` nothing changes.

```sh
loom-pi submit list                  # the recipes and whether each can run (box, device, placeholders)
loom-pi submit calibrate             # once per machine: the champion against itself sets the noise floors
loom-pi submit status                # candidates in flight and the latest verdicts (STATE/submit/tN/verdict.json)
```

## 7. One main for several lanes

A main agent can drive several lane clones as **tracks** instead of one agent per lane. In the main's
loom-distro.json:

```json
"tracks": { "gfx1201": "../../qwen38dual-lanes/dual-gfx1201", "igpu": "../../qwen38dual-lanes/dual-igpu" },
"companions": { "implementer": { "model": "provider/implementer-model" } },
"locks": { "root": "~/.cache/loom-locks/qwen38dual" }
```

The main passes `track` to `job_start`, `job_status`, `loom_note` and `loom_implement`; implementers (a cheaper model,
one per track at once) make the edits and builds while the main keeps thinking. Two mains on one box share
`locks.root` so they queue on the same lock. A KICKOFF.md in the main's directory tells it its tracks and rules;
`~/Projects/loom/work/qwen38dual-mains/*/KICKOFF.md` are examples.

## 8. Stop and restart

```sh
loom-pi pause --reason "TEXT"   # in the workspace: it checkpoints and writes a handoff, then stays idle
loom-pi resume                  # checks what changed while paused, then continues
```

To restart an agent: quit it in its pane (`ctrl+c` twice), then `loom-pi pane relaunch NAME --resume` (same folder,
model, name and mail role, its last session), or plain `loom-pi DIR -- --continue` in the same pane. After an OOM or a
herdr restart, `loom-pi pane restore` brings back every recorded agent of the project you are in (`--all`: every
project), resumed; an agent that is still live is left alone, and one herdr brought back unnamed is named again. `loom-pi reload` loads new harness code into
running agents at a safe moment.

A watchdog from outside herdr notices when herdr's server dies or an agent is gone (2026-12-08: an OOM kill took herdr
and three projects down unnoticed). `loom-pi watchdog --once` looks now; `loom-pi watchdog install` prints the systemd
--user commands for a timer every 2 minutes and for herdr's server in its own OOM-protected unit (it installs nothing).
Each new problem is an incident event in the lane's workspace and a ping to `<project>-overseer`; with `--restart` a
dead lane starts again with `--continue`. It reads the agent registry (`~/.cache/loom-harness/agents.json`).

Machine leases are kept alive the same way. Put your lab tool's commands in a workspace's loom-distro.json, for
example `"leases": {"list": "mylab leases --json", "extend": "mylab extend {machine} --hours {hours}"}` (the list
prints `MACHINE EXPIRES` lines or a JSON array of {machine, expires}; `listPattern` reads other formats), then run
`loom-pi lease keep --once` there to see what it would extend and `loom-pi lease install` for the timer commands
(every 10 min). It extends only leases you already hold on machines the fleet uses, when less than 45 min is left;
it never takes or releases one. With no `leases` config it does nothing.
