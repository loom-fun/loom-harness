/**
 * E1: Formulation-first discovery step (before tiling/scheduling).
 *
 * Credits:
 * - Mirage (§3–§4, Mengdi Wu et al., OSDI '25): https://arxiv.org/abs/2405.05751
 * - Cleave (§2.2): https://arxiv.org/abs/2610.07742
 * - Nautilus (§4.3): https://arxiv.org/abs/2604.14825
 * - Prism: https://arxiv.org/abs/2604.15272
 * - AlphaTensor (Fawzi et al., Nature 2022): https://doi.org/10.1038/s41586-022-05172-4
 *
 * Validates that an optimization proposal enumerates >= 3 distinct algebraic/structural formulations
 * and tabulates intermediate bytes, new synchronization, and numeric contract before coding tiles.
 * Self-contained, directly importable by both loom-distro and loom-lite.
 */

export type FormulationKind = "existing" | "streaming" | "split-merge" | "algebraic" | "other";
export type NumericContract = "bitwise" | "reordered-fp" | "approx";

export interface FormulationEntry {
  name: string;
  kind: FormulationKind;
  equations: string;
  intermediateBytes: number;
  newSync: string;
  numericContract: NumericContract;
  note?: string;
}

export interface FormulationPlan {
  hotspot: string;
  equations: string;
  formulations: FormulationEntry[];
  chosen: string;
  rationale: string;
}

export interface FormulationValidation {
  ok: boolean;
  errors: string[];
  warnings: string[];
  chosenEntry?: FormulationEntry;
  requiresNumericGate: boolean;
  bytesSaved?: number;
}

/** Validate a formulation-first table before tiling/editing a hotspot. */
export function validateFormulationPlan(plan: FormulationPlan): FormulationValidation {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!plan.hotspot.trim()) errors.push("missing hotspot identifier");
  if (!plan.equations.trim()) errors.push("missing baseline computation equations");
  if (plan.formulations.length < 3) {
    errors.push(`must enumerate >= 3 formulations (got ${plan.formulations.length})`);
  }
  const existing = plan.formulations.find((f) => f.kind === "existing");
  if (!existing) errors.push("must include the 'existing' baseline formulation for byte/sync comparison");

  const distinctKinds = new Set(plan.formulations.map((f) => f.kind));
  if (distinctKinds.size < 3) {
    errors.push(`formulations must span >= 3 distinct kinds (got ${distinctKinds.size}: ${[...distinctKinds].join(", ")})`);
  }

  for (const f of plan.formulations) {
    if (!f.name.trim()) errors.push("formulation entry missing name");
    if (!f.equations.trim()) errors.push(`formulation '${f.name}' missing equations`);
    if (!Number.isFinite(f.intermediateBytes) || f.intermediateBytes < 0) {
      errors.push(`formulation '${f.name}' has invalid intermediateBytes`);
    }
    if (!f.newSync.trim()) errors.push(`formulation '${f.name}' missing newSync description (use 'none' if none)`);
  }

  const chosenEntry = plan.formulations.find((f) => f.name === plan.chosen);
  if (!chosenEntry) errors.push(`chosen formulation '${plan.chosen}' not found in formulations list`);
  if (!plan.rationale.trim()) errors.push("missing rationale for chosen formulation");

  const requiresNumericGate = Boolean(chosenEntry && chosenEntry.numericContract !== "bitwise");
  if (requiresNumericGate) {
    warnings.push(
      `chosen formulation '${chosenEntry!.name}' has numericContract='${chosenEntry!.numericContract}': must pass 6-tier numeric gate (do not claim exact bitwise d0==d3 parity)`,
    );
  }
  const bytesSaved = existing && chosenEntry ? existing.intermediateBytes - chosenEntry.intermediateBytes : undefined;

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    chosenEntry,
    requiresNumericGate,
    bytesSaved,
  };
}

/** Format a validated FormulationPlan as a compact hypothesis string for `loom_try`. */
export function formatFormulationHypothesis(plan: FormulationPlan): string {
  const v = validateFormulationPlan(plan);
  const chosen = v.chosenEntry;
  const saved = v.bytesSaved !== undefined ? `, saves ${v.bytesSaved} B intermediate` : "";
  return [
    `[formulation-first] hotspot=${plan.hotspot}; chosen=${plan.chosen} (${chosen?.kind ?? "?"}${saved}, sync=${chosen?.newSync ?? "?"}, numeric=${chosen?.numericContract ?? "?"})`,
    `alternatives(${plan.formulations.length}): ${plan.formulations.map((f) => `${f.name}[${f.kind}:${f.intermediateBytes}B,${f.numericContract}]`).join(" | ")}`,
    `rationale: ${plan.rationale}`,
  ].join(" — ");
}
