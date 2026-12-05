// Ownership of GPU processes: ours (recorded or descended from a job) vs someone else's.
//
//   node --test test/owned.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Proc } from "../lib/gpu.ts";
import { addOwned, foreignGpu, pruneOwned, readOwned } from "../lib/owned.ts";
import { tmp } from "./helpers.ts";

const p = (pid: number, ppid: number, comm: string): Proc => ({ pid, ppid, etimes: 100, comm, args: comm });

test("a recorded pid is ours; an unrecorded GPU process is foreign", () => {
  const procs = [p(10, 1, "loom-serve"), p(20, 1, "loom-serve")];
  assert.deepEqual(foreignGpu(procs, new Set([10])).map((x) => x.pid), [20]);
});

test("a server started inside one of our jobs (a descendant) is ours", () => {
  const procs = [p(100, 1, "bash"), p(101, 100, "bash"), p(102, 101, "llama-server"), p(300, 1, "loom-serve")];
  assert.deepEqual(foreignGpu(procs, new Set(), new Set([100])).map((x) => x.pid), [300]);
});

test("non-GPU processes are never foreign", () => {
  assert.deepEqual(foreignGpu([p(5, 1, "firefox"), p(6, 1, "python3")], new Set()), []);
});

test("addOwned records once; pruneOwned forgets dead pids and recycled pids", () => {
  const dir = tmp("own-");
  addOwned(dir, [p(10, 1, "loom-serve"), p(11, 1, "llama-server")]);
  addOwned(dir, [p(10, 1, "loom-serve")]);
  assert.equal(readOwned(dir).length, 2);
  pruneOwned(dir, [p(10, 1, "loom-serve"), p(11, 1, "python3")]); // 11 was recycled to another program
  assert.deepEqual(readOwned(dir).map((o) => o.pid), [10]);
});
