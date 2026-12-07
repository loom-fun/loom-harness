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
harness roles: companions, orchestrator, research rounds and release-note rewrites. It has no default.

## Docs

- `docs/getting-started.md`: start a project's agents in herdr, open them, watch them, talk to them
- `DESIGN.md`: the design and the evidence behind it
- `docs/architecture.md`: how the pieces fit
- `docs/trace-schema.md`: the trace format

## Test

```sh
npm test
```

## License

MIT, see `LICENSE`. Third-party notices are in `NOTICE`.
