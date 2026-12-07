// tools/cost-week.py on a synthetic session: repricing from models.json, the causes of uncached input, what an idle
// gap waited on, and the implementer's spend beside the main agent's. No network.
//
//   node --test test/cost-week.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { tmp } from "./helpers.ts";

const SCRIPT = new URL("../tools/cost-week.py", import.meta.url).pathname;

function session(file: string, cwd: string, turns: Array<{ at: number; input: number; cacheRead: number; output: number; before?: any[]; calls?: string[] }>) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const t0 = Date.parse("2026-12-03T00:00:00Z");
  const iso = (s: number) => new Date(t0 + s * 1000).toISOString();
  const lines = [{ type: "session", id: "s", timestamp: iso(0), cwd }, { type: "model_change", timestamp: iso(0) }];
  turns.forEach((t, i) => {
    lines.push(...(t.before ?? []));
    lines.push({ type: "message", timestamp: iso(t.at), message: { role: "assistant", provider: "gw", model: "neon", responseId: `${file}-${i}`, durationMs: 10_000, content: (t.calls ?? []).map((n, k) => ({ type: "toolCall", id: `c${i}-${k}`, name: n, arguments: {} })), usage: { input: t.input, cacheRead: t.cacheRead, cacheWrite: 0, output: t.output, cost: { total: 0 } } } } as any);
  });
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n" + " ".repeat(2000));
}

test("cost-week reprices requests and says why input was uncached and what an idle gap waited on", () => {
  const root = tmp("cw-");
  const ws = path.join(root, "ws");
  fs.mkdirSync(path.join(ws, ".loom-distro"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".loom-distro", "experiments.jsonl"), JSON.stringify({ kind: "lever", outcome: "kept", ts: "2026-12-03T01:00:00Z" }) + "\n");
  const models = path.join(root, "models.json");
  fs.writeFileSync(models, JSON.stringify({ providers: { gw: { models: [{ id: "neon", cost: { input: 3, cacheRead: 0.15, cacheWrite: 0, output: 15 } }] } } }));
  const bashResult = (id: string) => ({ type: "message", timestamp: "2026-12-03T00:00:00Z", message: { role: "toolResult", toolCallId: id } });
  session(path.join(root, "sessions", "main.jsonl"), ws, [
    { at: 20, input: 100_000, cacheRead: 0, output: 1000, calls: ["bash"] },
    { at: 40, input: 2000, cacheRead: 100_000, output: 1000, before: [bashResult("c0-0")], calls: ["bash"] },
    // a 10-minute sleep in bash: the next request re-sends everything
    { at: 650, input: 104_000, cacheRead: 0, output: 1000, before: [bashResult("c1-0")], calls: ["loom_implement"] },
    // no idle gap, yet a full miss: the provider's
    { at: 670, input: 106_000, cacheRead: 0, output: 1000 },
  ]);
  session(path.join(ws, ".loom-distro", "companion", "sessions", "abc", "impl.jsonl"), ws, [{ at: 700, input: 20_000, cacheRead: 0, output: 2000 }]);
  const r = spawnSync("python3", ["-I", SCRIPT, "--since", "2026-12-02", "--until", "2026-12-04", "--root", root, "--models", models], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout;
  assert.match(out, /5 requests in 2 session files/);
  assert.match(out, /Re-sends after an idle gap[^\n]*\n +a blocking bash call +1 req/);
  assert.match(out, /Implementer \(loom_implement\) by workspace[^\n]*\n +\S*ws +main \$ +1 +implementer \$ +0 +calls +1 +kept 1/);
  const j = JSON.parse(spawnSync("python3", ["-I", SCRIPT, "--since", "2026-12-02", "--until", "2026-12-04", "--root", root, "--models", models, "--json"], { encoding: "utf-8" }).stdout);
  assert.deepEqual(Object.fromEntries(Object.entries(j.cause).map(([k, v]: any) => [k, v.requests])), { "first request": 2, "new content": 1, "re-send after idle > 2 min": 1, "provider-side miss, hot cache": 1 });
  const main = (100_000 + 2000 + 104_000 + 106_000) * 3e-6 + 100_000 * 0.15e-6 + 4000 * 15e-6;
  assert.ok(Math.abs(j.population["plain pi"].c - main) < 1e-9, "repriced from models.json");
  assert.ok(Math.abs(j.population.implementer.c - (20_000 * 3e-6 + 2000 * 15e-6)) < 1e-9);
  assert.equal(j.implementer[Object.keys(j.implementer)[0]]["kept trials"], 1);
});
