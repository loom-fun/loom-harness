/**
 * The evidence store (docs/redesign-2026-11-25.md F1.3, from the quality RCA): a note or a hypothesis that quotes a
 * quality number (KL or TV, "n/N identical", "bit-identical", "lossless", "drafted == undrafted", "exactly the same")
 * must name the artifact that backs it. The harness records the artifact's path and sha256 with the claim and refuses
 * the claim without one, so "100% bit-identical" can no longer be written from a 7/14 match or from memory.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const CLAIM = [
  /\bKLD?\b\s*(?:[=<>≤≥~:]|of|is|was)?\s*[<≤~]?\s*\d[\d.eE+-]*/i,
  /\bTV\b\s*(?:[=<>≤≥~:]|of|is|was)?\s*[<≤~]?\s*\d[\d.eE+-]*/,
  /\b\d+\s*\/\s*\d+\s+(?:\w+\s+){0,2}(?:identical|matched|match(?:es)?|agree)/i,
  /\bbit[- ]?(?:identical|exact)/i,
  /\blossless\b/i,
  /\bdrafted\s*(?:={1,3}|equals|is identical to)\s*undrafted\b/i,
  /\b(?:100%|fully|exactly)\s+(?:identical|the same|exact)\b/i,
];

/** The first quality claim in a text, if it has one (the matched words). */
export function qualityClaim(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const hits = CLAIM.map((re) => re.exec(text)).filter((m): m is RegExpExecArray => !!m).sort((a, b) => a.index - b.index);
  return hits[0]?.[0].trim();
}

export interface Artifact {
  path: string;
  sha256: string;
  bytes: number;
}

/**
 * The evidence for a text: nothing needed when it makes no quality claim; with one, `artifact` must be a file in (or
 * named relative to) the workspace, and its hash is recorded.
 */
export function checkEvidence(workspace: string, text: string | undefined, artifact: string | undefined): { ok: true; artifact?: Artifact } | { ok: false; why: string } {
  const claim = qualityClaim(text);
  if (!claim && !artifact) return { ok: true };
  if (claim && !artifact) return { ok: false, why: `"${claim}" is a quality claim: name the artifact that backs it (artifact: the results file, e.g. a JSONL of seeds or a report), or say it without the number` };
  const file = path.resolve(workspace, artifact!);
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return { ok: false, why: `artifact ${artifact} does not exist (relative paths are from the workspace)` };
  }
  if (!st.isFile()) return { ok: false, why: `artifact ${artifact} is not a file (name the results file itself)` };
  if (claim && st.size === 0) return { ok: false, why: `artifact ${artifact} is empty: it cannot back "${claim}"` };
  return { ok: true, artifact: { path: file, sha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex"), bytes: st.size } };
}
