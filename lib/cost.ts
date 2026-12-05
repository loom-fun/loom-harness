/**
 * Cost telemetry for loom-pi status (docs/redesign-2026-11-25.md F4.3): today's spend per model from the trace's turn
 * events, priced from the token counts (the cost pi recorded used a cache-read price of 0 on the gateway), the cache
 * misses and what they cost, and how many turns produced almost nothing.
 *
 * Prices are $ per million tokens: pi's models.json for each provider/model, overridden by cost.prices in
 * loom-distro.json. A miss is a turn whose uncached input is at least MISS_TOKENS and larger than what it read from the
 * cache: the context was re-sent at the full input price.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export const MISS_TOKENS = 20_000;
export const TINY_OUTPUT = 150;
export const MISS_WARN_SHARE = 0.25;

/** Prices per "provider/model" from pi's models.json, then the overrides. */
export function priceTable(overrides: Record<string, Partial<Price>> = {}, agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent")): Record<string, Price> {
  const out: Record<string, Price> = {};
  try {
    const j = JSON.parse(fs.readFileSync(path.join(agentDir, "models.json"), "utf-8"));
    for (const [provider, p] of Object.entries<any>(j.providers ?? {})) {
      for (const m of p.models ?? []) {
        if (m?.id && m.cost) out[`${provider}/${m.id}`] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...m.cost };
      }
    }
  } catch {
    // no models.json: overrides only
  }
  for (const [k, v] of Object.entries(overrides)) out[k] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...(out[k] ?? {}), ...v };
  return out;
}

export interface CostReport {
  day: string;
  byModel: Array<{ model: string; turns: number; cost: number; priced: boolean }>;
  total: number;
  turns: number;
  misses: number;
  missCost: number;
  tiny: number;
}

const memo = new Map<string, { size: number; report: CostReport }>();

/** Today's (UTC) cost from the trace's turn events. */
export function costToday(traceDir: string, prices: Record<string, Price>, now = new Date()): CostReport | undefined {
  const day = now.toISOString().slice(0, 10);
  const file = path.join(traceDir, `events-${day}.jsonl`);
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return undefined;
  }
  const key = `${file}|${JSON.stringify(prices)}`;
  const hit = memo.get(key);
  if (hit && hit.size === size) return hit.report;
  const by = new Map<string, { turns: number; cost: number; priced: boolean }>();
  const r: CostReport = { day, byModel: [], total: 0, turns: 0, misses: 0, missCost: 0, tiny: 0 };
  for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
    if (!line.includes('"type":"turn"')) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type !== "turn" || e.imported) continue;
    const u = e.usage ?? {};
    const [input, output, read, write] = [u.input, u.output, u.cacheRead, u.cacheWrite].map((x) => Number(x) || 0);
    const model = String(e.model ?? "unknown");
    const p = prices[model];
    const cost = p ? (input * p.input + output * p.output + read * p.cacheRead + write * p.cacheWrite) / 1e6 : Number(u.cost) || 0;
    const m = by.get(model) ?? { turns: 0, cost: 0, priced: !!p };
    m.turns++;
    m.cost += cost;
    by.set(model, m);
    r.turns++;
    r.total += cost;
    if (input >= MISS_TOKENS && input > read) {
      r.misses++;
      r.missCost += cost;
    }
    if (output < TINY_OUTPUT) r.tiny++;
  }
  r.byModel = [...by].map(([model, m]) => ({ model, ...m })).sort((a, b) => b.cost - a.cost);
  memo.set(key, { size, report: r });
  return r;
}

export function formatCost(r: CostReport | undefined): string[] {
  if (!r || !r.turns) return ["  no turns in today's trace"];
  const $ = (x: number) => `$${x.toFixed(2)}`;
  const lines = [`  today (UTC ${r.day}): ${$(r.total)} over ${r.turns} turns: ${r.byModel.map((m) => `${m.model} ${$(m.cost)} (${m.turns} turns${m.priced ? "" : ", pi's recorded cost: no price"})`).join("; ")}`];
  lines.push(`  cache misses: ${r.misses} (${$(r.missCost)}, ${r.total > 0 ? Math.round((100 * r.missCost) / r.total) : 0}% of spend); turns under ${TINY_OUTPUT} output tokens: ${r.tiny} of ${r.turns}`);
  if (r.total > 0 && r.missCost / r.total > MISS_WARN_SHARE) lines.push(`  WARNING: cache misses are over ${Math.round(MISS_WARN_SHARE * 100)}% of today's spend: long waits, wake-ups or messages after idle re-send the whole context`);
  return lines;
}
