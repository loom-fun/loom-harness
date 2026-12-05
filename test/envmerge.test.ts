import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { applyEnvDiff, championEnv, formatEnvDiff, mergeEnv } from "../lib/envmerge.ts";
import { Ledger } from "../lib/ledger.ts";

test("mergeEnv: values set or override the champion's knobs, null removes one, the diff names only what differs", () => {
  const champ = { A: "1", B: "2", C: "3" };
  const { env, diff } = mergeEnv(champ, { B: "2", C: "9", D: "4", A: null, Z: null }, "t68");
  assert.deepEqual(env, { B: "2", C: "9", D: "4" });
  assert.deepEqual(diff, { vs: "t68", set: { C: "9", D: "4" }, removed: ["A"] });
  assert.equal(formatEnvDiff(diff, champ), "env vs t68: C=9 (was 3), +D=4, -A");
  assert.equal(formatEnvDiff(mergeEnv(champ, undefined, "t68").diff), "env = t68's");
});

test("applyEnvDiff: a trial rebased onto a newer champion keeps that champion's knobs plus only its own change", () => {
  const { diff } = mergeEnv({ A: "1" }, { B: "5", A: null }, "t1");
  const { env, diff: d2 } = applyEnvDiff({ A: "1", N: "7" }, diff, "t2");
  assert.deepEqual(env, { N: "7", B: "5" });
  assert.deepEqual(d2, { vs: "t2", set: { B: "5" }, removed: ["A"] });
});

test("championEnv: the champion record's env, else the env on its latest ledger row", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "envmerge-"));
  const ledger = new Ledger(path.join(dir, "experiments.jsonl"));
  ledger.append({ kind: "variant", label: "t68", env: { X: "1" } } as any);
  assert.deepEqual(championEnv(ledger, { label: "t68" }), { X: "1" });
  assert.deepEqual(championEnv(ledger, { label: "t68", env: { Y: "2" } }), { Y: "2" });
  assert.deepEqual(championEnv(ledger, undefined), {});
});
