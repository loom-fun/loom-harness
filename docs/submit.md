# loom_submit: agents reason, scripts run

Status: implemented 2026-12-10 (core: `lib/recipe.ts`, `lib/submitrun.ts`, `lib/submitclass.ts`, `lib/pairs.ts`,
`lib/conclude.ts`, transports `lib/transport*.ts`, runner `scripts/submit-run.mjs`). Off unless loom-distro.json has a
recipe: with no recipe the tool is hidden and nothing changes.

A lane proposes and edits; the harness runs everything else. `loom_submit` takes a candidate and runs the project's
recipe: stage it, build, screen, paired bench against the champion, gates, verdict, record. The lane is woken only with
a verdict (kept, rejected, inconclusive), a failure of its own change (compile, runtime, test, with the relevant log
lines), or "unmeasured" after the harness's own retries. Infra failures (ssh, busy machine, heat, the champion failing
too) are retried by the harness and never wake the lane. `job_start` by hand stays for work no recipe covers.

Nothing in the core knows a machine, vendor, model or metric: machines and devices come from `boxes`, metric names from
the recipe and from the bench's own output lines.

## The tool

```
loom_submit { lever, hypothesis, family, commit?, recipe?, env?, pairs?, primary?, notes? }
```

- `commit`: the candidate (default: the work tree as it is now, snapshotted under `refs/loom-distro/trials/tN`; the tree
  itself is untouched).
- `recipe`: a key of `submit.recipes` (default: `default`).
- `env`: env knobs for the candidate arm, merged onto the champion's (`{candEnv}`; `null` removes one).
- `primary`: the metrics this lever targets, judged instead of the recipe's primary ones (a prefill lever on the
  prefill rows); names must be among `bench.metrics`.
- `pairs`: the most bench pairs (the recipe's looks below it, then it).
- Several calls queue back to back (at most 4 in flight); the lane should keep 2-3 candidates queued.
- Refusals reuse loom_try's: a pause, idea and lead rules, the same-failure streak, a repeat of a measured candidate
  (same tree, env and recipe), a no-op against the champion. Matching closed doors are shown, as with loom_try.
- The reply is at once ("t12 ...: queued for recipe default on box-a:gpu1"); the verdict arrives later as a message
  "Result of t12: ...".
- `loom-pi submit status` (in flight, latest verdicts), `loom-pi submit list` (recipes, whether each can run, calibrated
  or not), `loom-pi submit calibrate [RECIPE] [--pairs N]`.

What lanes are told (lib/prompt.ts submitLine, the loom-distro skill): agents reason, scripts run. With a recipe, a
candidate is one loom_submit call, variants one loom_shootout, a profile one loom_profile, a release one loom_release;
no per-candidate wrapper, sweep, profile or parse scripts; no polling (the verdict says how long it waited and carries
the mail); 2-3 candidates queued.

## Recipe (loom-distro.json `submit.recipes`)

Recipes live under `submit.recipes`, by name. (Top-level `recipes` is the cross-project recipe memory, lib/recipes.ts,
a different thing.)

```jsonc
"submit": { "recipes": {
  "default": {
    "transport": "boxjob",                 // local | safeRun | boxjob | cli; default: local without a box, safeRun when the box has safeRun, else boxjob
    "box": "box-a", "device": "gpu1",      // a boxes[].name (none: this machine); device: one GPU of boxes[].devices
    "stage":   "...",                      // this machine: put {commit} at {candDir} (run for the champion too, once per commit)
    "candDir": "~/submit/{lane}/{commit}",
    "check":   "...",                      // optional, this machine: CPU tests of the candidate ({src}: its exported tree); failure = compile
    "build":   "...",                      // optional, the recipe's machine: build {candDir} (champion once per commit); failure = compile
    "screen":  { "cmd": "...", "pairs": 1, "barPct": 0.5, "slackPct": 1 },   // optional, reject-only (lib/screen.ts rule)
    "bench":   { "cmd": "...", "looks": [3, 6, 10], "metrics": ["tok_s", "ttft_ms"], "primary": ["tok_s"],
                 "lowerIsBetter": ["ttft_ms"] },
    "gates":   [ { "name": "exact", "cmd": "...", "timeoutS": 3600 } ],     // run only when the bench says keep
    "profile": { "cmd": "...", "results": ["{out}/k.csv"], "parse": "...", "scenarios": ["dec"] },   // optional: loom_profile, and after a keep
    "keep":    { "noiseFloorPct": 0.5, "maxRegressPct": 2, "requireGates": ["exact"] },
    "retries": 2, "retryWaitS": 60,
    "timeoutS": { "stage": 600, "build": 1800, "screen": 900, "bench": 3600 },
    "outDir": "{candDir}/loom-out/{trial}-{step}"
  }
} }
```

`submit.repo` (default: the workspace): the git repo candidates are committed in, when the lane's workspace holds only
its config and notes and the code lives in a clone elsewhere (relative to the config's directory). Commits, trial refs,
`{src}` exports, the default stage and a keep's champion commit all use it; the harness's state stays in the workspace.

Defaults: `looks` [3, 6, 10]; `primary` empty means every metric is primary; `requireGates` every gate; `retries` 2;
`retryWaitS` 60 (x the retry number); `noiseFloorPct` 1; `maxRegressPct` 2. On the local transport `stage` defaults to
`git -C {repo} archive {commit}` into `{candDir}` (default `STATE/submit-cands/{commit}`), so a bench alone is a recipe. A metric is
higher-is-better unless `bench.lowerIsBetter` names it (no guessing from names). `loom-pi submit list` shows a recipe's
problems: an unknown box, device, transport or placeholder, bad looks, a `requireGates` name that is no gate.

Placeholders: `{commit}` `{champion}` (champion commit) `{candDir}` `{championDir}` `{trial}` `{lane}` (the workspace's
tag) `{pairs}` `{offset}` (pairs already run, so ABBA order continues across looks) `{out}` (the step's output dir,
`outDir`) `{candEnv}` and `{champEnv}` (the arms' env knobs as `K=V` words) `{src}` (check: the candidate's exported tree)
`{workspace}` `{repo}` (submit.repo) `{box}` `{device}` `{step}` `{variants}` (shootout) `{scenario}` (profile) `{dir}` `{log}` `{files}` (the
profile's parser) and the machine's `vars` (a box's `boxes[].vars`; a CLI machine's
`cli.machines[box].vars`). A control run on the champion fills the candidate's
placeholders with the champion's.

## Transports (lib/transport.ts)

| Transport | Where | Lock | Notes |
|---|---|---|---|
| local | this machine, no ssh | the local GPU lock for bench, screen, gate, profile | exit 99 = halt (incident) |
| safeRun | a box with `boxes[].safeRun` (lib/transport-saferun.ts; box-run.mjs wraps it) | the device's lock | preflight, detached run, HALT fault report and DENY |
| boxjob | a box without its own runner (lib/transport-boxjob.ts; box-job.mjs wraps it) | the box hold, the device's GPU lock with gpuLocks.enabled | script preflight on the box first; exit 99 = halt |
| cli | a machine driven by an external CLI (its own module) | a lock-only GPU lock | |

Every step of every transport writes a `box-runs.jsonl` row (stage, check, build, screen, bench, gate, profile) with
its wait and hold seconds and its `LOOM_PHASE` markers. Stage and check always run on this machine.

## Output contracts (lib/pairs.ts)

- **bench** prints one line per pair: `LOOM_PAIR {"order":"AB"|"BA","champion":{"metric":v,...},"candidate":{...}}`.
  Pair i of the whole bench (`{offset}` + i) runs AB when even, BA when odd; the verdict notes pairs out of order.
  A metric missing from a pair (either arm) is left out for that pair only.
  An adapter may produce these lines from a script's own summary file; the line is the contract.
- **screen** prints the same `LOOM_PAIR` lines (fewer pairs).
- **gates** print `LOOM_GATE {"name":"exact","pass":true,"detail":"48/48"}`; no line = crash.
- Any step may print `LOOM_PHASE NAME EPOCH_S` (lib/boxruns.ts).
- The lines are read from the step's whole log when the transport leaves one (`STATE/submit/tN/steps/TAG/step.log`),
  else from its tail, which keeps every contract line of a dropped head (lib/transport.ts tailOf).

## Write a recipe for your hardware

You need one bench script that runs both arms and prints `LOOM_PAIR` lines, and (optionally) gate scripts that print
`LOOM_GATE` lines. The harness does the rest: staging, the champion's build, looks, the statistics, retries, records.

A bench script takes the two builds, how many pairs and where to start:

```bash
#!/bin/bash
# bench.sh CHAMPION_DIR CANDIDATE_DIR PAIRS OFFSET: one LOOM_PAIR line per pair, ABBA order from OFFSET.
measure() { "$1/run_benchmark" --json | jq -c '{tok_s: .tokens_per_s, ttft_ms: .ttft_ms}'; }
for ((i = $4; i < $4 + $3; i++)); do
  if ((i % 2 == 0)); then o=AB; a=$(measure "$1"); b=$(measure "$2"); else o=BA; b=$(measure "$2"); a=$(measure "$1"); fi
  echo "LOOM_PAIR {\"order\":\"$o\",\"champion\":$a,\"candidate\":$b}"
done
```

A minimal recipe for one workstation GPU (no boxes; stage defaults to exporting each commit):

```jsonc
"submit": { "recipes": {
  "default": {
    "build": "make -C {candDir}",
    "bench": { "cmd": "bash {workspace}/bench.sh {championDir} {candDir} {pairs} {offset}", "primary": ["tok_s"],
               "lowerIsBetter": ["ttft_ms"] },
    "keep": { "noiseFloorPct": 1 }
  }
} }
```

Then calibrate the machine once (`loom-pi submit calibrate`: the champion on both arms) so the floors are what it can
resolve. A worked example with a gate is in `templates/recipes/local-example/`. Recipes for a particular project and
lab (boxes, devices, adapters for existing scripts) live under `templates/recipes/<project>/`.

## Verdict (lib/submitrun.ts judgeLook)

`decide()` (lib/measure.ts) over the pairs after each look in `bench.looks` (default 3, 6, 10 pairs; 99% at interim
looks, 95% at the last). Anything undecided runs the next look by itself; a clear win, a clear loss or a resolved flat
result stops early; only after the last look is it inconclusive and handed to the lane;
noise floors from the A/A calibration keyed by `box` or `box:device` (`loom-pi submit calibrate`), else
`keep.noiseFloorPct` and the verdict says "uncalibrated".
- keep: every primary metric better (its interval above the floor), then every `requireGates` gate passing;
- rejected: a primary metric worse, or a confident regression of any metric (its interval's best end beyond
  `-maxRegressPct`; one noisy row never vetoes), or every primary resolved but not all better (noise), or the
  screen's best bound under its bar, or a required gate failing (test);
- inconclusive: still open after the last look, or a gain the machine cannot resolve: a primary flat against a
  calibrated floor above `keep.noiseFloorPct` with its estimate up and a worthwhile gain still inside its interval
  (the floor is the box's resolution, not the smallest gain worth keeping): the lane judges from the numbers.

## Failure classes (lib/submitclass.ts)

| Class | Examples | Who acts |
|---|---|---|
| infra | ssh 255 or a dropped connection, busy / lock timeout (7, 96, 97), anything on the champion's arm, a bench or gate that fails on the champion too, a preflight refusal of a script outside the change, the harness unable to run a step | the harness reruns the step (`retries`, `retryWaitS`), then "unmeasured" |
| compile | stage/check/build non-zero or timed out, a dry run, a preflight refusal of a file the change touched | the lane repairs |
| runtime | the candidate's bench, screen or gate crashes while the champion's control runs | the lane repairs |
| test | a required gate says fail while it passes on the champion | the lane repairs or drops (a closed door is recorded) |
| halt | exit 99 (halted the box), 98 (the box is halted), 95 (DENY) | never retried; an incident goes to the overseer |

A bench, screen or gate that fails on the candidate is run once on the champion (one A/A pair for a bench) before it is
classified. The lane's message carries only the relevant lines: the first error with a little context and the tail.

## Shootout (lib/shootout.ts, `loom_shootout`)

Several variants of one idea (commits, env knob sets, or both) against the champion in one locked microbench run,
ranked for the agent. A shootout never keeps anything: the agent reads the ranking and submits what deserves a full
measurement with `loom_submit {commit, env}`. It only rejects: a variant clearly worse (a primary metric confidently down,
or any metric confidently down more than `keep.maxRegressPct`) gets a rejected lever row (`LEVER [NAME]`) and a closed
door, so nobody tries it again by hand.

```
loom_shootout { lever, hypothesis, family, variants: [{ name?, commit?, env? }], recipe? }
```

- `commit`: a commit, `champion`, or nothing (the work tree as it is now, snapshotted once for the whole shootout).
- `env`: knobs on top of the champion's. A single quote in a knob is refused (`{variants}` is one single-quoted word).
- At most `shootout.maxVariants` (default 6) variants; names default to v1, v2, ...; `champion` is reserved.

```jsonc
"shootout": {
  "kind": "shootout",
  "build": "make -C {candDir}",                    // stage/build/check as in a bench recipe, once per commit
  "shootout": { "cmd": "bash {workspace}/microbench.sh {championDir} {variants} {pairs}", "pairs": 3, "maxVariants": 6,
                "metrics": ["us"], "primary": ["us"], "lowerIsBetter": ["us"], "then": "default" },
  "keep": { "noiseFloorPct": 1, "maxRegressPct": 2 }
}
```

The harness stages and builds the champion and each distinct commit (a variant whose stage, build or check fails is
dropped and shown with its log lines), then runs `shootout.cmd` ONCE, one hold of the machine's lock, with `{variants}`:
`[{"name","commit","dir","env","envWords"}, ...]`. The command prints `LOOM_PAIR {"variant":NAME,"order":...,"champion":
{...},"candidate":{...}}` per pair and variant (each variant's ABBA order from 0). No pairs at all is checked on the
champion (`{variants}` holding one variant named `champion`): failing there too is infra, retried, then unmeasured.

Each variant is judged with loom_submit's rule at a last look (judgeLook, 95%): `leads` (every primary better),
`open`, `flat` (resolved, no gain) or `rejected`; ranked by state, then mean primary delta. The message lists them with
deltas, CIs, commit and knobs, names the leader and the recipe to submit it to (`then`, default `default`). `verdict.json`
has `verdict: "shootout"` and the ranking. An example is `templates/recipes/local-example/microbench.sh`.

## Profile (lib/recipeprofile.ts, `loom_profile`)

Running, fetching and parsing a profile are scripts; reading it is the agent's. With a recipe that has a `profile`,
`loom_profile {scenario, recipe?, commit?}` starts a job (scripts/profile-run.mjs, `loom-profile-*`) that stages and
builds the commit (default: the champion) like any candidate, runs `profile.cmd` with `{scenario}` on the recipe's
machine through its transport (queued on its lock, infra retried), brings back `profile.results`, and runs
`profile.parse` on this machine with `{dir}` (the step's local directory, with `step.log`), `{log}` and `{files}` (the
fetched results, quoted). The parser's stdout, at most `profile.maxLines` (40) lines, is all the agent gets, when the
job ends. Without a parser, `LOOM_HOTSPOT {"kernel":...,"pct":...,"calls":...,"ms":...}` lines in the step's log become
the table (print those when the parser has to run where the traces are); without either, the log's last lines.
`profile.scenarios` limits the scenarios (the first is the one profiled after a keep, whose table is in the verdict).
Raw outputs stay under `STATE/submit/profiles/`. The boxjob transport brings no files back (safeRun and cli do): on such a
box, parse where the traces are (the profile command prints `LOOM_HOTSPOT` lines or its own table, and `parse` may read
`{log}`). A workspace with a local `commands.profile` keeps the local profile
unless `recipe` or `commit` is given. The example is `templates/recipes/local-example/profile.sh` and `hotspots.sh`.

## Release (lib/releaserecipe.ts, `loom_release`, `loom-pi submit release`)

A recipe of kind `release` lists what makes a release of one commit (default: the champion), in order: verify the
candidate, build the card and artifacts, the gates, and last the publish steps (a push to a public hub). The harness
runs them through the recipe's transport (`where: "local"` runs a step on this machine); each must exit 0 and any
`LOOM_GATE` line it prints must pass. A failing step stops the release (`release-failed` event); infra is retried.

```jsonc
"release": {
  "kind": "release", "build": "make -C {candDir}",
  "release": { "steps": [
      { "name": "verify", "cmd": "bash {workspace}/release.sh verify {candDir} {commit}" },
      { "name": "card",   "cmd": "bash {workspace}/release.sh card {candDir} {commit}", "where": "local" },
      { "name": "gates",  "cmd": "bash {workspace}/gate.sh {candDir}" },
      { "name": "publish", "cmd": "bash {workspace}/release.sh publish {candDir} {commit}", "publish": true } ],
    "approve": [] }
}
```

**Publishing is never automatic.** A publish step runs only when that exact commit is approved for that recipe: a commit
(7 to 40 hex characters) a person wrote into `release.approve`, or a recorded decision `approve release RECIPE COMMIT`
(`loom-pi submit approve-release RECIPE COMMIT [--by NAME]`, which the user or an overseer runs; it is a
`loom-pi decide` decision). The lane's guard refuses both commands from a lane's shell or jobs, and loom-distro.json is a
protected file. Without an approval the run stops before the first publish step, says "awaiting approval" with the
command, and raises a `ready-for-release` event for the overseer. Each finished step is marked under
`STATE/submit/releases/RECIPE/COMMIT/`, so running the release again after the approval runs only what is left, and a
publish step that succeeded never runs again for that commit. Lanes start it with `loom_release {recipe?, commit?}` (a
`loom-release-*` job whose end carries the outcome); overseers with `loom-pi submit release [RECIPE] [--commit C]`.

## Mail and locks while a submission runs (lib/submitmail.ts, `submit.foldMail`)

Routine work rides on the verdict instead of waking the lane on its own (`submit.foldMail`, default on; it only acts
while a recipe item is in flight):

- **Mail.** While a loom_submit or shootout item is queued or running, or its verdict waits for delivery, non-urgent
  mail waits up to `submit.mailHoldMaxMin` (240 min; `supervise.wakeMaxHoldMin` otherwise). The verdict message ends
  with `Mail while it ran (N: sender n, ...)`: urgent mail whole, the rest cut to 240 characters, all marked delivered
  and read. Urgent mail is never held (it is steered in at the next turn boundary, as before), and mail from a lane
  the agent is blocked on is not held either.
- **Locks and queue.** The queued reply names who holds the recipe machine's lock now ("it queues; the result says how
  long it waited"), and the verdict says how long the run waited in the queue (10 min or more) and for the lock (a
  minute or more): `note: waited 45 min in the queue before it started; waited 30 min for the lock on box-a ...`
  (`waited` in verdict.json). Shootout, profile and release outcomes say the same.
- **HALT.** A halted box is a halt verdict (never retried, an incident for the overseer); the message tells the lane to
  `loom_block {on: "halt"}` if it has nothing else to do, which wakes it when the halt is cleared.

So a lane never needs `gpu status`, HALT checks or mail polling while its candidates run.

## Record (lib/conclude.ts)

The same APIs loom_try uses: a variant row (stages, rounds, metrics, verdict, conditions: hash, box, device, recipe,
measuredOn), a lever row (kept, rejected, inconclusive; open for a compile or runtime failure; none when unmeasured), a
closed door on a reject, and on a keep the champion commit (`git.adopt`), state.json's champion (commit, env, metrics,
measuredOn `box[:device]`) and a line in the cross-project recipe memory when it is on. Events: kept, result, infra.
Each submission's directory `STATE/submit/tN/` holds its step logs, the profile log after a keep and a one-line
`verdict.json` for overseers: `verdict` (kept, rejected, inconclusive, failed, unmeasured or halted) and a one-line
`summary` (what the overseer watcher reads), then status, class, why, measuredOn, uncalibrated, pairs, retries,
per-metric deltas with CIs and gates. A candidate frozen on an older champion is rebased onto the current one first (loom_try's
rebaseOntoChampion), or fails with what to take from the champion.

Left out of v1 on purpose (loom_try has them): the stack of small exact changes, promotion batches, warm A/B, the kernel
proxy, mechanism checks, needs-user rules, trial spread.
