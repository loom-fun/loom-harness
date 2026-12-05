// Regression test for the box-job.mjs <-> box trial runner AB-BA deadlock (2026-12-02 03:53 UTC).
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/boxjob-deadlock.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { acquireBoxJobLocks, boxHeld } from "../lib/box.ts";
import { acquire as acquireGpu } from "../lib/gpulock.ts";

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test("acquireBoxJobLocks waits for active box trial BEFORE acquiring GPU lock (zero AB-BA deadlock)", async () => {
  const sd = tmp("boxdeadlock-");
  let activeTrial: string | undefined = "t230";
  const events: string[] = [];

  // Start box-job lock acquisition while t230 is already marked active on rig3 (before t230 acquires GPU lock).
  const jobPromise = acquireBoxJobLocks({
    stateDir: sd,
    box: "rig3",
    pid: process.pid,
    reason: "box job test",
    gpuLocksEnabled: true,
    readTrial: () => activeTrial,
    pollMs: 15,
    log: (m) => events.push(m),
    acquireGpu: async () => {
      events.push("job:acquireGpu");
      return acquireGpu(sd, "rig3", { who: "box job", purpose: "test", priority: "other", timing: true }, { pollMs: 10 });
    },
  });

  // Wait 40ms: box-job MUST NOT hold GPU lock while t230 is active, so t230 acquires GPU lock immediately!
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(events.includes("job:acquireGpu"), false, "box-job must not take GPU lock while a trial is active");
  const trialGpu = await acquireGpu(sd, "rig3", { who: "runner-rig3", purpose: "t230", priority: "trial", timing: true }, { pollMs: 10, maxWaitMin: 0.05 });
  events.push("t230:gotGpu");

  // t230 finishes: releases GPU lock and clears activeTrial -> box-job now proceeds cleanly!
  trialGpu.release();
  activeTrial = undefined;
  const jobLocks = await jobPromise;
  assert.equal(boxHeld(sd, "rig3")?.pid, process.pid);
  jobLocks.release();
  assert.equal(boxHeld(sd, "rig3"), undefined);
});

test("acquireBoxJobLocks immediately releases GPU lock if a trial races onto the box (deadlock avoidance)", async () => {
  const sd = tmp("boxrace-");
  let activeTrial: string | undefined = undefined;
  let gpuAcquireCount = 0;
  let gpuReleaseCount = 0;
  const logs: string[] = [];

  const locks = await acquireBoxJobLocks({
    stateDir: sd,
    box: "rig3",
    pid: process.pid,
    reason: "race test",
    gpuLocksEnabled: true,
    readTrial: () => activeTrial,
    pollMs: 10,
    log: (m) => logs.push(m),
    acquireGpu: async () => {
      gpuAcquireCount++;
      // On the first attempt, simulate a trial racing onto rig3 right as we acquire the GPU lock.
      if (gpuAcquireCount === 1) activeTrial = "t231";
      return {
        release: () => {
          gpuReleaseCount++;
          // Once we release the GPU lock, the trial finishes cleanly!
          activeTrial = undefined;
        },
      };
    },
  });

  assert.equal(gpuAcquireCount, 2, "must release and retry after racing trial finishes");
  assert.equal(gpuReleaseCount, 1, "must have released GPU lock on deadlock-avoidance retry");
  assert.ok(logs.some((l) => /deadlock-avoidance/.test(l)));
  locks.release();
  assert.equal(gpuReleaseCount, 2);
});
