/**
 * Kernel resource checks from a compile report.
 *
 * The question the agent kept answering by hand, after a full build and bench,
 * was "did this change push a kernel over a register or LDS budget?" The compile
 * report answers it in seconds for one kernel. This module parses a report into
 * a few numbers and checks them against budgets; the report itself is produced
 * elsewhere (a command template), so tests use fixtures.
 */

export interface KernelResources {
  vgpr?: number;
  sgpr?: number;
  ldsBytes?: number;
  occupancyPct?: number;
  limiter?: string;
  drains?: number;
  spills?: number;
  instructions?: number;
  wmma?: number;
  /** Static instruction mix from the compile report (instructions in the code, not executed counts). */
  valu?: number;
  salu?: number;
  dot?: number;
  globalLoads?: number;
  globalStores?: number;
  globalLoadBytes?: number;
  ldsOps?: number;
  partialWaits?: number;
  spillStores?: number;
  reloads?: number;
}

/** First value for `key` anywhere in a nested JSON value, depth first. */
export function findKey(o: unknown, key: string): any {
  if (Array.isArray(o)) {
    for (const v of o) {
      const r = findKey(v, key);
      if (r !== undefined) return r;
    }
  } else if (o && typeof o === "object") {
    const rec = o as Record<string, unknown>;
    if (key in rec) return rec[key];
    for (const v of Object.values(rec)) {
      const r = findKey(v, key);
      if (r !== undefined) return r;
    }
  }
  return undefined;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/**
 * The row of a report for one kernel: a report holds a row per function, and the first one is not necessarily the
 * kernel asked about. Without a name (or no matching row), the whole report is searched as before.
 */
function rowFor(report: unknown, kernel?: string): unknown {
  // The per-function rows are entries.rows. Other tables (residency_constraints.rows, wait_reason_summary_rows.rows)
  // also name the function, and the first "rows" in a real report is one of those: every field read empty, and the
  // static diff was blank in every Inkling result.
  const rows = (report as any)?.entries?.rows ?? findKey(report, "rows");
  if (!kernel || !Array.isArray(rows)) return report;
  const name = (r: any) => String(r?.function ?? r?.source_function ?? "");
  return rows.find((r) => name(r) === kernel || name(r) === `@${kernel}`) ?? rows.find((r) => name(r).includes(kernel)) ?? report;
}

export function parseCompileReport(report: unknown, kernel?: string): KernelResources {
  const row = rowFor(report, kernel);
  const tr = findKey(row, "target_resources");
  const mem = findKey(row, "memory");
  const wp = findKey(row, "wait_plan");
  const mix = findKey(row, "static_instruction_mix");
  const spill = findKey(row, "spill_count") ?? findKey(row, "spills") ?? findKey(row, "allocation_spill_count");
  return {
    vgpr: num(tr?.vector?.final?.register_count),
    sgpr: num(tr?.scalar?.final?.register_count),
    ldsBytes: num(mem?.local_bytes) ?? num(findKey(row, "local_memory_bytes")),
    occupancyPct: num(tr?.occupancy_percent),
    limiter: typeof tr?.limiting_resource === "string" ? tr.limiting_resource : undefined,
    drains: num(wp?.full_drain_count),
    spills: num(spill),
    instructions: num(findKey(row, "instruction_count")),
    wmma: mix ? (num(mix.wmma_count) ?? 0) + (num(mix.swmmac_count) ?? 0) : undefined,
    valu: num(mix?.vector_alu_count),
    salu: num(mix?.scalar_alu_count),
    dot: num(mix?.dot_count),
    globalLoads: num(mix?.global_load_count),
    globalStores: num(mix?.global_store_count),
    globalLoadBytes: num(mix?.global_load_byte_count),
    ldsOps: num(mix?.local_memory_count),
    partialWaits: num(wp?.partial_wait_count),
    spillStores: num(findKey(row, "allocation_materialized_spill_store_count")),
    reloads: num(findKey(row, "allocation_materialized_reload_count")),
  };
}

/** Instruction counts from `llvm-objdump -d` output. */
export function countAsm(asm: string): Pick<KernelResources, "instructions" | "wmma"> {
  return {
    instructions: (asm.match(/^\s+[vs]_/gm) ?? []).length,
    wmma: (asm.match(/v_wmma_/g) ?? []).length,
  };
}

export interface Budgets {
  vgpr: number;
  ldsBytes: number;
  minOccupancyPct: number;
}

/**
 * Plain-language violations of the budgets; empty when the kernel is within them. Registers are judged by their
 * effect: with the champion's build of the same kernel (`champ`), a changed kernel is rejected only when its occupancy
 * (the compile report's, set by whichever resource limits it) falls below the champion's; more VGPRs at the same
 * occupancy cost nothing (the Inkling champion's own g_gemm_q8_0_store_m256 ran at 224 over a 216 budget, and four
 * candidates were refused on that budget alone). A new kernel, or one without occupancy on either side, keeps the
 * absolute VGPR budget. LDS and spills are always budgeted.
 */
export function checkBudgets(kernel: string, r: KernelResources, b: Budgets, champ?: KernelResources): string[] {
  const out: string[] = [];
  const tiered = champ !== undefined && r.occupancyPct !== undefined && champ.occupancyPct !== undefined;
  if (tiered) {
    if (r.occupancyPct! < champ!.occupancyPct!) out.push(`${kernel}: occupancy ${r.occupancyPct}% < the champion's ${champ!.occupancyPct}% (VGPR ${r.vgpr ?? "?"} vs ${champ!.vgpr ?? "?"}, limited by ${r.limiter ?? "?"})`);
  } else if (r.vgpr !== undefined && r.vgpr > b.vgpr) out.push(`${kernel}: VGPR ${r.vgpr} > budget ${b.vgpr}`);
  if (r.ldsBytes !== undefined && r.ldsBytes > b.ldsBytes) out.push(`${kernel}: LDS ${r.ldsBytes} B > budget ${b.ldsBytes} B`);
  if (r.spills) out.push(`${kernel}: ${r.spills} spills`);
  if (r.occupancyPct !== undefined && r.occupancyPct < b.minOccupancyPct) {
    out.push(`${kernel}: occupancy ${r.occupancyPct}% < ${b.minOccupancyPct}% (limited by ${r.limiter ?? "?"})`);
  }
  return out;
}

/** `VGPR 241 (+14)` style change lines against the previous report of the same kernel. */
export function diffResources(prev: KernelResources | undefined, cur: KernelResources): string {
  const part = (label: string, a?: number, b?: number) =>
    b === undefined ? "" : `${label} ${b}${a !== undefined && a !== b ? ` (${b - a >= 0 ? "+" : ""}${b - a})` : ""}`;
  return [
    part("VGPR", prev?.vgpr, cur.vgpr),
    part("LDS", prev?.ldsBytes, cur.ldsBytes),
    cur.occupancyPct === undefined ? "" : `occ ${cur.occupancyPct}%${cur.limiter ? ` (${cur.limiter})` : ""}`,
    part("ins", prev?.instructions, cur.instructions),
    part("valu", prev?.valu, cur.valu),
    part("wmma", prev?.wmma, cur.wmma),
    part("dot", prev?.dot, cur.dot),
    part("gload", prev?.globalLoads, cur.globalLoads),
    part("gload B", prev?.globalLoadBytes, cur.globalLoadBytes),
    part("lds ops", prev?.ldsOps, cur.ldsOps),
    part("drains", prev?.drains, cur.drains),
    part("waits", prev?.partialWaits, cur.partialWaits),
    cur.spills || prev?.spills ? part("spills", prev?.spills, cur.spills) : "",
    cur.spillStores || cur.reloads || prev?.spillStores || prev?.reloads ? part("spill st", prev?.spillStores, cur.spillStores) + " " + part("reload", prev?.reloads, cur.reloads) : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** One kernel's compile report in full, with the change against the champion's where there is one (loom_report). */
export function formatKernelReport(kernel: string, cur: KernelResources, prev: KernelResources | undefined, label: string, champion?: string): string {
  const d = (a?: number, b?: number) => (b === undefined ? "?" : `${b}${a !== undefined && a !== b ? ` (${b - a >= 0 ? "+" : ""}${b - a})` : ""}`);
  return [
    `${kernel} (${label}${prev && champion ? ` vs champion ${champion}` : ""}, static, from the compile report):`,
    `  registers: VGPR ${d(prev?.vgpr, cur.vgpr)}, SGPR ${d(prev?.sgpr, cur.sgpr)}; LDS ${d(prev?.ldsBytes, cur.ldsBytes)} B; occupancy ${cur.occupancyPct ?? "?"}%${cur.limiter ? ` (limited by ${cur.limiter})` : ""}`,
    `  spills: ${d(prev?.spills, cur.spills)} (spill stores ${d(prev?.spillStores, cur.spillStores)}, reloads ${d(prev?.reloads, cur.reloads)})`,
    `  instructions ${d(prev?.instructions, cur.instructions)}: VALU ${d(prev?.valu, cur.valu)}, SALU ${d(prev?.salu, cur.salu)}, WMMA ${d(prev?.wmma, cur.wmma)}, dot ${d(prev?.dot, cur.dot)}`,
    `  memory: global loads ${d(prev?.globalLoads, cur.globalLoads)} (${d(prev?.globalLoadBytes, cur.globalLoadBytes)} B), global stores ${d(prev?.globalStores, cur.globalStores)}, LDS ops ${d(prev?.ldsOps, cur.ldsOps)}`,
    `  waits: ${d(prev?.drains, cur.drains)} full drains, ${d(prev?.partialWaits, cur.partialWaits)} partial`,
  ].join("\n");
}
