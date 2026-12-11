# loom_submit: agents reason, scripts run

Status: contract fixed 2026-12-10 (this file and `lib/transport.ts`); implementation in progress. Plan and evidence:
`~/.cache/improve-round3/PLAN-deterministic.md` (outside the repo).

A lane proposes and edits; the harness runs everything else. `loom_submit` takes a committed candidate and runs the
project's recipe: stage it on the box, build, screen, paired bench against the champion, gates, verdict, record. The
lane is woken only with a verdict (kept, rejected, inconclusive), a failure of its own change (compile, runtime, test,
with the relevant log lines), or "unmeasured" after the harness's own retries. Infra failures (ssh, busy box, thermal,
the champion failing too) are retried by the harness and never wake the lane. `job_start` by hand stays for work no
recipe covers.

## The tool

```
loom_submit { lever, hypothesis, family, commit?, recipe?, env?, pairs?, notes? }
```

- `commit`: the candidate (default: commit the work tree's changes as the candidate).
- `recipe`: a key of `recipes` (default: `recipes.default`).
- `env`: extra env knobs for the candidate arm only (knob-only candidates need no commit).
- Several calls queue back to back; the lane should keep 2-3 candidates queued.
- Refusals reuse loom_try's: a closed door, streak and family rules, a repeat of a measured candidate.

## Recipe (loom-distro.json `recipes`)

```jsonc
"recipes": {
  "default": {
    "transport": "boxjob",                 // local | safeRun | boxjob | cli; default: local without a box, safeRun when the box has safeRun, else boxjob
    "box": "mybox", "device": null,        // a boxes[].name (none: this machine); device: one GPU of boxes[].devices
    "stage":   "...",                      // laptop: put {commit} on the box at {candDir} (champion likewise, cached by commit)
    "candDir": "~/submit/{lane}/{commit}",
    "check":   "...",                      // optional, laptop: CPU tests of the candidate; failure = compile class
    "build":   "...",                      // optional, box: build {candDir}; failure = compile class
    "screen":  { "cmd": "...", "pairs": 1 },          // optional, reject-only (lib/screen.ts)
    "bench":   { "cmd": "...", "looks": [2, 4, 6], "metrics": ["decode_tps_short"], "primary": ["decode_tps_short"],
                 "lowerIsBetter": [] },
    "gates":   [ { "name": "full50", "cmd": "...", "timeoutS": 3600 } ],     // run only when the bench says keep
    "profile": { "cmd": "..." },           // optional, run after a keep (attribution); output kept for the agent
    "keep":    { "noiseFloorPct": 0.5, "maxRegressPct": 2, "requireGates": ["full50"] },
    "retries": 2,
    "timeoutS": { "stage": 600, "build": 1800, "screen": 900, "bench": 3600 }
  }
}
```

Placeholders: `{commit}` `{champion}` (champion commit) `{candDir}` `{championDir}` `{trial}` `{lane}` `{pairs}`
`{offset}` (pairs already run, so ABBA order continues across looks) `{out}` (the step's output dir on the box) and
the box's `vars` (`{python}`, `{venv}`, ...). `{candEnv}` expands to the candidate's env knobs as `K=V` words.

## Output contracts

- **bench** prints one line per pair: `LOOM_PAIR {"order":"AB"|"BA","champion":{"metric":v,...},"candidate":{...}}`.
  An adapter may produce these from a script's own summary file; the line is the contract.
- **screen** prints the same `LOOM_PAIR` lines (fewer pairs).
- **gates** print `LOOM_GATE {"name":"full50","pass":true,"detail":"83/83 ..."}`; no line = crash.
- Any step may print `LOOM_PHASE NAME EPOCH_S` (lib/boxruns.ts).

## Verdict

`decide()` (lib/measure.ts) over the pairs, looks as in `bench.looks`; noise floor from calibration keyed by
`box:device` (A/A runs), else `keep.noiseFloorPct` and the verdict says "uncalibrated". Keep needs: every primary
metric's CI above the floor, no metric down more than `maxRegressPct`, every `requireGates` gate passing. Anything
undecided after the last look is inconclusive and goes to the agent to judge.

## Failure classes (lib/submitclass.ts)

| Class | Examples | Who acts |
|---|---|---|
| infra | ssh 255, box busy / lock timeout, thermal, timeout on the champion arm, a gate or bench that fails on the champion too, a script outside the change missing | harness retries (`retries`), then "unmeasured" |
| compile | stage/check/build non-zero, preflight error on a changed file | agent repairs |
| runtime | candidate arm crashes while the champion arm runs | agent repairs |
| test | a gate fails | agent repairs or drops |
| halt | box HALT (exit 99) | never retried; incident to the overseer |

## Record

On every outcome: ledger and lever rows, a box-runs row per step; on reject a closed door; on keep the champion
(state.json: commit, env, metrics, measuredOn `box:device`) and a recipe line for other projects.
