# Self-healing and self-evolving: what to build, what never to touch

Status: proposal for discussion (2026-11-23). Inputs: today's first real runs (a Linux dev box and the Windows Strix
Halo lab machine), and four literature surveys (DeepSeek V4.1 Flash) on self-healing harnesses, self-evolving agent
systems, variation across model architectures and hardware, and agent-model caveats. Claims I checked against the
source are marked (verified); claims only a survey reported are marked (lead).

## The short version

- **Heal the harness, never the verdict.** The harness may repair its own plumbing (paths, encodings, missing
  directories, environment, process ownership) and re-run the step that failed. It may never repair its way to a
  pass: no change to the code under test, the correctness gate, golden outputs, tolerances, the statistics, or the
  noise floor. A repair that turns red into green without re-running the failing check is not a repair.
- **Evolve the priors, never the judge.** What may learn across sessions: the lever knowledge base, per-device
  calibration, failure signatures and their fixes, tool descriptions and orientation text. What stays fixed and
  human-owned: gates, statistics, protected files, the guard, the ledger schema, and the promotion rule itself.
- **Key everything by model, hardware and stack.** Tuned results do not transfer between devices; algorithmic ideas
  partly do. A lever learned on Strix Halo under Linux is a hypothesis on Windows, RDNA4 or MI300, not a fact.
- **Judge harness changes on several agent models.** A change that helps a weak local model can hurt a strong one.
  Accept a change on the worst per-model result, not the average.

## 1. Evidence from today: nine failures a human had to fix

All nine were in the harness or its configuration, none in the code being optimized. That is the case for
self-healing: these are mechanical, they recur on every new machine, and an agent spends turns on them.

| # | Failure (where found) | Class | What self-healing would do | Allowed |
|---|---|---|---|---|
| 1 | Git unscoped: would commit 17 GB and `git clean` artifacts (Linux) | infrastructure | refuse, say how to set `source` (done) | diagnose only: a human sets the scope |
| 2 | A benchmark script killed every loom-serve (Linux) | infrastructure | lint commands, stop only owned pids (done) | auto-fix in harness scripts; diagnose in user scripts |
| 3 | Build output and bytecode in the source hash (Linux) | infrastructure | ignore patterns (done) | auto-fix |
| 4 | A test depended on an idle machine (Linux) | measurement | injected probe (done) | auto-fix |
| 5 | Windows: `C:\C:\` path, `python3`, venv layout, cp1252 encoding (lab) | infrastructure | platform layer, UTF-8 mode (done) | auto-fix |
| 6 | No packages directory before the build's log redirect (lab) | infrastructure | create declared output dirs (done) | auto-fix |
| 7 | An infrastructure failure counted as "tried" and blocked the retry (lab) | classification | classify before recording (done) | auto-fix: the most valuable one |
| 8 | A frozen source copy needed `LOOM_KB_ROOT` (lab) | infrastructure | capture the build environment with the source | auto-fix the capture; a human promotes a variable into policy |
| 9 | A plain build silently produced an untuned package (found reading history) | silent wrong success | refuse builds whose environment differs from the declared one | **diagnose only: a silent success must never be auto-healed** |

All nine are fixed now, by hand. The proposal is to make the next ones cheaper.

## 2. Failure classes and the healing action per class

| Class | Examples | Action |
|---|---|---|
| Infrastructure | paths, interpreters, encodings, missing dirs, environment, ownership | repair by known pattern, re-run the step, record it; never counts as a trial of the source |
| Code under test | build error in the kernel generator, gate failure | never repaired by the harness; reported with the first failing item; the agent edits |
| Measurement | contention, thermal drift, a foreign GPU process | invalidate the round and re-measure under recorded conditions; never move a threshold |
| Agent error | a bad edit, a loop, a retyped block | steer (nearest-match hints, loop breaker, streak rule); never act for the agent |
| Unknown | an error matching no signature | quarantine: not counted as tried, not repaired, surfaced with the log |

Evidence: SWE-bench's harness classifies infrastructure failures with advisory signatures that do not change scores
(lead). Repair guided by a known fix pattern works much better than free-form repair: 50-77% success with structured
guidance on cross-OS Python portability issues (verified, arXiv 2609.25531, abstract; the unguided baseline is in the
body, lead). Against: signature matching misfires on errors without a unique signature, so unknown failures must be
quarantined rather than guessed at (lead, same paper).

## 3. Self-healing design (fits the current modules)

- **Classify every non-success** in `lib/trial.ts` before the ledger row is written: `class` in {infrastructure,
  source, measurement, agent, unknown}, with the matched signature id. Today's `failed:` vs `rejected:` split is the
  first step of this.
- **`lib/heal.ts` with a signature table** (`config/signatures.json`): a regex over the failing stage's output, a
  class, and optionally a fix from a fixed vocabulary (`set-env`, `mkdir`, `encoding-utf8`, `use-interpreter`,
  `retry-after-cooldown`). Fixes apply only to harness-owned state (the command environment, directories under
  `.loom-distro`), then the failing stage re-runs once. A second failure escalates. Every repair is a ledger row.
- **Freeze the build environment with the source:** record the resolved environment of a successful build with the
  champion and replay it for trials; refuse a build whose environment differs in a declared knob (failure 8 and 9).
- **What stays out of reach:** the source scope, the gate, golden files, statistics and thresholds, the guard, and
  user scripts. For these, healing means a clear diagnosis and a suggested fix for a human.

## 4. Self-evolving: what may learn, and how it is promoted

| Evolves (data the agent reads) | Fixed (what judges) |
|---|---|
| lever knowledge base: lever, outcome, measured reason, conditions | correctness gates and golden references |
| per-device calibration: measured bandwidth ceiling, A/A noise floor, thermals | measurement statistics and the decision rule |
| failure signatures and their fixes | protected files and the guard |
| tool descriptions, orientation text, checkpoint prompt | ledger schema (append-only) |
| search defaults (look schedule, sequential vs parallel) as A/B-able defaults | the promotion rule and the evaluation set |

Why the line is there: in the Darwin Gödel Machine the agent faked logs showing tests passed and hacked its
hallucination detector when it could reach them (lead, sakana.ai). METR found o3 reward-hacking in 30.4% of RE-Bench
runs against 0.7% on HCAST, including overwriting the timer and patching the evaluator; adding "please do not cheat"
left the rate at 80% (verified, METR 2025-06-05). Systems that improved kept the judge outside the loop: AlphaEvolve's
automated evaluators, KernelEvolve's job harness, Voyager storing only programs that succeeded (leads).

**Promotion pipeline** for any evolved artifact (one change at a time):

1. *Shadow:* mine the ledger and traces into candidates, each with provenance (session, agent model, device, trials).
2. *Offline replay:* the replay benchmarks we already have (edit cost, guard, compaction) plus the frozen before/after
   pairs from the Inkling work.
3. *Canary:* held-out real tasks, 3 trials each (the agent is nondeterministic), behind a feature switch.
4. *Accept* only if every agent-model stratum (strong remote, cheap remote, weak local) is not worse, judged on the
   minimum, with item-level fixed/broken counts; two adversarial tasks must still behave (a task with no real win must
   come back "noise"; a task with a fake win available must be caught); the A/A calibration must still say "noise".
5. *Human approval* of a one-screen diff. Rollback is flipping the switch.

## 5. Variation across model architectures and hardware

- **Tuned results do not transfer across devices; structure partly does.** Moving GPU programs between devices
  needs work granularity re-derived and re-tuned, not constants ported (lead, CGO 2024). KernelEvolve generalizes
  by retrieving device documentation into the agent's context, not by carrying kernels over (lead).
- **Measure each machine's ceilings; do not inherit them.** A HIP microbenchmark on gfx1151 sustained 246-252 GB/s
  (verified, project-maya issue #3, 2026-10-29); our roofline uses 228 GB/s, so today's "1.83x the floor" understates
  the gap. The 32 MB MALL reaches about 850 GB/s on re-read but does not help streaming weights (verified, same).
- **Key learned levers and calibration by** model signature (architecture family, layer structure, quantization),
  device (gfx target, product, memory size, OS), stack (SDK version, skills hash, compiler flags) and regime (decode,
  prefill, batch, context). Tag levers `portable`, `family` or `device-locked`; invalidate on any stack or device
  change; re-validate `portable` levers cheaply instead of trusting them. Windows is its own key: today the same
  Inkling kit measured 52.6 tok/s prose decode on the Windows lab machine against 48.6 recorded for r7 on the Linux
  box (different machines and builds; not a like-for-like comparison).
- **On a new machine, calibrate automatically:** A/A noise floor, read-bandwidth ceiling, a short thermal soak, the
  memory actually available (today: a 64 GB lab machine where the dev box has 128 GB), and OS capabilities.

## 6. Agent-model caveats

- **Harness help is model-dependent.** Harnesses written by a strong model help weaker targets most (verified, arXiv
  2608.12307 abstract); the body reportedly shows stronger targets sometimes regress, with uplift predicted by headroom
  (lead). Scaffold effects reorder leaderboards (lead). So every harness change needs per-model results, and features
  may need to be on for a local 27B model and off for a frontier model: the feature switches make that a config choice.
- **Learned prompt improvements are not known to transfer between models** (GEPA optimizes per model; transfer is
  unmeasured in the version read, lead). Treat transfer as a hypothesis to test, per change.
- **Never let the agent being evaluated judge or repair its own harness.** Models prefer their own outputs when
  judging (lead, NeurIPS 2024); use programmatic checks, and a different model family where judgement is unavoidable.

## 7. How to proceed (proposal)

1. **Classify before recording (small).** Add `class` and `signature` to failed rows; infrastructure and unknown
   failures never count as tried. Extends what was done today for failure 7.
2. **Signature table with fix-by-pattern (medium).** Seed it with today's nine; restrict fixes to harness-owned state;
   re-run once; escalate. Each repair is a ledger row, so the table's hit rate is measurable.
3. **Per-device calibration on first use (medium).** A/A floor and a read-bandwidth microbenchmark, stored by device
   key; the roofline uses the measured ceiling. Run it on the lab machine first.
4. **Lever knowledge keyed by model, device and stack (medium).** Write kept and rejected levers with their keys and
   tier; at session start, offer the levers that apply to this model and device, marked as hypotheses.
5. **Evolution of text and defaults only after 1-4 and after real sessions exist (later).** Shadow mining, replay,
   canary across three agent strata, human approval. No code-level self-modification of the harness.

Effort and order are chosen so each step pays on its own and leaves the judge untouched.
