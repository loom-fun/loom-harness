// loom-pi status: what the run is doing and how close it is.
//
//   node --test test/dashboard.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { dashboard } from "../lib/dashboard.ts";
import { emitEvent } from "../lib/events.ts";
import { Ledger } from "../lib/ledger.ts";
import { enqueue, recoverStale, takeNext } from "../lib/queue.ts";
import { postTask, takeTask } from "../lib/stages.ts";
import { readState, updateState } from "../lib/state.ts";
import { addItem, finishItem, startItem } from "../lib/workqueue.ts";
import { tmp } from "./helpers.ts";

test("status: the item in progress, the measurement, progress vs baseline and targets, the queue estimate, what needs attention", () => {
  const ws = tmp();
  const cfg = resolveConfig({ workspace: ws, measure: { primary: ["dec_tps", "pf8k_tps"] } }, { cwd: ws });
  const now = Date.parse("2026-11-23T23:00:00Z");
  updateState(cfg.stateDir, (s) => {
    // t6 was kept at +1.1% over t1 in its own session, but its absolute number (a later session) reads lower than
    // t1's; it measured decode only, so it has no prefill number of its own.
    s.baseline = { label: "t1", metrics: { dec_tps: 49.22, pf8k_tps: 1900 } };
    s.champion = { label: "t6", hash: "h", metrics: { dec_tps: 45.89 }, ts: "x" } as any;
    s.claimed = { dec_tps: 1.011, pf8k_tps: 1.02 };
    s.targets = { dec_tps: 56, pf8k_tps: 2209 };
    s.measuring = { trial: "t7", stage: "guards", since: "2026-11-23T22:52:00Z" };
  });
  const ledger = new Ledger(cfg.ledgerPath);
  ledger.append({ kind: "variant", label: "t1", verdict: "baseline (first)" });
  ledger.append({ kind: "variant", label: "t6", verdict: "better" });
  addItem(cfg.stateDir, "decode step");
  addItem(cfg.stateDir, "prefill");
  startItem(cfg.stateDir);
  finishItem(cfg.stateDir, "q1", "done", "t6 kept");
  startItem(cfg.stateDir);
  emitEvent(cfg, "question", "old or new layout?");
  const text = dashboard(cfg, now);
  assert.match(text, /^NOW\n  working on q2 prefill/);
  assert.match(text, /measuring t7 \(guards\) for 8 min/);
  assert.match(text, /NEEDS ATTENTION: #0 .* question: old or new layout\?/);
  assert.match(text, /dec_tps 49\.76 \(1\.1% vs baseline, chained\), target 56: 89% there/);
  assert.match(text, /pf8k_tps 1938\.00 \(2\.0% vs baseline, chained\), target 2209: 88% there/);
  assert.match(text, /1 trials since the baseline, 1 kept/);
  assert.match(text, /QUEUE 1\/2 done/);
});

test("status hygiene: hides stale running/in-flight/box/stage entries after crash or conclusion", () => {
  const ws = tmp();
  const cfg = resolveConfig({ workspace: ws }, { cwd: ws });
  const now = Date.parse("2026-11-29T10:30:00Z");
  const ledger = new Ledger(cfg.ledgerPath);
  // t71 concluded as champion, t161 concluded as rejected, t148 crashed mid-run (dead owner pid), t74 is live.
  ledger.append({ kind: "variant", label: "t71", verdict: "better" });
  ledger.append({ kind: "variant", label: "t161", verdict: "worse" });
  const makeItem = (trial: string, lever: string) => ({
    frozen: { trial, commit: "c", hash: "h", env: {}, submittedAt: "2026-11-29T09:00:00Z" } as any,
    input: { lever } as any,
  });
  const otherLivePid = process.ppid > 1 ? process.ppid : 1;
  enqueue(cfg.stateDir, makeItem("t148", "dead runner lever"));
  takeNext(cfg.stateDir, 999991); // dead owner
  enqueue(cfg.stateDir, makeItem("t74", "live lever"));
  takeNext(cfg.stateDir, otherLivePid); // live other runner owner
  // Stale box slot left on rig2 after t71 finished, live slot on rig3 for t74, stale busy for dead t148.
  updateState(cfg.stateDir, (s) => {
    s.busy = "t148 dead runner lever";
    s.boxes = {
      rig2: { trial: "t71", since: "2026-11-29T09:45:00Z" },
      rig3: { trial: "t74", since: "2026-11-29T10:25:00Z" },
    };
  });
  // Stale stage task for concluded t161 left in stages/running/.
  postTask(cfg.stateDir, { id: "t161-gate", trial: "t161", kind: "gate", guard: "gate", owner: "rig3", champPkg: "c", trialPkg: "t", env: {}, vars: { label: "t161", src: "s", hash: "h" }, postedAt: "" });
  takeTask(cfg.stateDir, (x) => x.id === "t161-gate", otherLivePid, "rig2");

  const text = dashboard(cfg, now, { alive: (pid) => pid === otherLivePid });
  assert.doesNotMatch(text, /t148/);
  assert.doesNotMatch(text, /on rig2: running t71/);
  assert.doesNotMatch(text, /stage tasks of t161/);
  assert.match(text, /on rig3: running t74 for 5 min/);
  assert.match(text, /trials in flight: t74 live lever/);

  // recoverStale also clears state.json markers for crashed trials (busy/boxes/measuring).
  updateState(cfg.stateDir, (s) => {
    s.boxes = { ...(s.boxes ?? {}), rig2: { trial: "t148", since: "2026-11-29T09:00:00Z" } };
  });
  const recovered = recoverStale(cfg.stateDir);
  assert.deepEqual(recovered, ["t148"]);
  const stAfter = readState(cfg.stateDir);
  assert.equal(stAfter.busy, undefined);
  assert.equal(stAfter.boxes?.rig2, undefined);
  assert.equal(stAfter.boxes?.rig3?.trial, "t74");
  assert.ok(fs.existsSync(path.join(cfg.stateDir, "results", "t148.json")));
});

test("status hygiene: NEEDS ATTENTION clears stalled trial notices once the trial finishes, keeps active stalls and questions", () => {
  const ws = tmp();
  const cfg = resolveConfig({ workspace: ws }, { cwd: ws });
  const now = Date.parse("2026-11-29T10:30:00Z");

  // Active trial stall shows NEEDS ATTENTION.
  emitEvent(cfg, "stalled", "trial t72 (PREFILL_CAP=16384) has been running for 9 min (now perf)", { trial: "t72" });
  const whileRunning = dashboard(cfg, now);
  assert.match(whileRunning, /NEEDS ATTENTION: #0 .* stalled: trial t72/);

  // Once t72 concludes (result event), NEEDS ATTENTION disappears even while #0 is still in the last 4 events.
  emitEvent(cfg, "kept", "t71 stack: pf8k_tps +1.15%", { trial: "t71" });
  emitEvent(cfg, "result", "t72 (PREFILL_CAP=16384): rejected (superseded)", { trial: "t72", status: "rejected" });
  const afterDone = dashboard(cfg, now);
  assert.doesNotMatch(afterDone, /NEEDS ATTENTION:/);

  // An unresolved question earlier in the last 4 events still surfaces when a later trial stall resolves.
  const ws2 = tmp();
  const cfg2 = resolveConfig({ workspace: ws2 }, { cwd: ws2 });
  emitEvent(cfg2, "question", "approve tradeoff on q11?");
  emitEvent(cfg2, "stalled", "trial t80 (foo) has been running for 12 min", { trial: "t80" });
  emitEvent(cfg2, "result", "t80 foo: rejected (worse)", { trial: "t80", status: "rejected" });
  const withQuestion = dashboard(cfg2, now);
  assert.match(withQuestion, /NEEDS ATTENTION: #0 .* question: approve tradeoff on q11\?/);

  // Non-trial stall (no trial id) still shows NEEDS ATTENTION.
  const ws3 = tmp();
  const cfg3 = resolveConfig({ workspace: ws3 }, { cwd: ws3 });
  emitEvent(cfg3, "stalled", "stopped 3 times in a row without progress on q10");
  const nonTrialStall = dashboard(cfg3, now);
  assert.match(nonTrialStall, /NEEDS ATTENTION: #0 .* stalled: stopped 3 times in a row/);
});
