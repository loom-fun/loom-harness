// The fleet (DevLab lanes and devices, release lanes, GPU refusals) is config, not code: with the values that used to
// be hardcoded (test/helpers.ts fleetConfigRaw, under generic names) the harness decides as before; with none, the
// features do nothing or refuse with a message naming the key.
//
//   node --test test/fleet-config.test.ts

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { loadConfig, resolveConfig } from "../lib/config.ts";
import type { DevlabRunRecord } from "../lib/devlab.ts";
import { planRefillBatches } from "../lib/devlabcampaign.ts";
import { ingestBatchArtifacts, parseDevlabArtifactsDir, resolveLaneStateDir } from "../lib/devlabingest.ts";
import { enqueueDevlabItem, sortPendingQueue, validateQueueSubmission } from "../lib/devlabqueue.ts";
import { tryAcquire } from "../lib/gpulock.ts";
import { createEmptyLaneStore, enqueueLaneCandidate, renderLaneStatusTable, routeLaneAlert } from "../lib/releaselane.ts";
import { fleetConfigRaw, tmp, writeFleetConfig } from "./helpers.ts";

const SHA = "1158850f7858ab6b89b90909a9523835adc8aadd";
const ROOT = path.resolve(import.meta.dirname, "..");
const OVERNIGHT = Date.parse("2026-12-03T04:00:00Z"); // 20:00 PT

test("config: lanes get neutral defaults and resolved paths; nothing configured means no lanes, devices, release lanes or refusals", () => {
  const cfg = resolveConfig({
    devlab: { lanes: { a: { handoff: "~/h.md" }, b: { role: "shared", stateDir: "rel/.loom-distro" } }, devices: { d0: {} } },
    releaseLanes: { a: { workspace: "~/work/a", alert: { file: "~/alerts/a.md" } } },
  }, { cwd: "/ws", home: "/home/u" });
  assert.deepEqual(cfg.devlab.lanes.a, {
    role: "primary", modelCard: "", pinModelCard: false, classes: [], tagDevice: false, evidenceLadder: false, closedDoors: [],
    maxPending: 0, maxKbenchPending: 0, labelRank: {}, decodeFloors: {}, kbenchConfirm: "",
    stateDir: "", handoff: "/home/u/h.md", kbenchDir: "",
  });
  assert.equal(cfg.devlab.lanes.b.stateDir, "/ws/rel/.loom-distro");
  assert.deepEqual(cfg.devlab.devices.d0, { aliases: [], runnerLabels: [] });
  assert.equal(cfg.releaseLanes.a.workspace, "/home/u/work/a");
  assert.deepEqual(cfg.releaseLanes.a.alert, { file: "/home/u/alerts/a.md" });

  const empty = resolveConfig({}, { cwd: "/ws", home: "/home/u" });
  assert.deepEqual(empty.devlab.lanes, {});
  assert.deepEqual(empty.devlab.devices, {});
  assert.deepEqual(empty.releaseLanes, {});
  assert.deepEqual(empty.gpuLocks.refuse, []);
});

test("no fleet configured: submissions and release enqueues are refused, results stay in the ingesting workspace, kbench manifests are not written", () => {
  const ws = tmp("fleet-empty-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ name: "solo" }));
  const cfg = loadConfig(ws);
  assert.throws(
    () => validateQueueSubmission({ lane: "alpha", jobClass: "P1", kind: "gates", card: `o/r@${SHA}`, label: "x" }, cfg.devlab),
    /no DevLab lanes configured: set devlab.lanes in loom-distro.json/,
  );
  const cli = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "scripts", "devlab-submit.mjs"),
    "--lane", "alpha", "--class", "P1", "--kind", "gates", "--card", `o/r@${SHA}`, "--label", "x", "--queue", path.join(ws, "q.jsonl"), "--ws", ws], { encoding: "utf-8" });
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /no DevLab lanes configured/);
  assert.throws(() => enqueueLaneCandidate(createEmptyLaneStore(), cfg.releaseLanes, { name: "c", pkgDir: "/p", source: "own", headlineDeltasPct: {} }), /no release lanes configured/);
  assert.match(renderLaneStatusTable(createEmptyLaneStore(), Date.now(), cfg.releaseLanes), /lanes: none configured/);
  assert.equal(resolveLaneStateDir("alpha", cfg.stateDir, cfg.devlab.lanes), cfg.stateDir);

  // The planner still runs: items naming no lane form batches naming none.
  const plan = planRefillBatches(cfg.devlab, [], [{ id: "p1", jobClass: "P1" }], OVERNIGHT, 0);
  assert.deepEqual(plan.batches.map((b) => [b.lane, b.device, b.items.length]), [[undefined, undefined, 1]]);

  const art = path.join(ws, "art");
  fs.mkdirSync(art, { recursive: true });
  fs.writeFileSync(path.join(art, "kbench_results.json"), JSON.stringify({ results: [{ label: "wrapup-k1", card: `o/r@${SHA}`, ladderPass: true, loads: { pass: true }, kbench: { measuredSpeedup: 1.2 }, amdahl: { amdahlGainPct: 2 } }] }));
  const confirm = path.join(ws, "confirm.jsonl");
  const ing = ingestBatchArtifacts({ runRec: runRec("solo"), artDir: art, experimentsJsonlPath: path.join(ws, "exp.jsonl"), confirmQueuePath: confirm, lanes: cfg.devlab.lanes });
  assert.equal(ing.ok, true);
  assert.equal(ing.reason, "ingested 1 kbench result(s) (1 ladder-pass)");
  assert.equal(fs.existsSync(confirm), false, "no lane names which passers to confirm");

  // No gpuLocks.refuse: the local GPU takes any work.
  const g = tryAcquire(cfg.stateDir, "local", { who: "w", purpose: "big-model loom-serve gates full", priority: "trial", timing: true, pid: process.pid });
  assert.equal(g.ok, true);
});

test("today's fleet as config: kbench passers go to the lane's kbench directory and the named ones to the confirm queue", () => {
  const ws = tmp("fleet-kb-");
  writeFleetConfig(ws);
  const { lanes, devices } = loadConfig(ws).devlab;
  const art = path.join(ws, "art");
  fs.mkdirSync(art, { recursive: true });
  const r = (label: string) => ({ label, card: `o/r@${SHA}`, kernelName: "k", scenario: "dec", ladderPass: true, loads: { pass: true }, pathTaken: {}, kbench: { measuredSpeedup: 1.3 }, amdahl: { amdahlGainPct: 2, kernelTimeSharePct: 20 } });
  fs.writeFileSync(path.join(art, "kbench_results.json"), JSON.stringify({ results: [r("wrapup-k1"), r("other-k2")] }));
  const confirm = path.join(ws, "confirm.jsonl");
  const ing = ingestBatchArtifacts({ runRec: runRec("alpha"), artDir: art, experimentsJsonlPath: path.join(ws, "exp.jsonl"), confirmQueuePath: confirm, lanes, devices });
  assert.equal(ing.passers.length, 2);
  assert.equal(ing.passers[0].runner, "igpu", "a kbench passer runs on the default device");
  assert.deepEqual(fs.readdirSync(path.join(ws, "kbench_results")).sort(), ["other-k2.json", "wrapup-k1.json"]);
  const queued = fs.readFileSync(confirm, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(queued.map((q) => [q.name, q.priority]), [["wrapup-k1", "release"]]);
});

test("today's fleet as config: a lane's own decode floors judge its sessions; a lane without floors uses the defaults", () => {
  const ws = tmp("fleet-floor-");
  writeFleetConfig(ws);
  const { lanes, devices } = loadConfig(ws).devlab;
  const job = (dir: string, name: string) => {
    const j = path.join(dir, `devlab-${name}`);
    fs.mkdirSync(j, { recursive: true });
    fs.writeFileSync(path.join(j, "summary.json"), JSON.stringify({ job: name, results: { "perf:fun:1": "ok", "perf:staging:1": "ok" } }));
    for (const side of ["fun", "staging"]) fs.writeFileSync(path.join(j, `perf_${side}.jsonl`), [30.1, 30.3, 30.2].map((d) => JSON.stringify({ decode_tps: d })).join("\n"));
  };
  const art = path.join(ws, "art");
  job(art, "sab-alpha-t1");
  job(art, "sab-beta-t2");
  const v = parseDevlabArtifactsDir(art, { lanes, devices });
  const byTrial = Object.fromEntries(v.map((x) => [x.trialHint, x]));
  assert.match(String(byTrial.t1.telemetryReasons), /decode session 30\.\d tok\/s < absolute floor 40\.0 tok\/s \(alpha\)/);
  assert.equal(byTrial.t2.telemetryDegraded, undefined, "beta has no floors of its own: 30 tok/s is above the default 25");
  // A screen job naming no lane is judged as its run's lane (laneHint), else the first primary lane.
  const art2 = path.join(ws, "art2");
  job(art2, "sab-screen-t3");
  assert.equal(parseDevlabArtifactsDir(art2, { lanes, devices, laneHint: "beta" })[0].telemetryDegraded, undefined);
  assert.equal(parseDevlabArtifactsDir(art2, { lanes, devices })[0].telemetryDegraded, true);
});

test("today's fleet as config: the planner's role order, the device batches and the CLI's runner labels are as before", () => {
  const ws = tmp("fleet-plan-");
  writeFleetConfig(ws);
  const cfg = loadConfig(ws).devlab;
  // priority P0 -> primary P0 -> shared P0 is impossible (beta is P1/P2 only) -> priority rest -> shared floor -> round-robin.
  const plan = planRefillBatches(cfg, [], [
    { id: "a-p1", jobClass: "P1", lane: "alpha" },
    { id: "b-p1", jobClass: "P1", lane: "beta", label: "x" },
    { id: "g-p1", jobClass: "P1", lane: "gamma", label: "default-sampling-gates" },
    { id: "a-p0", jobClass: "P0", lane: "alpha" },
    { id: "g-p0", jobClass: "P0", lane: "gamma" },
  ], OVERNIGHT, 0);
  assert.deepEqual(plan.batches.flatMap((b) => b.items.map((i) => i.id)), ["g-p0", "a-p0", "g-p1", "b-p1", "a-p1"]);
  assert.deepEqual(plan.batches.map((b) => [b.lane, b.device ?? "-"]), [["gamma", "igpu"], ["alpha", "-"], ["gamma", "igpu"], ["beta", "-"], ["alpha", "-"]]);

  const q = path.join(ws, "q.jsonl");
  const dry = (dev?: string) => JSON.parse(execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "scripts", "devlab-submit.mjs"),
    "--lane", "gamma", ...(dev ? ["--device", dev] : []), "--class", "P1", "--kind", "gates", "--card", `o/r@${SHA}`, "--label", "g", "--queue", q, "--dry-run", "--ws", ws], { encoding: "utf-8" }));
  assert.deepEqual(dry().runnerLabels, ["igpu-runner", "devlab-dispatch", "Linux", "self-hosted"]);
  const d = dry("radeon-dgpu");
  assert.deepEqual(d.runnerLabels, ["self-hosted", "devlab-dispatch", "radeon-dgpu"]);
  assert.equal(d.entry.device, "dgpu");

  // Sorting: a primary lane ahead of the others within a class, then first come.
  const e = (lane: string, label: string) => enqueueDevlabItem(validateQueueSubmission({ lane, jobClass: "P1", kind: "gates", card: `o/r@${SHA}`, label }, cfg), q, cfg.lanes[lane]);
  e("gamma", "g1");
  e("beta", "b1");
  e("alpha", "a1");
  assert.deepEqual(sortPendingQueue(JSON.parse(`[${fs.readFileSync(q, "utf-8").trim().split("\n").join(",")}]`), cfg.lanes).map((x) => x.label), ["a1", "g1", "b1"]);
});

test("today's fleet as config: release lanes route alerts to the configured file or the pane and show in the status table", () => {
  const ws = tmp("fleet-rel-");
  writeFleetConfig(ws);
  const lanes = loadConfig(ws).releaseLanes;
  const store = createEmptyLaneStore();
  const c = enqueueLaneCandidate(store, lanes, { name: "c1", pkgDir: "/p", source: "own", headlineDeltasPct: {} });
  assert.equal(c.lane, "alpha");
  assert.match(c.history[0].note ?? "", /enqueued \(alpha, llama=b1394\)/);
  assert.equal(routeLaneAlert(lanes, "beta", "gates FAILED").writtenPath, fleetConfigRaw(ws).releaseLanes.beta.alert.file);
  assert.match(fs.readFileSync(path.join(ws, "devlab-to-beta.md"), "utf-8"), /\[release-lane beta\] gates FAILED/);
  assert.equal(routeLaneAlert(lanes, "alpha", "x").target, "supervisor_pane");
  assert.match(renderLaneStatusTable(store, Date.now(), lanes), /lanes: alpha\(b1394,<=90m\) beta\(b1371,<=45m\)/);
});

function runRec(workspace: string): DevlabRunRecord {
  return {
    batchId: "b1", workspace, prNumber: 1, prBranch: "exp/loom-distro-b1", runId: 1, author: "u", priority: "perf",
    jobKind: "timing-free", status: "completed", jobCount: 1, createdAt: "2026-12-03T00:00:00Z", trials: [],
  } as DevlabRunRecord;
}
