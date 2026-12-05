/**
 * Held-out & tile-boundary shape contract for GPU kernel correctness tests.
 *
 * Credit: Sharareh Younesian, Wenwen Ouyang, Sina Rafati, et al. (AMD AGI, 2026),
 * "AgentKernelArena: Generalization-Aware Benchmarking of Kernel Agents", https://arxiv.org/abs/2605.16819
 * Repo: https://github.com/AMD-AGI/AgentKernelArena (Apache-2.0).
 *
 * Encodes concrete boundary cases that caught real Inkling-2 bugs:
 * - verify short tail `len <= 8` (`%y_tail`, t172),
 * - long-prompt pad cliff `T = 8200` (`neon_layered`),
 * - `top_k > 0` sampler edge (`gsurv`, t204/t207),
 * - `pos % 1024` SWA wraparound WAW (`t187`),
 * - empty (0-token) and 1-token MoE experts, non-power-of-two tile edges.
 *
 * Self-contained, directly importable by both loom-distro and loom-lite.
 */

export type BoundaryCategory =
  | "tile_edge"
  | "empty_expert"
  | "verify_short"
  | "topk_nonzero"
  | "swa_wrap"
  | "long_pad_cliff";

export interface BoundaryShapeCase {
  id: string;
  category: BoundaryCategory;
  tokens: number;
  note: string;
  params?: Record<string, number | boolean>;
}

export const REQUIRED_BOUNDARY_CATEGORIES: readonly BoundaryCategory[] = [
  "tile_edge",
  "empty_expert",
  "verify_short",
  "topk_nonzero",
  "swa_wrap",
  "long_pad_cliff",
] as const;

export const BOUNDARY_TOKEN_COUNTS: readonly number[] = [1, 7, 8, 17, 63, 65, 129, 257, 1025, 4097, 8200] as const;

export const DEFAULT_BOUNDARY_CASES: readonly BoundaryShapeCase[] = [
  { id: "tok_1", category: "verify_short", tokens: 1, note: "single-token decode / verify tail" },
  { id: "tok_7", category: "verify_short", tokens: 7, note: "non-pow2 verify span len<=8 (%y_tail regression guard)" },
  { id: "tok_8", category: "verify_short", tokens: 8, note: "DFlash2 block_size=8 verify span" },
  { id: "tok_17", category: "tile_edge", tokens: 17, note: "16-row tile + 1 remainder row" },
  { id: "tok_63", category: "tile_edge", tokens: 63, note: "64-row tile minus 1" },
  { id: "tok_65", category: "tile_edge", tokens: 65, note: "64-row tile plus 1" },
  { id: "tok_129", category: "tile_edge", tokens: 129, note: "128-row MoE bucket + 1 remainder" },
  { id: "tok_257", category: "tile_edge", tokens: 257, note: "256-row MoE bucket + 1 remainder" },
  { id: "tok_1025_swa", category: "swa_wrap", tokens: 1025, params: { posStart: 1020, window: 1024 }, note: "SWA pos%1024 ring wraparound WAW guard (t187)" },
  { id: "tok_4097", category: "tile_edge", tokens: 4097, note: "4096-byte / 4k page boundary + 1" },
  { id: "tok_8200_pad", category: "long_pad_cliff", tokens: 8200, note: "8192+8 prompt pad cliff guard (neon_layered)" },
  { id: "moe_empty_and_one", category: "empty_expert", tokens: 17, params: { emptyExperts: true, singleTokenExpert: true }, note: "0-token and 1-token MoE experts" },
  { id: "sampler_topk", category: "topk_nonzero", tokens: 4, params: { topK: 40, temperature: 0.6 }, note: "non-zero top_k sampler path (t204/t207)" },
];

export interface BoundaryRunResult {
  id: string;
  category: BoundaryCategory;
  ok: boolean;
  detail?: string;
}

export interface BoundaryCoverageVerdict {
  ok: boolean;
  failed: BoundaryRunResult[];
  missingCategories: BoundaryCategory[];
  summary: string;
}

/** Validate that a boundary test report covered every required category with zero failures. */
export function validateBoundaryCoverage(
  results: BoundaryRunResult[],
  required: readonly BoundaryCategory[] = REQUIRED_BOUNDARY_CATEGORIES,
): BoundaryCoverageVerdict {
  const failed = results.filter((r) => !r.ok);
  const covered = new Set(results.map((r) => r.category));
  const missingCategories = required.filter((c) => !covered.has(c));
  const ok = failed.length === 0 && missingCategories.length === 0;
  const parts: string[] = [];
  if (failed.length) parts.push(`${failed.length} failed (${failed.map((f) => f.id).join(", ")})`);
  if (missingCategories.length) parts.push(`missing categories: ${missingCategories.join(", ")}`);
  return {
    ok,
    failed,
    missingCategories,
    summary: ok ? `PASS (${results.length} boundary cases across ${covered.size} categories)` : `FAIL: ${parts.join("; ")}`,
  };
}
