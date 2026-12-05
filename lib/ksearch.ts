/**
 * E5 (Part 1): K-Search hypothesis/attempt separation + KOPE lineage retrieval & Hot/Warm/Cold context caps.
 *
 * Credits:
 * - K-Search (§2.5, "K-Search: LLM Kernel Generation via Co-Evolving Intrinsic World Model"): separates algorithmic
 *   hypotheses from implementation attempts with a K=3 refinement budget and explicit falsification predicate.
 * - KOPE (§2.4, "KOPE: Experience-Driven Kernel Optimization & Experience Graph Memory"): prevCaseId lineage graph,
 *   paired (win + nearby failure + OS/shape precondition) retrieval, and Hot/Warm/Cold context token caps.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface AttemptRecord {
  trial: string;
  outcome: "kept" | "impl-bug" | "perf-miss" | "falsified";
  detail: string;
  at: string;
}

export interface HypothesisNode {
  id: string;
  title: string;
  hotspot: string;
  mechanism: string;
  falsifiedIf: string;
  maxAttempts: number;
  attempts: AttemptRecord[];
  status: "open" | "kept" | "closed";
  closedReason?: string;
}

const hypFile = (stateDir: string) => path.join(stateDir, "ksearch-hypotheses.jsonl");

export function readHypotheses(stateDir: string): HypothesisNode[] {
  const p = hypFile(stateDir);
  if (!fs.existsSync(p)) return [];
  const byId = new Map<string, HypothesisNode>();
  for (const line of fs.readFileSync(p, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const n = JSON.parse(line) as HypothesisNode;
      if (n.id) byId.set(n.id, n);
    } catch {
      // skip malformed line
    }
  }
  return [...byId.values()];
}

export function saveHypothesis(stateDir: string, node: HypothesisNode): HypothesisNode {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(hypFile(stateDir), `${JSON.stringify(node)}\n`);
  return node;
}

export function openHypothesis(
  stateDir: string,
  spec: { id?: string; title: string; hotspot: string; mechanism: string; falsifiedIf: string; maxAttempts?: number },
): HypothesisNode {
  const all = readHypotheses(stateDir);
  const node: HypothesisNode = {
    id: spec.id ?? `h${all.length + 1}`,
    title: spec.title,
    hotspot: spec.hotspot,
    mechanism: spec.mechanism,
    falsifiedIf: spec.falsifiedIf,
    maxAttempts: spec.maxAttempts ?? 3,
    attempts: [],
    status: "open",
  };
  return saveHypothesis(stateDir, node);
}

/**
 * Record an implementation attempt against a K-Search hypothesis.
 * Closes the door ONLY when:
 *   - `outcome === "falsified"` (explicit `falsifiedIf` predicate triggered), OR
 *   - `attempts.length >= node.maxAttempts` (default K=3 local refinement budget exhausted).
 * A first `impl-bug` or `perf-miss` leaves the hypothesis OPEN so good ideas are not prematurely closed!
 */
export function recordHypothesisAttempt(
  stateDir: string,
  id: string,
  attempt: Omit<AttemptRecord, "at"> & { at?: string },
): { node: HypothesisNode; shouldCloseDoor: boolean } {
  const node = readHypotheses(stateDir).find((n) => n.id === id);
  if (!node) throw new Error(`unknown K-Search hypothesis '${id}'`);
  const rec: AttemptRecord = { ...attempt, at: attempt.at ?? new Date().toISOString() };
  const attempts = [...node.attempts, rec];
  let status: HypothesisNode["status"] = node.status;
  let closedReason = node.closedReason;
  if (rec.outcome === "kept") {
    status = "kept";
  } else if (rec.outcome === "falsified") {
    status = "closed";
    closedReason = `falsified (${node.falsifiedIf}): ${rec.detail}`;
  } else if (attempts.length >= node.maxAttempts) {
    status = "closed";
    closedReason = `refinement budget exhausted (${attempts.length}/${node.maxAttempts} attempts)`;
  }
  const updated: HypothesisNode = { ...node, attempts, status, ...(closedReason ? { closedReason } : {}) };
  saveHypothesis(stateDir, updated);
  return { node: updated, shouldCloseDoor: status === "closed" };
}

// --- KOPE (§2.4): Experience Graph Memory with prevCaseId lineage & Hot/Warm/Cold context caps ---

export interface ExperienceCase {
  id: string;
  prevCaseId?: string;
  hotspot: string;
  mechanism: string;
  outcome: "win" | "failure";
  platform: "linux" | "windows" | "any";
  shapePrecondition: string;
  deltaPct?: number;
  summary: string;
}

export interface PairedRetrievalResult {
  wins: ExperienceCase[];
  failures: ExperienceCase[];
  lineageChain: string[];
  formatted: string;
}

/**
 * Retrieve paired (sibling win + nearby failure + OS/shape precondition) cases for a hotspot/mechanism,
 * enforcing Hot/Warm/Cold character/token caps so injected context stays compact (KOPE §2.4).
 */
export function retrievePairedContext(
  cases: ExperienceCase[],
  query: { hotspot: string; mechanism?: string; platform?: "linux" | "windows" },
  caps: { hotChars?: number; warmChars?: number; coldChars?: number } = {},
): PairedRetrievalResult {
  const hotCap = caps.hotChars ?? 800;
  const warmCap = caps.warmChars ?? 600;
  const coldCap = caps.coldChars ?? 400;
  const hs = query.hotspot.toLowerCase();
  const mech = query.mechanism?.toLowerCase();
  const score = (c: ExperienceCase) => {
    let s = 0;
    if (c.hotspot.toLowerCase() === hs) s += 3;
    else if (c.hotspot.toLowerCase().includes(hs) || hs.includes(c.hotspot.toLowerCase())) s += 1;
    if (mech && c.mechanism.toLowerCase().includes(mech)) s += 2;
    if (query.platform && (c.platform === query.platform || c.platform === "any")) s += 1;
    return s;
  };
  const ranked = cases
    .map((c) => ({ c, s: score(c) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s);

  const wins = ranked.filter((x) => x.c.outcome === "win").slice(0, 3).map((x) => x.c);
  const failures = ranked.filter((x) => x.c.outcome === "failure").slice(0, 3).map((x) => x.c);

  // Follow prevCaseId lineage for top match
  const byId = new Map(cases.map((c) => [c.id, c]));
  const lineageChain: string[] = [];
  let cur = wins[0] ?? failures[0];
  const seen = new Set<string>();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    lineageChain.push(cur.id);
    cur = cur.prevCaseId ? byId.get(cur.prevCaseId) : undefined;
  }

  const clip = (s: string, cap: number) => (s.length <= cap ? s : `${s.slice(0, Math.max(0, cap - 3))}...`);
  const fmt = (c: ExperienceCase) =>
    `- [${c.outcome.toUpperCase()} ${c.id}${c.prevCaseId ? `<-${c.prevCaseId}` : ""}] (${c.platform}; pre: ${c.shapePrecondition}) ${c.summary}${c.deltaPct !== undefined ? ` (${c.deltaPct >= 0 ? "+" : ""}${c.deltaPct.toFixed(2)}%)` : ""}`;

  const hot = clip(wins.map(fmt).join("\n"), hotCap);
  const warm = clip(failures.map(fmt).join("\n"), warmCap);
  const cold = clip(lineageChain.length ? `lineage: ${lineageChain.join(" -> ")}` : "", coldCap);
  const formatted = [hot && `HOT (wins):\n${hot}`, warm && `WARM (nearby failures):\n${warm}`, cold && `COLD:\n${cold}`]
    .filter(Boolean)
    .join("\n");

  return { wins, failures, lineageChain, formatted };
}
