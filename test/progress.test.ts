// Progress of a measuring stage (lib/measure.ts progressTracker): which guard, which pair, which run, and the time
// left at the stage's own pace, shown by status and loom-pi status.
//
//   node --test test/progress.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { type RunProgress, progressText, progressTracker, runRounds } from "../lib/measure.ts";
import { runGuards } from "../lib/guards.ts";
import { resolveConfig } from "../lib/config.ts";
import { dashboard } from "../lib/dashboard.ts";
import { setMeasuring, updateState } from "../lib/state.ts";
import { tmp } from "./helpers.ts";

const probe = { procs: async () => [], busy: () => [0], tempC: () => undefined, exists: () => false, memAvailableBytes: () => undefined } as any;

test("progress text: guard, pair, run and time left; no estimate before the first run finishes", () => {
  const r: RunProgress = { pair: 3, pairs: 8, run: 2, arm: "trial", guard: "long64k", guardIndex: 2, guards: 3, maxPairs: 16 };
  assert.equal(progressText(r, []), "long64k (guard 2/3): pair 3/8 (up to 16 if undecided), trial run");
  // 5 pairs after this one (10 runs) plus this run: 11 runs at 2 min = 22 min.
  assert.equal(progressText(r, [120_000, 120_000]), "long64k (guard 2/3): pair 3/8 (up to 16 if undecided), trial run, ~22 min left in this guard");
  assert.equal(progressText({ pair: 1, pairs: 3, run: 1, arm: "champ" }, [60_000]), "pair 1/3, champ run, ~6 min left");
});

test("the tracker times successive runs and starts a new clock for each guard", () => {
  let t = 0;
  const out: string[] = [];
  const on = progressTracker((s) => out.push(s), () => t);
  on({ pair: 1, pairs: 2, run: 1, arm: "champ", guard: "a", guardIndex: 1, guards: 2 });
  t = 60_000;
  on({ pair: 1, pairs: 2, run: 2, arm: "trial", guard: "a", guardIndex: 1, guards: 2 });
  t = 999_000;
  on({ pair: 1, pairs: 2, run: 1, arm: "champ", guard: "b", guardIndex: 2, guards: 2 });
  assert.match(out[1], /~3 min left in this guard/);
  assert.doesNotMatch(out[2], /min left/, "a new guard has no pace yet");
});

test("runRounds and runGuards report every run with its pair and guard", async () => {
  const cfg = resolveConfig({ workspace: tmp(), measure: { guards: [{ name: "g1", command: "x", pairs: 2 }, { name: "g2", command: "y", pairs: 2 }], guardMaxPairs: 2 } } as any, { cwd: tmp() });
  const seen: RunProgress[] = [];
  const md = { cfg, probe, sleep: async () => {}, runPerf: async () => ({ ok: true as const, metrics: { x_tps: 1 } }), onRun: (r: RunProgress) => seen.push(r) };
  await runRounds(md, "c", "t", 2, 0);
  assert.deepEqual(seen.map((r) => `${r.pair}/${r.pairs}:${r.run}:${r.arm}`), ["1/2:1:champ", "1/2:2:trial", "2/2:1:trial", "2/2:2:champ"]);
  seen.length = 0;
  await runGuards({ ...md, runCommand: async () => ({ ok: true as const, metrics: { pf_tps: 100 } }) }, cfg, "c", "t");
  assert.deepEqual([...new Set(seen.map((r) => `${r.guard} ${r.guardIndex}/${r.guards}`))], ["g1 1/2", "g2 2/2"]);
});

test("status shows the measuring detail", () => {
  const ws = tmp();
  const cfg = resolveConfig({ workspace: ws }, { cwd: ws });
  updateState(cfg.stateDir, (s) => setMeasuring(s, "t33", "guards", new Date(), "long64k (guard 2/3): pair 3/8, trial run, ~22 min left in this guard"));
  updateState(cfg.stateDir, (s) => setMeasuring(s, "t33", "guards", new Date(Date.now() + 5000), "long64k (guard 2/3): pair 4/8, champ run"));
  const st = JSON.stringify(dashboard(cfg));
  assert.match(st, /measuring t33 \(guards\) for .*: long64k \(guard 2\/3\): pair 4\/8, champ run/);
});
