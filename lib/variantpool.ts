/**
 * E3: Variant pool archive & parent sampler (parked / near-miss / exact variants with measurements).
 *
 * Credits:
 * - ShinkaEvolve ("Open-Ended & Sample-Efficient Program Evolution"): diversity-aware parent archive sampling.
 * - AlphaEvolve (DeepMind, 2025, "A coding agent for scientific and algorithmic discovery"): evolutionary pool
 *   retaining non-champion stepping stones alongside the champion.
 * - KernelFoundry (§3.4, "Hardware-Aware Evolutionary GPU Kernel Optimization"): shape-bucketed kernel archive.
 *
 * Dedupes by diff signature (`diffSignature`), persists to `<stateDir>/variant-pool.jsonl`, and samples parents
 * using UCB / fitness + novelty + shape-bucket weighting so new attempts can branch from stepping-stone variants
 * rather than only the champion.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export type VariantStatus = "champion" | "parked" | "near-miss" | "exact-stepping-stone";

export interface PoolVariant {
  id: string;
  trial: string;
  commit: string;
  diffSignature: string;
  status: VariantStatus;
  exact: boolean;
  principle?: string;
  focus?: string;
  shapeBucket?: string;
  primaryDeltaPct: number;
  metrics: Record<string, number>;
  env?: Record<string, string>;
  parentId?: string;
  childrenCount: number;
  addedAt: string;
}

/** Deterministic SHA-256 signature over normalized git diff text + sorted env knobs for pool deduplication. */
export function computeDiffSignature(diffText: string, env: Record<string, string> = {}): string {
  const norm = diffText
    .split("\n")
    .filter((l) => !l.startsWith("index ") && !l.startsWith("@@"))
    .join("\n")
    .trim();
  const envKey = Object.entries(env)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  return crypto.createHash("sha256").update(`${norm}\0${envKey}`).digest("hex").slice(0, 24);
}

const poolFile = (stateDir: string) => path.join(stateDir, "variant-pool.jsonl");

export function readVariantPool(stateDir: string): PoolVariant[] {
  const p = poolFile(stateDir);
  if (!fs.existsSync(p)) return [];
  const bySig = new Map<string, PoolVariant>();
  for (const line of fs.readFileSync(p, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line) as PoolVariant;
      if (v.diffSignature) bySig.set(v.diffSignature, v);
    } catch {
      // ignore malformed line
    }
  }
  return [...bySig.values()];
}

/**
 * Add a variant to the archive, deduplicating by `diffSignature`.
 * Returns `{ added: false, existing }` if an identical diffSignature is already archived.
 */
export function addToVariantPool(
  stateDir: string,
  entry: Omit<PoolVariant, "id" | "childrenCount" | "addedAt"> & { id?: string; childrenCount?: number; addedAt?: string },
): { added: boolean; variant: PoolVariant } {
  const existing = readVariantPool(stateDir);
  const dup = existing.find((v) => v.diffSignature === entry.diffSignature);
  if (dup) return { added: false, variant: dup };
  const variant: PoolVariant = {
    ...entry,
    id: entry.id ?? `vp${existing.length + 1}`,
    childrenCount: entry.childrenCount ?? 0,
    addedAt: entry.addedAt ?? new Date().toISOString(),
  };
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(poolFile(stateDir), `${JSON.stringify(variant)}\n`);
  return { added: true, variant };
}

/**
 * Score and sample a parent variant from the archive (not only the champion!).
 * Combines fitness (`primaryDeltaPct`), exploration bonus (`c * sqrt(ln(N+1)/(children+1))`),
 * optional `shapeBucket` / `focus` match bonus, and exactness preference.
 */
export function sampleParent(
  variants: PoolVariant[],
  opts: {
    focus?: string;
    shapeBucket?: string;
    exactOnly?: boolean;
    explorationC?: number;
    rng?: () => number;
    excludePrinciples?: string[];
  } = {},
): PoolVariant | undefined {
  let pool = variants.filter((v) => (!opts.exactOnly || v.exact));
  if (opts.excludePrinciples?.length) {
    const filtered = pool.filter((v) => !v.principle || !opts.excludePrinciples!.includes(v.principle));
    if (filtered.length) pool = filtered;
  }
  if (!pool.length) return undefined;
  const c = opts.explorationC ?? 1.25;
  const totalChildren = pool.reduce((s, v) => s + v.childrenCount, 0) + 1;
  const scored = pool.map((v) => {
    const fitness = v.primaryDeltaPct;
    const explore = c * Math.sqrt(Math.log(totalChildren + 1) / (v.childrenCount + 1));
    const bucketBonus = opts.shapeBucket && v.shapeBucket === opts.shapeBucket ? 0.5 : 0;
    const focusBonus = opts.focus && v.focus === opts.focus ? 0.3 : 0;
    const raw = fitness + explore + bucketBonus + focusBonus;
    return { v, score: raw };
  });
  // Softmax sampling weighted by UCB score so non-champion stepping stones get sampled cleanly.
  const maxS = Math.max(...scored.map((x) => x.score));
  const weights = scored.map((x) => Math.exp(Math.max(-10, x.score - maxS)));
  const sum = weights.reduce((a, b) => a + b, 0);
  const r = (opts.rng ? opts.rng() : Math.random()) * sum;
  let acc = 0;
  for (let i = 0; i < scored.length; i++) {
    acc += weights[i];
    if (r <= acc) return scored[i].v;
  }
  return scored[scored.length - 1].v;
}
