// Two workspaces on one machine (lib/lockroot.ts): locks.root makes them share GPU locks, box holds, the CPU lock and
// the measuring markers; run markers carry the workspace, so the other workspace's servers are never ours.
//
//   node --test test/lockroot.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { cpuLockHolder, holdBox, boxHeld } from "../lib/box.ts";
import { resolveConfig } from "../lib/config.ts";
import { gpuStatus, tryAcquire } from "../lib/gpulock.ts";
import { lockRootFor, markerIsOurs, markerOwner, othersMeasuring, writeMeasuringMarker } from "../lib/lockroot.ts";
import { tmp } from "./helpers.ts";

const two = () => {
  const base = tmp("ws2-");
  const a = path.join(base, "inkling2");
  const b = path.join(base, "qwen35");
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  const ca = resolveConfig({}, { cwd: a });
  const cb = resolveConfig({ locks: { root: path.join(a, ".loom-distro") } }, { cwd: b });
  return { ca, cb };
};

test("locks.root: qwen35 shares inkling2's GPU locks, box holds and CPU lock; inkling2 keeps its own state dir as root", () => {
  const { ca, cb } = two();
  assert.equal(lockRootFor(ca.stateDir), ca.stateDir, "default: unchanged");
  assert.equal(lockRootFor(cb.stateDir), ca.stateDir);
  assert.ok(tryAcquire(ca.stateDir, "local", { who: "runner", purpose: "t103", priority: "trial", timing: true, pid: process.pid }).ok);
  const r = tryAcquire(cb.stateDir, "local", { who: "runner", purpose: "t1", priority: "trial", timing: true, pid: process.pid });
  assert.equal(r.ok, false, "the other workspace's holder blocks");
  assert.equal(gpuStatus(cb.stateDir, "local").holders[0].purpose, "t103");
  holdBox(ca.stateDir, "rig3", "A/A");
  assert.equal(boxHeld(cb.stateDir, "rig3")?.reason, "A/A");
  fs.writeFileSync(path.join(ca.stateDir, "cpu.lock"), JSON.stringify({ pid: process.pid, who: "build t104", since: new Date().toISOString() }));
  assert.equal(cpuLockHolder(cb.stateDir)?.who, "build t104");
});

test("run markers: a workspace's own prefix is ours; the lock root's owner also owns older unprefixed markers", () => {
  const { ca, cb } = two();
  const oa = markerOwner(ca);
  const ob = markerOwner(cb);
  assert.deepEqual(oa, { tag: "inkling2", legacy: true });
  assert.deepEqual(ob, { tag: "qwen35", legacy: false });
  assert.equal(markerIsOurs("inkling2:t103-42", oa), true);
  assert.equal(markerIsOurs("t99-42", oa), true, "older Inkling runners");
  assert.equal(markerIsOurs("qwen35:t5-7", oa), false);
  assert.equal(markerIsOurs("t99-42", ob), false);
  assert.equal(markerIsOurs("qwen35:t5-7", ob), true);
});

test("measuring markers: another workspace measuring on this machine is seen; its own is not; the root owner's older state too", () => {
  const { ca, cb } = two();
  writeMeasuringMarker(cb.stateDir, "qwen35", { trial: "t5", stage: "perf", since: new Date().toISOString() });
  assert.equal(othersMeasuring(ca.stateDir, "inkling2")?.ws, "qwen35");
  assert.equal(othersMeasuring(cb.stateDir, "qwen35"), undefined);
  writeMeasuringMarker(cb.stateDir, "qwen35", undefined);
  // inkling2 on older code: only its state.json says it measures.
  fs.mkdirSync(ca.stateDir, { recursive: true });
  fs.writeFileSync(path.join(ca.stateDir, "state.json"), JSON.stringify({ measuring: { trial: "t103", stage: "guards", since: new Date().toISOString() } }));
  assert.equal(othersMeasuring(cb.stateDir, "qwen35")?.trial, "t103");
});
