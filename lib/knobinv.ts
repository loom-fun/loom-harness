/**
 * E2: Knob invention protocol & byte-for-byte default invariant verifier.
 *
 * Credit: Contour-Ext (§3.5, "Contour: Extensible Mapping Surfaces for Agentic Accelerator Kernel Generation"),
 * https://arxiv.org/abs/2608.00894
 *
 * When a hotspot stalls, an agent may propose a new emitter knob tied to an observed bottleneck with:
 * - explicit allowed values and default value,
 * - lowering rule and legality check,
 * - mandatory invariant: default value reproduces the champion package byte-for-byte (`defaultPkgHash === championPkgHash`),
 *   while non-default value alters the generated package (`nonDefaultPkgHash !== championPkgHash`).
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface KnobProposal {
  name: string;
  hotspot: string;
  bottleneck: string;
  values: Array<string | number>;
  defaultValue: string | number;
  loweringRule: string;
  legalityCheck: string;
  createdAt?: string;
}

export interface KnobValidation {
  ok: boolean;
  errors: string[];
}

export interface KnobInvariantCheck {
  ok: boolean;
  defaultByteIdentical: boolean;
  nonDefaultEffective: boolean;
  reasons: string[];
}

export function validateKnobProposal(p: KnobProposal): KnobValidation {
  const errors: string[] = [];
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(p.name)) {
    errors.push(`knob name '${p.name}' must be UPPER_SNAKE_CASE (2..64 chars)`);
  }
  if (!p.hotspot.trim()) errors.push("missing hotspot");
  if (!p.bottleneck.trim()) errors.push("missing observed bottleneck");
  if (!Array.isArray(p.values) || p.values.length < 2) errors.push("values must list >= 2 explicit knob values");
  if (Array.isArray(p.values) && !p.values.includes(p.defaultValue)) {
    errors.push(`defaultValue (${String(p.defaultValue)}) must appear in values`);
  }
  if (!p.loweringRule.trim()) errors.push("missing loweringRule");
  if (!p.legalityCheck.trim()) errors.push("missing legalityCheck");
  return { ok: errors.length === 0, errors };
}

/**
 * Contour-Ext §3.5 package hash check:
 * 1) Building with the knob at its default MUST match championPkgHash bit-for-bit.
 * 2) Building with a non-default knob value MUST differ from championPkgHash (prevents silent no-op knobs).
 */
export function verifyKnobInvariant(hashes: {
  championPkgHash: string;
  defaultPkgHash: string;
  nonDefaultPkgHash?: string;
}): KnobInvariantCheck {
  const reasons: string[] = [];
  const defaultByteIdentical = hashes.defaultPkgHash === hashes.championPkgHash;
  if (!defaultByteIdentical) {
    reasons.push(
      `default knob value broke champion byte-identity: champion=${hashes.championPkgHash.slice(0, 12)} vs default=${hashes.defaultPkgHash.slice(0, 12)}`,
    );
  }
  const nonDefaultEffective = hashes.nonDefaultPkgHash === undefined ? true : hashes.nonDefaultPkgHash !== hashes.championPkgHash;
  if (!nonDefaultEffective) {
    reasons.push(`non-default knob value produced a byte-identical no-op package (${hashes.championPkgHash.slice(0, 12)})`);
  }
  return { ok: reasons.length === 0, defaultByteIdentical, nonDefaultEffective, reasons };
}

const registryPath = (stateDir: string) => path.join(stateDir, "knobs-registry.jsonl");

export function recordKnobProposal(stateDir: string, p: KnobProposal): KnobProposal {
  const v = validateKnobProposal(p);
  if (!v.ok) throw new Error(`invalid knob proposal: ${v.errors.join("; ")}`);
  const rec: KnobProposal = { ...p, createdAt: p.createdAt ?? new Date().toISOString() };
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(registryPath(stateDir), `${JSON.stringify(rec)}\n`);
  return rec;
}

export function readKnobRegistry(stateDir: string): KnobProposal[] {
  const p = registryPath(stateDir);
  if (!fs.existsSync(p)) return [];
  const out: KnobProposal[] = [];
  for (const line of fs.readFileSync(p, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as KnobProposal);
    } catch {
      // skip malformed line
    }
  }
  return out;
}
