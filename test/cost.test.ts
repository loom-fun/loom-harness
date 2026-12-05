// Cost telemetry (lib/cost.ts, redesign F4.3): today's spend per model priced from token counts, cache misses, tiny
// turns, the misses warning, and the COST TODAY section of loom-pi status behind cost.status. Synthetic trace.
//
//   node --test test/cost.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { costToday, formatCost, priceTable } from "../lib/cost.ts";
import { dashboard } from "../lib/dashboard.ts";
import { tmp } from "./helpers.ts";

const NOW = new Date("2026-11-25T12:00:00Z");
const turn = (model: string, input: number, cacheRead: number, output: number, cost = 0.01) =>
  JSON.stringify({ v: 1, ts: "2026-11-25T11:00:00Z", seq: 0, session: "s", type: "turn", model, usage: { input, output, cacheRead, cacheWrite: 0, cost } });

function trace(lines: string[]) {
  const dir = tmp("trace-");
  fs.writeFileSync(path.join(dir, "events-2026-11-25.jsonl"), [...lines, JSON.stringify({ type: "tool_call", name: "bash" }), "{torn"].join("\n") + "\n");
  fs.writeFileSync(path.join(dir, "events-2026-11-24.jsonl"), turn("gw/neon", 999_999, 0, 9) + "\n");
  return dir;
}

test("prices come from pi's models.json per provider/model, with config overrides", () => {
  const agent = tmp("agent-");
  fs.writeFileSync(path.join(agent, "models.json"), JSON.stringify({ providers: { gw: { models: [{ id: "neon", cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 } }] } } }));
  const p = priceTable({ "gw/neon": { cacheRead: 0.15 }, "gw/opus": { input: 15, output: 75 } }, agent);
  assert.deepEqual(p["gw/neon"], { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 }, "the gateway's real cache-read price overrides the 0");
  assert.deepEqual(p["gw/opus"], { input: 15, output: 75, cacheRead: 0, cacheWrite: 0 });
});

test("today's spend per model from token counts; a miss re-sends the context uncached; tiny turns; the warning", () => {
  const prices = { "gw/neon": { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 } };
  const dir = trace([
    turn("gw/neon", 2_000, 300_000, 100), // cached: 0.006 + 0.045 + 0.0015 = 0.0525
    turn("gw/neon", 300_000, 0, 400), // a miss: 0.9 + 0.006 = 0.906
    turn("gw/other", 1_000, 0, 50, 0.02), // no price: pi's recorded cost
  ]);
  const r = costToday(dir, prices, NOW)!;
  assert.equal(r.turns, 3, "yesterday's file and non-turn lines are not counted");
  assert.equal(r.misses, 1);
  assert.ok(Math.abs(r.missCost - 0.906) < 1e-9);
  assert.ok(Math.abs(r.total - (0.0525 + 0.906 + 0.02)) < 1e-9);
  assert.equal(r.tiny, 2);
  assert.deepEqual(r.byModel.map((m) => [m.model, m.turns, m.priced]), [["gw/neon", 2, true], ["gw/other", 1, false]]);
  const text = formatCost(r).join("\n");
  assert.match(text, /today \(UTC 2026-11-25\): \$0\.98 over 3 turns: gw\/neon \$0\.96 \(2 turns\); gw\/other \$0\.02 \(1 turns, pi's recorded cost: no price\)/);
  assert.match(text, /cache misses: 1 \(\$0\.91, 93% of spend\); turns under 150 output tokens: 2 of 3/);
  assert.match(text, /WARNING: cache misses are over 25% of today's spend/);
  assert.doesNotMatch(formatCost(costToday(trace([turn("gw/neon", 2_000, 300_000, 100)]), prices, NOW)).join("\n"), /WARNING/);
  assert.equal(costToday(tmp("empty-"), prices, NOW), undefined);
});

test("loom-pi status shows COST TODAY only with cost.status on", () => {
  for (const on of [false, true]) {
    const ws = tmp("ws-");
    const cfg = resolveConfig({ workspace: ws, cost: { status: on, prices: { "gw/neon": { input: 3, output: 15, cacheRead: 0.15 } } } }, { cwd: ws });
    fs.mkdirSync(cfg.traceDir, { recursive: true });
    fs.writeFileSync(path.join(cfg.traceDir, `events-${new Date().toISOString().slice(0, 10)}.jsonl`), turn("gw/neon", 300_000, 0, 400) + "\n");
    const text = dashboard(cfg);
    if (on) assert.match(text, /COST TODAY\n {2}today \(UTC [\d-]+\): \$0\.91 over 1 turns/);
    else assert.doesNotMatch(text, /COST TODAY/);
  }
});
