# loom-distro

A [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) package for porting and optimizing
[Loom](https://loom-fun.github.io/loom-dev/) model kernels with an agent: a cheap-first variant pipeline, a benchmark
ledger, background trials and jobs, edit economy, compaction, and structured traces.

## Install

Requires pi 1.5 or newer and Node.js. Add this directory to `packages` in `~/.pi/agent/settings.json`, or launch
through the wrapper:

```sh
bin/loom-pi <workspace> [launcher options] -- [pi options]
```

## Configure

Each workspace has a `loom-distro.json`; `config/loom-distro.example.json` is a starting point and
`config/examples/` has a real one. Set `piModel` to the model (pi `provider/id`, or a claude alias) for the pi-backed
harness roles: companions, orchestrator, research rounds and release-note rewrites. It has no default. Set
`thinking` too if the main agent should not run at pi's own level; `loom-pi pane new` starts pi with both and refuses a
workspace with no model. A lane's file can say `"extends": "../loom-distro.json"` to take its project's settings and
override only what differs.

## Run unattended

A project is a herdr workspace with one Claude Code overseer and several pi lanes; `docs/getting-started.md` walks
through it. What keeps the lanes working without a person:

- lanes never park: with nothing queued they take the next item of the project's `BACKLOG.md`, then the top hot spot
  of the latest profile, and only then tell the overseer they are idle (`docs/supervision.md`);
- a stuck lane is noticed: `loom-pi digest --wait` wakes the overseer on an overdue job, an old block, a lane idle
  with nothing running, a long tool call or a dialog, and stays quiet while all is well; a lane repeating the same
  failing call is told so;
- lab boxes are shared fairly: one lock per GPU, a cap on queued runs per lane, checks before queueing, and a record
  of every run (`loom-pi gpu usage` shows busy time, waits and empty-queue time per box);
- dead ends stay closed: a rejected lever becomes a closed door its family is reminded of, kernels near their roof
  get a warning before a build, and kept levers become recipes other projects see;
- lanes load only the harness's extensions (`lane.globalExtensions`), answer known foreign dialogs themselves, and
  refuse local jobs under memory or `/tmp` pressure; `loom-pi watchdog` checks the fleet from outside herdr.

## Overseers

Overseers drive the lanes through `loom-pi pane` (list, new, ping, state, keys, answer, move, relaunch, restore) and
`loom-pi tell`, not raw herdr or tmux. Install their cheat sheet for Claude Code:

```sh
cp -r claude/skills/loom-overseer ~/.claude/skills/
```

## Docs

- `docs/getting-started.md`: start a project's agents in herdr, open them, watch them, talk to them
- `DESIGN.md`: the design and the evidence behind it
- `docs/architecture.md`: how the pieces fit
- `docs/supervision.md`: how lanes are kept working and when the overseer is woken
- `docs/terminal-mux.md`: herdr and tmux, and the `loom-pi pane` commands
- `docs/trace-schema.md`: the trace format

## Test

```sh
npm test
```

The tests are deterministic: fakes, temporary directories and injected clocks, no network, models or lab machines.
One test (`test/memcap.test.ts`, the live cgroup scope) uses systemd on Linux and can fail under heavy load.

## License

MIT, see `LICENSE`. Third-party notices are in `NOTICE`.
