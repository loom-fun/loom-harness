import test from "node:test";
import assert from "node:assert/strict";
import {
  buildQwen38FullDiversionPolicy,
  buildQwen4FullPriorityPolicy,
  buildWrapupPolicy,
  isInklingDevlabJobAllowed,
  isLaneDevlabAllowed,
} from "../lib/lanediversion.ts";
import { planRefillBatches } from "../lib/devlabcampaign.ts";
import { loadConfig } from "../lib/config.ts";

test("lanediversion: wrapup allows only A5-A7 + P0; qwen38_full_diversion sets inkling2 to P0-only, turns off rig3-direct, and gives qwen38 full DevLab share", () => {
  const wrap = buildWrapupPolicy();
  assert.equal(wrap.mode, "inkling_a567_wrapup");
  assert.equal(wrap.inklingRig3DirectEnabled, false);
  assert.equal(wrap.inklingDevlabP0Only, true);
  assert.equal(wrap.qwen38FullDevlabShare, true);
  assert.equal(isInklingDevlabJobAllowed({ jobClass: "P0", label: "main-gates" }, wrap), true);
  assert.equal(isInklingDevlabJobAllowed({ jobClass: "P1", label: "a1r16-new-gemm-round" }, wrap), false);

  const div = buildQwen38FullDiversionPolicy();
  assert.equal(div.mode, "qwen38_full_diversion");
  assert.equal(div.inklingDevlabP0Only, true);
  assert.equal(div.inklingRig3DirectEnabled, false);
  assert.equal(div.qwen38FullDevlabShare, true);
  assert.equal(div.allowInklingCpuRefPostCheck, true);
  assert.equal(isInklingDevlabJobAllowed({ jobClass: "P0", label: "main-correctness" }, div), true);
  assert.equal(isInklingDevlabJobAllowed({ jobClass: "P1", label: "kb-a7r8-pair8-nolds" }, div), false);

  // qwen4_full_priority: holds ALL inkling2 (even P0!) AND ALL qwen38; dispatches ONLY qwen4 separated by device (strix vs r9700)!
  const q4p = buildQwen4FullPriorityPolicy();
  assert.equal(isLaneDevlabAllowed("inkling2", { jobClass: "P0", label: "ink-p0" }, q4p), false);
  assert.equal(isLaneDevlabAllowed("qwen38", { jobClass: "P0", label: "q38-p0" }, q4p), false);
  assert.equal(isLaneDevlabAllowed("qwen4", { jobClass: "P1", label: "q4-gates" }, q4p), true);

  const cfg = loadConfig("/tmp").devlab;
  const plan = planRefillBatches(
    cfg,
    [],
    [
      { id: "ink-p0", jobClass: "P0", lane: "inkling2", kind: "gates", label: "ink-p0" },
      { id: "q38-p1", jobClass: "P1", lane: "qwen38", kind: "abba", label: "q38-p1" },
      { id: "q4-strix", jobClass: "P1", lane: "qwen4", device: "strix", kind: "gates", label: "q4-strix-gates" },
      { id: "q4-r9700", jobClass: "P1", lane: "qwen4", device: "r9700", kind: "gates", label: "q4-r9700-gates" },
    ],
    Date.parse("2026-12-04T03:30:00Z"), // 19:30 PT overnight
    0,
    q4p,
  );
  assert.deepEqual(plan.deferredIds, ["ink-p0", "q38-p1"]);
  assert.equal(plan.batches.length, 2, "strix and r9700 qwen4 jobs must stay in separate batches");
  assert.deepEqual(plan.batches.map((b) => `${b.lane}:${b.device}:${b.items[0].id}`), [
    "qwen4:strix:q4-strix",
    "qwen4:r9700:q4-r9700",
  ]);
});
