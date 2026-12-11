/**
 * Automatic shared closed-door lever log (user request 2026-11-28, process fix — never a blocking guard).
 *
 * Every concluded trial that was rejected, worse, or noise appends a one-line JSON record to
 * `.loom-distro/closed-doors.jsonl` without requiring the agent to call `loom_note`. Sibling workspaces listed in
 * `closedDoors.share` are read alongside it (filtered to matching kernel families when kits differ). Surfaced where
 * ideas are chosen: post-compaction resume message, `loom_status` / NEXT BY EXPECTED GAIN, and `loom_try` preflight
 * and result output as an informational "prior attempts" list.
 *
 * With `closedDoors.conditions`, a door also records what was held fixed when it closed (the SDK version and the
 * champion's knobs related to the trial's own), and is tagged re-openable once those have changed: a negative result
 * holds only under the conditions it was measured in (borrowed from KernelForge's measured-negatives list, which tags
 * each negative in scope or re-openable by its held-fixed constants; AMD-AGI/Hyperloom, MIT).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import type { Ledger, LedgerEntry } from "./ledger.ts";
import { sdkVersion } from "./conditions.ts";
import { fmtPct } from "./measure.ts";
import { type Families, loadFamilies } from "./profile.ts";
import { readState } from "./state.ts";
import type { PairedComparison } from "./stats.ts";
import type { WorkItem } from "./workqueue.ts";

export interface ClosedDoor {
  ts: string;
  workspace: string;
  trial: string;
  lever: string;
  knobs: Record<string, string>;
  kernels: string[];
  newKernels: string[];
  families: string[];
  outcome: "worse" | "noise" | "rejected";
  result: string;
  focus?: string;
  mechanism?: string;
  /** What was held fixed when the door closed (closedDoors.conditions): the SDK and the champion's related knobs. */
  held?: { sdk?: string; env: Record<string, string> };
  /** Doors from lever notes or REJECTED.md (lib/levernotes.ts): where it came from, its family keys, the stage it
   * died at, the effect (with CI when given), the target's %-of-roof, and the note's labelled lines. */
  from?: "note" | "rejected-md";
  familyKeys?: string[];
  stage?: string;
  effect?: string;
  roofPct?: number;
  heldFixed?: string;
  negatives?: string;
  disproof?: string;
}

/** The conditions now, to compare with a door's `held`. */
export interface HeldNow {
  sdk?: string;
  env: Record<string, string>;
}

export interface PriorQuery {
  lever?: string;
  knobs?: Record<string, string>;
  kernels?: string[];
  newKernels?: string[];
  families?: string[];
  text?: string;
  excludeWorkspace?: string;
  excludeTrial?: string;
}

export interface PriorMatch {
  door: ClosedDoor;
  score: number;
  why: string[];
  /** Set when the door's held conditions have changed since it closed. */
  reopen?: string;
}

export function closedDoorsFile(cfg: Pick<LoomConfig, "workspace" | "stateDir" | "closedDoors">): string {
  return cfg.closedDoors.file ? path.resolve(cfg.workspace, cfg.closedDoors.file) : path.join(cfg.stateDir, "closed-doors.jsonl");
}

/** Coarse cross-kit family bucket so sibling workspaces (e.g. inkling2 -> qwen36) match even when label strings differ. */
export function familyBucket(name: string): string | undefined {
  const s = name.toLowerCase();
  if (/attention|attn|flash/.test(s)) return "attention";
  if (/moe.*prefill|grouped gemm|ggu|gdn.*moe/.test(s)) return "moe-prefill";
  if (/moe.*decode|moe.*gate\/up|moe.*down|moe.*expert/.test(s)) return "moe-experts";
  if (/\bmoe\b|route|bucket|combine/.test(s)) return "moe";
  if (/gdn|delta-?net|recurrence/.test(s)) return "gdn";
  if (/dflash|drafter/.test(s)) return "dflash";
  if (/speculative|\bspec\b/.test(s)) return "spec";
  if (/prefill gemm|\bgemm\b/.test(s)) return "gemm";
  if (/matvec|mv_q|bf16.*proj/.test(s)) return "matvec";
  if (/norm|rms|rope|quant|row scale/.test(s)) return "norm";
  if (/head|sampl|logit|select/.test(s)) return "head";
  if (/embed/.test(s)) return "embed";
  if (/vision/.test(s)) return "vision";
  if (/launch|bookkeep/.test(s)) return "launch";
  return undefined;
}

const FAMILY_TEXT_HINTS: Array<[string, RegExp]> = [
  ["attention", /\b(flash2?|gqa|attention|attn|kv\s*head|split[-_ ]?span|page\s*table)\b/i],
  ["moe-prefill", /\b(grouped\s*gemm|moe.*prefill|prefill.*moe|ggu|gdn_q[456])\b/i],
  ["moe-experts", /\b(moe|expert|gate\/up|ffn_down|ffn_gate|dedup\s*matvec|q4_k|q5_k|q6_k)\b/i],
  ["gdn", /\b(gdn|delta[- ]?net|wy[- ]?chunk|recurrence|ssm_alpha|ssm_beta)\b/i],
  ["dflash", /\b(dflash|drafter|warm_tail|spec_ctx_max|draft\s*depth|drafting)\b/i],
  ["gemm", /\b(gemm|wmma|lds.*pipe|m256|m128|q8_0\s*gemm)\b/i],
  ["matvec", /\b(matvec|mv_q8|mv_q[456]|mv_f32)\b/i],
  ["norm", /\b(rmsnorm|qk_rope|rope|row_scale|quantiz)\b/i],
  ["head", /\b(lm_head|head\s*matvec|logits|sampling|top_k)\b/i],
];

/** Map kernels and/or free text to the workspace's configured profile families (falling back to coarse buckets). */
export function inferFamilies(cfg: Pick<LoomConfig, "workspace" | "profile">, kernels: string[], text = ""): string[] {
  const fams: Families = loadFamilies(cfg.profile.families, cfg.workspace);
  const out = new Set<string>();
  for (const k of kernels) {
    const hit = fams.find(([, rx]) => rx.test(k));
    if (hit) out.add(hit[0]);
    else {
      const b = familyBucket(k);
      if (b) out.add(b);
    }
  }
  // Extract g_* kernel tokens mentioned in text as well.
  for (const m of text.match(/\bg_[a-z0-9_]+\b/gi) ?? []) {
    const hit = fams.find(([, rx]) => rx.test(m));
    if (hit) out.add(hit[0]);
  }
  if (!out.size && text) {
    const buckets = new Set(FAMILY_TEXT_HINTS.filter(([, rx]) => rx.test(text)).map(([b]) => b));
    for (const b of buckets) {
      const matched = fams.filter(([name]) => familyBucket(name) === b);
      if (matched.length) matched.forEach(([name]) => out.add(name));
      else out.add(b);
    }
  }
  return [...out];
}

function readJsonl(file: string): ClosedDoor[] {
  try {
    return fs
      .readFileSync(file, "utf-8")
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          const d = JSON.parse(line) as ClosedDoor;
          return d && d.trial && d.workspace ? [d] : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/** Append one closed-door record to this workspace's log unless `(workspace, trial)` is already recorded. */
export function appendClosedDoor(cfg: Pick<LoomConfig, "workspace" | "stateDir" | "closedDoors">, door: ClosedDoor): boolean {
  const file = closedDoorsFile(cfg);
  const existing = readJsonl(file);
  if (existing.some((e) => e.workspace === door.workspace && e.trial === door.trial)) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(door)}\n`);
  return true;
}

/** True when a sibling record shares lineage or matches at least one of this workspace's configured profile families. */
function siblingApplies(cfg: Pick<LoomConfig, "workspace" | "profile">, fams: Families, localBuckets: Set<string>, d: ClosedDoor): boolean {
  if (!fams.length) return true;
  const kernels = [...(d.kernels ?? []), ...(d.newKernels ?? [])];
  if (kernels.some((k) => fams.some(([, rx]) => rx.test(k)))) return true;
  const dBuckets = new Set([...(d.families ?? []).map(familyBucket), ...kernels.map(familyBucket)].filter((x): x is string => !!x));
  if ([...dBuckets].some((b) => localBuckets.has(b))) return true;
  // Same kit lineage (e.g. qwen35 <-> qwen36): keep even if a record lacked kernel names.
  const myStem = path.basename(cfg.workspace).replace(/\d+$/, "").toLowerCase();
  const theirStem = d.workspace.replace(/\d+$/, "").toLowerCase();
  return !!myStem && myStem.length >= 3 && myStem === theirStem;
}

/** Read closed doors from this workspace plus configured sibling workspaces (deduped, newest first per workspace). */
export function readClosedDoors(cfg: Pick<LoomConfig, "workspace" | "stateDir" | "profile" | "closedDoors">): ClosedDoor[] {
  const ownFile = closedDoorsFile(cfg);
  const seen = new Set<string>();
  const out: ClosedDoor[] = [];
  const add = (d: ClosedDoor) => {
    const key = `${d.workspace}:${d.trial}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(d);
  };
  for (const d of readJsonl(ownFile)) add(d);
  const fams = loadFamilies(cfg.profile.families, cfg.workspace);
  const localBuckets = new Set(fams.map(([n]) => familyBucket(n)).filter((x): x is string => !!x));
  for (const raw of cfg.closedDoors.share ?? []) {
    const abs = path.resolve(cfg.workspace, raw);
    const sibFile = abs.endsWith(".jsonl") ? abs : path.join(abs, ".loom-distro", "closed-doors.jsonl");
    if (sibFile === ownFile) continue;
    for (const d of readJsonl(sibFile)) {
      if (siblingApplies(cfg, fams, localBuckets, d)) add(d);
    }
  }
  return out;
}

/** Compact one-line summary of a closed door for prompts, resume messages, and preflight notes. */
export function formatClosedDoor(d: ClosedDoor, now?: HeldNow): string {
  const knobs = Object.entries(d.knobs ?? {}).map(([k, v]) => `${k}=${v}`).join(",");
  const ks = [...new Set([...(d.newKernels ?? []), ...(d.kernels ?? [])])].slice(0, 3).join(",");
  const meta = [knobs, ks].filter(Boolean).join(" | ");
  const lever = d.lever.replace(/\s+/g, " ").trim().slice(0, 95);
  const res = d.result.replace(/\s+/g, " ").trim().slice(0, 120);
  const reopen = reopenReason(d, now);
  return `[${d.workspace} ${d.trial}] ${d.outcome}${meta ? ` (${meta})` : ""}: ${res} — ${lever}${reopen ? ` [re-openable: ${reopen}]` : ""}`;
}

/** Format comparisons into a concise CI string (worse metrics first, up to 3). */
export function formatComparisonsCI(comparisons: Record<string, PairedComparison> | undefined): string {
  if (!comparisons) return "";
  const entries = Object.entries(comparisons);
  const ordered = [
    ...entries.filter(([, c]) => c.verdict === "worse"),
    ...entries.filter(([, c]) => c.verdict !== "worse"),
  ];
  return ordered
    .slice(0, 3)
    .map(([k, c]) => `${k} ${fmtPct(c.deltaPct)} [${fmtPct(c.ciLowPct)}, ${fmtPct(c.ciHighPct)}]`)
    .join("; ");
}

type CondCfg = Pick<LoomConfig, "stateDir" | "closedDoors"> & Partial<Pick<LoomConfig, "venv">>;

/** The SDK version and the champion's knobs now; undefined when conditions are not tracked. */
export function heldNow(cfg: CondCfg): HeldNow | undefined {
  if (!cfg.closedDoors.conditions) return undefined;
  return { sdk: cfg.venv ? sdkVersion(cfg.venv) : undefined, env: { ...(readState(cfg.stateDir).champion?.env ?? {}) } };
}

/** Champion knobs related to a trial's own: the same name or the same prefix (MOE_TILE is related to MOE_R). */
function relatedKnobs(env: Record<string, string>, knobs: string[]): Record<string, string> {
  const prefixes = new Set(knobs.map(knobPrefix).filter((p) => p.length >= 3));
  return Object.fromEntries(Object.entries(env).filter(([k]) => knobs.includes(k) || prefixes.has(knobPrefix(k))));
}

/** Why a door may be re-opened (its held conditions have changed), or undefined while it still holds. */
export function reopenReason(d: ClosedDoor, now: HeldNow | undefined): string | undefined {
  if (!d.held || !now) return undefined;
  const why: string[] = [];
  if (d.held.sdk && now.sdk && d.held.sdk !== now.sdk) why.push(`SDK ${d.held.sdk} -> ${now.sdk}`);
  const related = relatedKnobs(now.env, Object.keys(d.knobs ?? {}));
  for (const k of new Set([...Object.keys(d.held.env), ...Object.keys(related)])) {
    const was = d.held.env[k];
    const is = now.env[k];
    if (was !== is) why.push(`${k} ${was ?? "unset"} -> ${is ?? "unset"}`);
  }
  return why.length ? why.join(", ") : undefined;
}

/** Record a concluded rejected/worse/noise trial automatically from `lib/trial.ts`. */
export function recordTrialClosedDoor(
  cfg: Pick<LoomConfig, "workspace" | "stateDir" | "profile" | "closedDoors"> & Partial<Pick<LoomConfig, "venv">>,
  o: {
    trial: string;
    lever: string;
    knobs?: Record<string, string>;
    kernels?: string[];
    newKernels?: string[];
    outcome: "worse" | "noise" | "rejected";
    cause?: string;
    comparisons?: Record<string, PairedComparison>;
    focus?: string;
    mechanism?: string;
    ts?: string;
  },
): ClosedDoor | undefined {
  if (!cfg.closedDoors.enabled) return undefined;
  const kernels = [...new Set(o.kernels ?? [])];
  const newKernels = [...new Set(o.newKernels ?? [])];
  const ci = formatComparisonsCI(o.comparisons);
  const rawCause = (o.cause ?? "").replace(/\s+/g, " ").trim();
  const result = ci && (!rawCause || !rawCause.includes("[")) ? (rawCause ? `${rawCause} (${ci})` : ci) : rawCause || ci || o.outcome;
  const families = inferFamilies(cfg, [...kernels, ...newKernels], `${o.lever} ${o.mechanism ?? ""}`);
  const now = heldNow(cfg);
  const door: ClosedDoor = {
    ts: o.ts ?? new Date().toISOString(),
    workspace: path.basename(cfg.workspace),
    trial: o.trial,
    lever: o.lever.replace(/\s+/g, " ").trim().slice(0, 180),
    knobs: o.knobs ?? {},
    kernels,
    newKernels,
    families,
    outcome: o.outcome,
    result: result.slice(0, 260),
    ...(o.focus ? { focus: o.focus } : {}),
    ...(o.mechanism ? { mechanism: o.mechanism.replace(/\s+/g, " ").trim().slice(0, 260) } : {}),
    ...(now ? { held: { ...(now.sdk ? { sdk: now.sdk } : {}), env: relatedKnobs(now.env, Object.keys(o.knobs ?? {})) } } : {}),
  };
  appendClosedDoor(cfg, door);
  return door;
}

/* ------------------------------------------------------------------------------------------ */
/* matching                                                                                    */

const STOP = new Set([
  "the", "and", "for", "with", "from", "into", "that", "this", "one", "per", "all", "are", "was", "not", "only",
  "more", "less", "same", "than", "when", "via", "using", "use", "try", "test", "keep", "exact", "bitwise",
  "bit", "identical", "prefill", "decode", "kernel", "kernels", "step", "pass", "path", "mode", "zero", "spills",
  "champion", "trial", "variant", "change", "idea", "lever", "target", "faster", "speed", "gain", "cost", "time",
  "bytes", "reads", "loads", "stores", "size", "tile", "loop", "inner", "outer", "data", "memory", "global",
  "local", "shared", "single", "double", "half", "halving", "halves", "cutting", "cuts", "saves", "saving",
]);

/** Extract salient technical tokens (including `ng=1`, `gqa`, `flash2`, `q4_k`, `m128i`, `wy`, etc.). */
export function techTokens(text: string): Set<string> {
  const out = new Set<string>();
  const low = text.toLowerCase();
  for (const m of low.match(/\b[a-z]{1,6}=\d+\b/g) ?? []) out.add(m);
  for (const m of low.match(/[a-z][a-z0-9_]{1,30}/g) ?? []) {
    if (m.length < 3 && !/^(wy|ng|kt|kb|wg|kv|q8|q6|q5|q4|f16|d0|d3|c4)$/.test(m)) continue;
    if (STOP.has(m)) continue;
    out.add(m);
  }
  return out;
}

const knobPrefix = (k: string) => k.split("_")[0]?.toLowerCase() ?? "";

/** Rank closed doors that resemble a proposed trial, idea, or lead (informational; never a rejection). */
export function matchPriorAttempts(doors: ClosedDoor[], query: PriorQuery, opts: { max?: number; workspace?: string } = {}): PriorMatch[] {
  const qKnobs = Object.keys(query.knobs ?? {});
  const qKnobSet = new Set(qKnobs.map((k) => k.toLowerCase()));
  const qKnobPrefixes = new Set(qKnobs.map(knobPrefix).filter((p) => p.length >= 3));
  const qKernels = new Set([...(query.kernels ?? []), ...(query.newKernels ?? [])]);
  const qText = [query.lever ?? "", query.text ?? "", ...qKnobs, ...qKernels].join(" ");
  const qTokens = techTokens(qText);
  const qBuckets = new Set((query.families ?? []).map(familyBucket).filter((x): x is string => !!x));

  const hits: PriorMatch[] = [];
  for (const d of doors) {
    if (query.excludeTrial && d.trial === query.excludeTrial && (!query.excludeWorkspace || d.workspace === query.excludeWorkspace)) continue;
    let score = 0;
    const why: string[] = [];

    const dKnobs = Object.keys(d.knobs ?? {});
    const exactKnobs = dKnobs.filter((k) => qKnobSet.has(k.toLowerCase()) || qTokens.has(k.toLowerCase()));
    if (exactKnobs.length) {
      score += 6 * exactKnobs.length;
      why.push(`knob ${exactKnobs.slice(0, 2).join(",")}`);
    } else if (qKnobPrefixes.size) {
      const samePref = dKnobs.filter((k) => qKnobPrefixes.has(knobPrefix(k)));
      if (samePref.length) {
        score += 2;
        why.push(`related knob ${samePref[0]}`);
      }
    }

    const dKernels = [...new Set([...(d.kernels ?? []), ...(d.newKernels ?? [])])];
    const sharedKernels = dKernels.filter((k) => qKernels.has(k) || qTokens.has(k.toLowerCase()));
    if (sharedKernels.length) {
      score += 3 * Math.min(2, sharedKernels.length);
      why.push(`kernel ${sharedKernels.slice(0, 2).join(",")}`);
    }

    const dTokens = techTokens([d.lever, d.mechanism ?? "", ...dKnobs].join(" "));
    const sharedToks = [...qTokens].filter((t) => dTokens.has(t));
    // Strong specific markers like ng=1, gqa, flash2, wy, spec_ctx_max count extra.
    const strongToks = sharedToks.filter((t) => /=|\d|_/.test(t) || /^(gqa|workgroup|aliasing|shortlist|bank|dedup|chunk|recurrence|drafter|projector|split|combine|superblock|epilogue)$/.test(t));
    if (strongToks.length >= 2 || sharedToks.length >= 3) {
      score += strongToks.length * 1.5 + (sharedToks.length - strongToks.length) * 0.7;
      why.push(`similar: ${[...strongToks, ...sharedToks.filter((t) => !strongToks.includes(t))].slice(0, 4).join(", ")}`);
    } else if (sharedKernels.length && strongToks.length >= 1) {
      score += 1.5;
      why.push(`similar: ${strongToks[0]}`);
    }

    // Require either an exact knob match, or kernel + mechanism overlap, or strong multi-token mechanism overlap
    // (a bare kernel match alone without knob or mechanism similarity would spam every trial on the same hot kernel).
    const sameBucket = qBuckets.size === 0 || (d.families ?? []).some((f) => qBuckets.has(familyBucket(f) ?? ""));
    const strongEnough =
      exactKnobs.length > 0 ||
      (sharedKernels.length > 0 && (strongToks.length >= 1 || sharedToks.length >= 2)) ||
      (sameBucket && strongToks.length >= 2 && sharedToks.length >= 3) ||
      (sameBucket && sharedToks.length >= 4);

    if (strongEnough && score >= 4) hits.push({ door: d, score, why });
  }

  hits.sort((a, b) => {
    if (Math.abs(b.score - a.score) > 0.5) return b.score - a.score;
    const aLocal = a.door.workspace === opts.workspace ? 1 : 0;
    const bLocal = b.door.workspace === opts.workspace ? 1 : 0;
    if (bLocal !== aLocal) return bLocal - aLocal;
    return b.door.ts.localeCompare(a.door.ts);
  });
  return hits.slice(0, opts.max ?? 5);
}

/** Convenience wrapper: read workspace + sibling closed doors and return matching prior attempts. */
export function findPriorAttempts(cfg: Pick<LoomConfig, "workspace" | "stateDir" | "profile" | "closedDoors"> & Partial<Pick<LoomConfig, "venv">>, query: PriorQuery, max = 5): PriorMatch[] {
  if (!cfg.closedDoors.enabled) return [];
  const doors = readClosedDoors(cfg);
  if (!doors.length) return [];
  const families = query.families?.length ? query.families : inferFamilies(cfg, [...(query.kernels ?? []), ...(query.newKernels ?? [])], `${query.lever ?? ""} ${query.text ?? ""}`);
  const now = heldNow(cfg);
  return matchPriorAttempts(doors, { ...query, families }, { max, workspace: path.basename(cfg.workspace) }).map((m) => {
    const reopen = reopenReason(m.door, now);
    return reopen ? { ...m, reopen } : m;
  });
}

/** Informational block appended to `loom_try` submission/result output; empty string when none match. */
export function formatPriorAttempts(matches: PriorMatch[], heading = "Prior attempts (informational, not a rejection — check before investing further)"): string {
  if (!matches.length) return "";
  return [heading + ":", ...matches.map((m) => `  - ${formatClosedDoor(m.door)}${m.reopen ? ` [re-openable: ${m.reopen}]` : ""}`)].join("\n");
}

/** Compact closed-door lines for the current queue item's families (used in post-compaction resume and status). */
export function closedDoorsForQueueItem(
  cfg: Pick<LoomConfig, "workspace" | "stateDir" | "profile" | "closedDoors"> & Partial<Pick<LoomConfig, "venv">>,
  item: WorkItem | undefined,
  max = 6,
): string[] {
  if (!cfg.closedDoors.enabled) return [];
  const doors = readClosedDoors(cfg);
  if (!doors.length) return [];
  const ws = path.basename(cfg.workspace);
  const now = heldNow(cfg);
  const fmt = (d: ClosedDoor) => formatClosedDoor(d, now);
  const sortNewestLocal = (xs: ClosedDoor[]) =>
    [...xs].sort((a, b) => {
      const al = a.workspace === ws ? 1 : 0;
      const bl = b.workspace === ws ? 1 : 0;
      if (bl !== al) return bl - al;
      return b.ts.localeCompare(a.ts);
    });
  if (!item) return sortNewestLocal(doors.filter((d) => d.workspace === ws)).slice(0, Math.min(max, 5)).map(fmt);
  const text = [item.title, item.goal, item.detail, item.metric].filter(Boolean).join(" ");
  const fams = inferFamilies(cfg, [], text);
  const buckets = new Set(fams.map(familyBucket).filter((x): x is string => !!x));
  const famHits = doors.filter((d) => (d.families ?? []).some((f) => fams.includes(f) || buckets.has(familyBucket(f) ?? "")));
  // Also rank text matches to the queue item at the top within the matching family.
  const scored = matchPriorAttempts(famHits.length ? famHits : doors, { text, families: fams }, { max, workspace: ws });
  const chosen: ClosedDoor[] = scored.map((m) => m.door);
  for (const d of sortNewestLocal(famHits)) {
    if (chosen.length >= max) break;
    if (!chosen.some((x) => x.workspace === d.workspace && x.trial === d.trial)) chosen.push(d);
  }
  if (!chosen.length) {
    for (const d of sortNewestLocal(doors.filter((x) => x.workspace === ws)).slice(0, Math.min(max, 4))) chosen.push(d);
  }
  return chosen.map(fmt);
}

/* ------------------------------------------------------------------------------------------ */
/* seeding from existing ledgers                                                               */

function classifyHistoricalVerdict(verdict: string | undefined): "worse" | "noise" | "rejected" | undefined {
  const v = (verdict ?? "").trim().toLowerCase();
  if (!v) return undefined;
  if (v.startsWith("better") || v.startsWith("baseline") || v.startsWith("stack") || v.startsWith("inconclusive") || v.startsWith("superseded") || v.startsWith("awaiting") || v.startsWith("could not measure") || v.startsWith("failed")) {
    return undefined;
  }
  if (v === "worse" || v.startsWith("worse:")) return "worse";
  if (v === "noise" || v.startsWith("noise:")) return "noise";
  if (v.startsWith("rejected") || v.startsWith("fix not kept")) {
    // Skip transient infra rejections (e.g. ssh banner / RESOURCE_EXHAUSTED).
    if (/RESOURCE_EXHAUSTED|authorized persons only|ssh|connection/i.test(verdict ?? "")) return undefined;
    return "rejected";
  }
  return undefined;
}

/** Seed `.loom-distro/closed-doors.jsonl` from a workspace's existing ledger (`experiments.jsonl`). Idempotent. */
export function seedClosedDoorsFromLedger(
  cfg: Pick<LoomConfig, "workspace" | "stateDir" | "profile" | "closedDoors">,
  ledger: Ledger,
): { added: number; total: number } {
  const all = ledger.query({});
  const leverByVariant = new Map<string, LedgerEntry>();
  const leverByTrial = new Map<string, LedgerEntry>();
  for (const r of all) {
    if (r.kind !== "lever" || !r.evidence) continue;
    const parts = String(r.evidence).trim().split(/\s+/);
    if (parts.length >= 2 && /^t\d+$/.test(parts[0])) {
      if (r.source === "harness" || !leverByVariant.has(`${parts[0]}:${parts[1]}`)) leverByVariant.set(`${parts[0]}:${parts[1]}`, r);
      if (r.source === "harness" || !leverByTrial.has(parts[0])) leverByTrial.set(parts[0], r);
    }
  }
  const ws = path.basename(cfg.workspace);
  let added = 0;
  for (const r of all) {
    if (r.kind !== "variant" || !r.label || !/^t\d+$/.test(r.label)) continue;
    const outcome = classifyHistoricalVerdict(r.verdict);
    if (!outcome) continue;
    const lev = leverByVariant.get(`${r.label}:${r.id}`) ?? leverByTrial.get(r.label);
    const lever = String(lev?.lever || (r as any).lever || (r as any).mechanism || r.hypothesis || r.label).replace(/\s+/g, " ").trim().slice(0, 180);
    const reason = String(lev?.reason || r.verdict || outcome).replace(/\s+/g, " ").trim().slice(0, 260);
    const knobs: Record<string, string> = { ...((r as any).envDiff?.set ?? {}) };
    const kernels: string[] = Array.isArray((r as any).kernels) ? [...new Set<string>((r as any).kernels.map(String))] : [];
    const newKernels: string[] = Array.isArray((r as any).dispatched) ? [...new Set<string>((r as any).dispatched.map(String))] : [];
    const mechanism = typeof (r as any).mechanism === "string" ? (r as any).mechanism.replace(/\s+/g, " ").trim().slice(0, 260) : undefined;
    const families = inferFamilies(cfg, [...kernels, ...newKernels], `${lever} ${mechanism ?? ""} ${r.hypothesis ?? ""}`);
    const door: ClosedDoor = {
      ts: r.ts,
      workspace: ws,
      trial: r.label,
      lever,
      knobs,
      kernels,
      newKernels,
      families,
      outcome,
      result: reason,
      ...(typeof (r as any).focus === "string" ? { focus: (r as any).focus } : {}),
      ...(mechanism ? { mechanism } : {}),
    };
    if (appendClosedDoor(cfg, door)) added++;
  }
  return { added, total: readJsonl(closedDoorsFile(cfg)).length };
}
