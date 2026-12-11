# loom-harness

A harness for porting and optimizing [Loom](https://loom-fun.github.io/loom-dev/) model kernels with coding agents.

It runs a fleet of [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) agents, each optimizing one
part of a model port on real hardware (AMD Strix Halo and Radeon GPUs today), for hours at a time and with little
human attention. Every change is measured: it is built, benchmarked against the current best in paired runs, checked
for correctness, and kept only when the measurement says it is better. The harness keeps the record of what was tried,
what worked and what did not, so agents build on each other's results instead of repeating them.

## How it works

- **Lanes.** A lane is one pi agent working in one directory on one goal: decode speed, long-context prefill, a
  kernel family, a port to new hardware. It proposes a change, runs it on a GPU, and keeps or rejects it from the
  numbers. Lanes of one project share their GPUs, their mail and their list of closed doors.
- **Overseers.** Each project has one [Claude Code](https://claude.com/claude-code) session that steers its lanes:
  it sets the backlog, answers questions and moves work between lanes. The harness wakes it only when something needs
  a decision.
- **herdr.** Lanes and overseers run as named agents in [herdr](https://github.com/herdrdev/herdr), one herdr
  workspace per project, so they survive a closed terminal and can be found by name.
- **Lab machines.** GPU work runs on lab boxes over SSH through one queue per GPU, with checks before a run takes
  the lock and a record of every run.

What keeps the fleet working without a person:

- **No idle lanes.** A lane with nothing queued takes the next item of its project's `BACKLOG.md`, then the top hot
  spot of its latest profile, and only then tells the overseer it is idle. While one candidate measures, the lane
  prepares the next.
- **Stuck work is noticed.** The overseer is woken on an overdue job, a long block, a lane idle with nothing running,
  a long tool call or a dialog, and not otherwise. A lane repeating the same failing step is told so.
- **Dead ends stay closed.** A rejected change becomes a closed door that its kernel family is reminded of. Kernels
  already near the hardware's limit get a warning before a build, and changes that worked become recipes other
  projects see.
- **GPUs stay busy and fair.** One lock per GPU, a cap on each lane's queued runs, short runs ahead of long sweeps,
  and a quick reject-only speed check before the full correctness checks.
- **The fleet survives trouble.** Lanes load only the harness's own extensions and answer known foreign dialogs
  themselves, local jobs are refused under memory pressure, and a watchdog outside herdr reports dead agents.

## Install

You need Node.js, [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) 1.5 or newer with your model
provider set up, and [herdr](https://github.com/herdrdev/herdr) 0.9.5 or newer.

```sh
git clone https://github.com/loom-fun/loom-harness.git
cd loom-harness && npm install
ln -s "$PWD/bin/loom-pi" ~/.local/bin/loom-pi
```

`loom-pi` is the command-line tool: it starts pi with the harness loaded and drives the fleet. For overseers, install
their cheat sheet for Claude Code:

```sh
cp -r claude/skills/loom-overseer ~/.claude/skills/
```

## Quick start

```sh
loom-pi init                                     # in a workspace directory: writes loom-distro.json
loom-pi pane new my-lane . --herdr-workspace my-project
loom-pi pane ping my-lane "Read KICKOFF.md, then start the work queue."
loom-pi pane list                                # every agent: project, pane, state, folder
loom-pi digest --wait --project my-project       # wait until something needs you (3 h heartbeat)
```

`docs/getting-started.md` walks through a whole project: starting lanes and an overseer, watching them, talking to
them, and restarting them.

## Configure

Each workspace has a `loom-distro.json`; start from `config/loom-distro.example.json`, or see a real one in
`config/examples/`. The main settings:

- `piModel` (pi `provider/id`) and `thinking`: the model the lane runs on. There is no default; `loom-pi pane new`
  refuses a workspace without one.
- `boxes`: the lab machines a lane may use, with their GPUs (`devices`).
- `extends`: a lane's file can take its project's settings (`"extends": "../loom-distro.json"`) and override only
  what differs.

Every feature that changes what lanes do has a switch here, so it can be turned off. `docs/architecture.md` lists
them all.

## Docs

- `docs/getting-started.md`: start a project's agents, open them, watch them, talk to them
- `docs/supervision.md`: how lanes are kept working, and when the overseer is woken
- `docs/terminal-mux.md`: herdr and the `loom-pi pane` commands
- `docs/architecture.md`: how the pieces fit, and every config switch
- `DESIGN.md`: the design and the evidence behind it
- `docs/research.md`: what other harnesses and the literature do, and what we took from them
- `docs/trace-schema.md`: the trace format

The names `loom-pi`, `loom-distro.json` and `.loom-distro/` come from the project's first name, loom-distro.

## Test

```sh
npm test
```

The tests are deterministic: fakes, temporary directories and injected clocks; no network, models or lab machines.
One test (`test/memcap.test.ts`, the live cgroup scope) uses systemd on Linux and can fail under heavy load.

## License

MIT, see `LICENSE`. Third-party notices are in `NOTICE`.
