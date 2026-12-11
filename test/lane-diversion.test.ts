import test from "node:test";
import assert from "node:assert/strict";
import { defaultDiversionPolicy, isLaneDevlabAllowed, isPrimaryDevlabJobAllowed, type DiversionPolicy } from "../lib/lanediversion.ts";
import { planRefillBatches } from "../lib/devlabcampaign.ts";
import { loadConfig } from "../lib/config.ts";
import { tmp, writeFleetConfig } from "./helpers.ts";

const policy = (p: Partial<DiversionPolicy>): DiversionPolicy => ({ ...defaultDiversionPolicy(), ...p });

test("lanediversion: a wrap-up lets primary lanes run P0 and the named work only; primaryP0Only holds every non-P0; shared lanes run unless paused", () => {
  const wrap = policy({ mode: "wrapup", primaryOnlyLabels: "a5|a6|a7|pair4spec" });
  assert.equal(isPrimaryDevlabJobAllowed({ jobClass: "P0", label: "main-gates" }, wrap), true);
  assert.equal(isPrimaryDevlabJobAllowed({ jobClass: "P1", label: "a1r16-new-gemm-round" }, wrap), false);
  assert.equal(isPrimaryDevlabJobAllowed({ jobClass: "P1", label: "kb-a7r8-pair8" }, wrap), true);

  const div = policy({ mode: "shared-full", primaryP0Only: true, sharedFullShare: true });
  assert.equal(isPrimaryDevlabJobAllowed({ jobClass: "P0", label: "main-correctness" }, div), true);
  assert.equal(isPrimaryDevlabJobAllowed({ jobClass: "P1", label: "kb-a7r8-pair8-nolds" }, div), false);
  assert.equal(isLaneDevlabAllowed("shared", { jobClass: "P1" }, div), true);
  assert.equal(isLaneDevlabAllowed("shared", { jobClass: "P1" }, policy({ sharedPaused: true })), false);
  assert.equal(isLaneDevlabAllowed("primary", { jobClass: "P0" }, policy({ primaryPaused: true })), false);

  // priorityFull: holds ALL primary jobs (even P0!) AND ALL shared ones; dispatches ONLY priority lanes, a batch per device.
  const prio = policy({ mode: "priority-full", primaryP0Only: true, primaryPaused: true, sharedPaused: true, priorityFull: true });
  assert.equal(isLaneDevlabAllowed("primary", { jobClass: "P0", label: "ink-p0" }, prio), false);
  assert.equal(isLaneDevlabAllowed("shared", { jobClass: "P0", label: "q38-p0" }, prio), false);
  assert.equal(isLaneDevlabAllowed("priority", { jobClass: "P1", label: "q4-gates" }, prio), true);

  const ws = tmp("loom-div-");
  writeFleetConfig(ws);
  const cfg = loadConfig(ws).devlab;
  const plan = planRefillBatches(
    cfg,
    [],
    [
      { id: "a-p0", jobClass: "P0", lane: "alpha", kind: "gates", label: "a-p0" },
      { id: "b-p1", jobClass: "P1", lane: "beta", kind: "abba", label: "b-p1" },
      { id: "g-igpu", jobClass: "P1", lane: "gamma", device: "igpu", kind: "gates", label: "g-igpu-gates" },
      { id: "g-dgpu", jobClass: "P1", lane: "gamma", device: "dgpu", kind: "gates", label: "g-dgpu-gates" },
    ],
    Date.parse("2026-12-04T03:30:00Z"), // 19:30 PT overnight
    0,
    prio,
  );
  assert.deepEqual(plan.deferredIds, ["a-p0", "b-p1"]);
  assert.equal(plan.batches.length, 2, "igpu and dgpu jobs must stay in separate batches");
  assert.deepEqual(plan.batches.map((b) => `${b.lane}:${b.device}:${b.items[0].id}`), [
    "gamma:igpu:g-igpu",
    "gamma:dgpu:g-dgpu",
  ]);
});
