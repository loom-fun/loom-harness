// Research feedback (lib/techniques.ts, redesign F3 closed loop): a trial that cites a technique (loom_try idea: T1)
// updates it, kept with the gain or closed with the measured cause, and the library's ranking is rewritten.
//
//   node --test test/techniques.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { applyOutcome, readTechniques, writeTechniques, type Technique } from "../lib/techniques.ts";

const t = (id: string, o: Partial<Technique> = {}): Technique => ({ id, kind: "mechanism", title: `technique ${id}`, mechanism: "m", source: "s", applies: "a", bound: "b", test: "t", rung: 1, gainPct: 5, p: 0.3, status: "open", trials: [], added: "x", updated: "x", ...o });

test("applyOutcome: kept with the gain; rejected closes with the cause; failed or unmeasured is only tried; facts untouched", () => {
  const list = [t("T1"), t("T2"), t("T3"), t("T4", { kind: "fact", status: "fact" })];
  const now = new Date("2026-11-25T07:00:00Z");
  assert.deepEqual(applyOutcome(list, ["T1"], { trial: "t50", status: "kept", gainPct: 3.21 }, now), ["T1 kept in t50 (+3.21%)"]);
  assert.deepEqual(applyOutcome(list, ["T2"], { trial: "t51", status: "rejected", cause: "perf: dec_tps -1.20% [-2.0%, -0.4%]" }, now), ["T2 closed by t51"]);
  assert.equal(list[1].closedReason, "closed by t51: perf: dec_tps -1.20% [-2.0%, -0.4%]");
  assert.deepEqual(applyOutcome(list, ["T3"], { trial: "t52", status: "failed", cause: "build: syntax error" }, now), ["T3 tried in t52 (failed)"]);
  assert.equal(list[2].status, "open", "a build failure says nothing about the technique");
  assert.deepEqual(applyOutcome(list, ["T3"], { trial: "t53", status: "rejected", cause: "no-op: the built package is byte-identical" }, now), ["T3 tried in t53 (rejected)"]);
  assert.deepEqual(applyOutcome(list, ["T4"], { trial: "t54", status: "kept" }, now), []);
});
