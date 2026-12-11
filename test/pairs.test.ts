// The recipe output contracts (lib/pairs.ts): LOOM_PAIR lines become decide()'s rounds, LOOM_GATE lines gate results,
// and looks continue the ABBA order through {offset}. Pure.
//
//   node --test test/pairs.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { decide } from "../lib/measure.ts";
import { nextLook, parseGates, parsePairs } from "../lib/pairs.ts";

const pair = (order: string, c: number, t: number, extra = "") => `LOOM_PAIR {"order":"${order}","champion":{"m_tps":${c}${extra}},"candidate":{"m_tps":${t}${extra}}}`;

test("LOOM_PAIR lines are rounds decide() can judge; other output, bad lines and non-numeric values are ignored", () => {
  const out = ["server up", pair("AB", 100, 103, ',"note":"x","lat_ms":5'), "LOOM_PAIR not json", pair("BA", 101, 104), 'LOOM_PAIR {"order":"AB","champion":{},"candidate":{"m_tps":1}}', pair("AB", 99, 102)].join("\n");
  const p = parsePairs(out);
  assert.equal(p.rounds.length, 3);
  assert.equal(p.bad, 2);
  assert.equal(p.misordered, 0);
  assert.deepEqual(p.rounds[0], { champ: { m_tps: 100, lat_ms: 5 }, trial: { m_tps: 103, lat_ms: 5 } });
  const cfg = resolveConfig({ workspace: "/w", noiseFloorPct: 0.5 }, { cwd: "/w" });
  const d = decide(p.rounds, { ...cfg, measure: { ...cfg.measure, primary: ["m_tps"] } });
  assert.equal(d.verdict, "better");
  assert.deepEqual(parsePairs(out, { metrics: ["lat_ms"] }).rounds[0], { champ: { lat_ms: 5 }, trial: { lat_ms: 5 } }, "only the recipe's metrics");
});

test("ABBA across looks: the offset says which order each pair should have; a script that ignores it is counted", () => {
  assert.equal(parsePairs([pair("BA", 1, 1), pair("AB", 1, 1)].join("\n"), { offset: 3 }).misordered, 0);
  assert.equal(parsePairs([pair("AB", 1, 1), pair("BA", 1, 1)].join("\n"), { offset: 3 }).misordered, 2);
  assert.deepEqual(nextLook([2, 4, 6], 0), { pairs: 2, offset: 0, look: 1, last: false });
  assert.deepEqual(nextLook([2, 4, 6], 3), { pairs: 1, offset: 3, look: 2, last: false });
  assert.deepEqual(nextLook([2, 4, 6], 4), { pairs: 2, offset: 4, look: 3, last: true });
  assert.equal(nextLook([2, 4, 6], 6), undefined);
});

test("LOOM_GATE lines: name, pass and detail; malformed lines are not gates; the last line per name wins", () => {
  const out = ['LOOM_GATE {"name":"exact","pass":false,"detail":"47/48"}', "LOOM_GATE {broken", 'LOOM_GATE {"name":"x"}', 'LOOM_GATE {"name":"exact","pass":true,"detail":"48/48"}', 'LOOM_GATE {"name":"smoke","pass":true}'].join("\n");
  assert.deepEqual(parseGates(out), [{ name: "exact", pass: true, detail: "48/48" }, { name: "smoke", pass: true }]);
  assert.deepEqual(parseGates("no gate here"), []);
});
