/**
 * Lever notes as the lanes' trial record. Since 11-30 lanes conclude levers with `loom_note kind:"lever"`, not loom_try,
 * so nothing reached closed-doors.jsonl (REJECTED.md was kept by hand) and the streak and diversify rules, which read
 * loom_try rows, never fired. 19% of rejects were re-tried, the same lever name was rejected twice, and @hc_fused_cdu_*
 * was re-tried after it was closed at 98.7% of its floor (round-3 review, 2026-12-10). From a lever note this derives:
 *
 * - its family: the kernels it names, reduced to stems (shape and variant tokens dropped), and its name's prefix;
 * - a closed door when rejected: the stage it died at, the effect with CI, HELD-FIXED / NEGATIVES / DISPROOF lines and
 *   the target's %-of-roof, in the same log loom_try trials use (closedDoors.file, read with closedDoors.share);
 * - the advice returned when a lever or idea is recorded or handed to the implementer: matching doors ("what
 *   differs?"), the roof check, and the streak and family rules. All soft (user decision 2026-11-30): advice in the tool
 *   result, never a refusal; a "new mechanism" paragraph answers the rules and is kept in the ledger.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type ClosedDoor, appendClosedDoor, heldNow, inferFamilies, readClosedDoors } from "./closeddoors.ts";
import type { LoomConfig } from "./config.ts";
import { hotSpots } from "./creativity.ts";
import type { Ledger, LedgerEntry } from "./ledger.ts";
import { readState } from "./state.ts";

/* ------------------------------------------------------------------------------------------ */
/* family                                                                                      */

/**
 * Shape and variant tokens: sizes (le16, m16, g4, 8w, 128t, 16x16, k2048, c64, v2), quant and number formats (q4k, f16,
 * bf16) and suffixes that name a build of a kernel rather than what it does. `q4reg` or `hcle4` are not parameters.
 */
const PARAM = /^(?:\d+[a-z]*|\d+x\d+|[a-z]{1,3}\d+[a-z]?\d*|bf16|fp16|fp32|f16|f32|iu8|i8|u8|xp|wmma|ulp)$/;

const tokensOf = (name: string) => name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** One brace group expanded: q4_s4_{gate,down}_0ulp -> q4_s4_gate_0ulp, q4_s4_down_0ulp (at most 4 names). */
function expandBraces(name: string): string[] {
  const m = /\{([^{}]*)\}/.exec(name);
  if (!m) return [name];
  const alts = m[1].split(",").slice(0, 4);
  return alts.flatMap((a) => expandBraces(name.slice(0, m.index) + a.trim() + name.slice(m.index + m[0].length))).slice(0, 4);
}

/**
 * A kernel's family stem: its first three tokens that are not shape or variant parameters (@hc_fused_cdu_le16 and
 * @q6_hc_fused_cdu_le4 are both hc_fused_cdu). With fewer than two such tokens the leading raw tokens are kept, so
 * @q4_s4_gate_0ulp_q4k is q4_s4_gate rather than a bare "gate".
 */
export function kernelStem(name: string): string | undefined {
  const raw = tokensOf(name.replace(/^@/, ""));
  if (!raw.length) return undefined;
  const plain = raw.filter((t) => !PARAM.test(t));
  return (plain.length >= 2 ? plain : raw).slice(0, 3).join("_");
}

/** Kernel names a text cites as @name (not lane@commit, not a bare hash). */
export function kernelMentions(text: string): string[] {
  const out: string[] = [];
  // Not lane@commit, and not a lane or author handle (@qwen-pflong): those continue with a hyphen.
  for (const m of text.matchAll(/(?<![\w-])@([A-Za-z_][A-Za-z0-9_]*(?:\{[^{}\s]*\}[A-Za-z0-9_]*)*)(?![\w-])/g)) {
    if (/^[0-9a-f]{7,40}$/i.test(m[1])) continue;
    out.push(...expandBraces(m[1]));
  }
  return out;
}

/** The first two non-parameter tokens of a lever's name (hc_down_ss_m16_g4_8w -> hc_down). */
export function leverPrefix(lever: string): string {
  const raw = tokensOf(lever.replace(/@/g, " "));
  const plain = raw.filter((t) => !PARAM.test(t) && t.length >= 2);
  return (plain.length ? plain : raw).slice(0, 2).join("_");
}

export interface LeverFamily {
  /** Kernel stems: those named in the lever first, then up to three cited in its text (at most four). */
  stems: string[];
  prefix: string;
}

export function leverFamily(lever: string, text = ""): LeverFamily {
  const stems: string[] = [];
  const add = (names: string[], max: number) => {
    let n = 0;
    for (const k of names) {
      const s = kernelStem(k);
      if (!s || stems.includes(s)) continue;
      if (n++ >= max || stems.length >= 4) break;
      stems.push(s);
    }
  };
  add(kernelMentions(lever), 4);
  add(kernelMentions(text), 3);
  return { stems, prefix: leverPrefix(lever) };
}

/** Stored family keys: `@stem` per kernel and `lever:prefix`. */
export const familyKeys = (f: LeverFamily): string[] => [...f.stems.map((s) => `@${s}`), ...(f.prefix ? [`lever:${f.prefix}`] : [])];

/** The keys that define membership: the kernel stems, or the lever prefix when no kernel is named. */
const primaryKeys = (f: LeverFamily): string[] => (f.stems.length ? f.stems.map((s) => `@${s}`) : f.prefix ? [`lever:${f.prefix}`] : []);

function familyFromKeys(keys: string[] | undefined): LeverFamily | undefined {
  if (!keys?.length) return undefined;
  return { stems: keys.filter((k) => k.startsWith("@")).map((k) => k.slice(1)), prefix: keys.find((k) => k.startsWith("lever:"))?.slice(6) ?? "" };
}

/**
 * Two stems are one family when equal. (A two-token stem matching every longer one, @flash_next against every
 * flash_next_* kernel, flagged unrelated levers on the qwen4 ledger; stems already drop the variant tokens.)
 */
export function stemsMatch(a: string, b: string): boolean {
  return a === b;
}

const normLever = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/**
 * Why two levers are in one family, or undefined: the same lever name; a shared kernel stem; or, when neither names a
 * kernel, the same lever prefix.
 */
export function sameFamily(a: { lever?: string; family: LeverFamily }, b: { lever?: string; family: LeverFamily }): string | undefined {
  if (a.lever && b.lever && normLever(a.lever) === normLever(b.lever)) return "same lever name";
  for (const x of a.family.stems) for (const y of b.family.stems) if (stemsMatch(x, y)) return `same kernel family @${x.length <= y.length ? x : y}`;
  if (!a.family.stems.length && !b.family.stems.length && a.family.prefix && a.family.prefix === b.family.prefix) return `same lever prefix ${a.family.prefix}`;
  return undefined;
}

const doorFamily = (d: ClosedDoor): LeverFamily => familyFromKeys(d.familyKeys) ?? leverFamily(d.lever, `${d.mechanism ?? ""} ${d.result} ${[...(d.kernels ?? []), ...(d.newKernels ?? [])].map((k) => `@${k}`).join(" ")}`);

/* ------------------------------------------------------------------------------------------ */
/* source class                                                                                */

export const SOURCE_CLASSES = ["spec-decode", "reference", "algorithmic", "kernel", "other"] as const;
export type SourceClass = (typeof SOURCE_CLASSES)[number];

/**
 * Where a lever's idea comes from. Algorithmic, speculative-decode and reference-port levers won 60% of the time (+10
 * to +40%), generic kernel micro-optimisations 31% (+1.5 to +3%) (round-3 review): the streak rule asks to switch class.
 */
export function sourceClass(name: string, text = "", f?: LeverFamily): SourceClass {
  // A lever on a named kernel is a kernel micro-opt unless its name says otherwise (its text cites kernels of every kind).
  const t = f?.stems.length ? name : `${name} ${text}`;
  if (/\b(draft\w*|mtp|dflash\d*|specul\w*|spec[-_ ]?dec\w*|accept\w*|eagle|medusa|probation|min_?prob\w*)\b/i.test(t)) return "spec-decode";
  if (/\b(port(ed|ing)?|reference|upstream|llama\.?cpp|gufo|lucebox|vllm|sglang|paper|arxiv)\b/i.test(t)) return "reference";
  if (/\b(schedul\w*|micro-?batch\w*|batch(ing|ed)?|cohort|prefix[- ]cach\w*|pipelin\w*|overlap\w*|split[- ]runtime|rout(er|ing) policy|algorithm\w*|async\w*|concurren\w*|evict\w*)\b/i.test(t)) return "algorithmic";
  if (f?.stems.length || /\b(occupancy|occ|vgpr|lds|wmma|tile|unroll|prefetch|fus(e|ed|ion)|coalesc\w*|kernel|launch(es)?)\b/i.test(t)) return "kernel";
  return "other";
}

/* ------------------------------------------------------------------------------------------ */
/* parsing a note                                                                              */

/** The stage a rejected lever died at, from its text ("KILLED at microbench rung (d)", "rejected at 3-pair ABBA"). */
export function parseStage(text: string): string | undefined {
  // "at <stage>", where the stage may hold a short "(d)" but stops at a longer parenthesis, a colon or a sentence end.
  const at = /\b(?:killed|closed|rejected|died|stopped|dropped|failed)\b[^.;]{0,40}?\bat\s+((?:[^.;:,()[\]]|\([^()]{1,3}\))+)/i.exec(text);
  if (at && at[1].trim().length >= 3) return at[1].trim().replace(/\s+/g, " ").slice(0, 40).trim();
  if (/\brung\s*\(?([a-e])\)?/i.test(text) || /\bmicro-?bench/i.test(text)) {
    if (!/\b(abba|paired|e2e|end[- ]to[- ]end|a\/b)\b/i.test(text)) return "microbench";
  }
  if (/\b(abba\w*|paired|e2e|end[- ]to[- ]end|a\/b)\b/i.test(text)) return "e2e A/B";
  if (/\b(parity|asan|gate)\b[^.;]{0,30}\b(fail\w*|mismatch\w*)/i.test(text)) return "gate";
  if (/\b(build|compile)\b[^.;]{0,30}\bfail/i.test(text)) return "build";
  if (/\b(before (any )?gpu|before building|design)\b/i.test(text)) return "design";
  return undefined;
}

/** The first signed percent in a text, with the CI that follows it when given: "-8.38% CI [-9.1%, -7.6%]". */
export function parseEffect(text: string): string | undefined {
  const m = /([+\-−]\d+(?:\.\d+)?%)(?:[^[\]%]{0,30}?(\[\s*[+\-−]?\d+(?:\.\d+)?%?\s*,\s*[+\-−]?\d+(?:\.\d+)?%?\s*\]))?/.exec(text);
  if (!m) return undefined;
  return `${m[1].replace("−", "-")}${m[2] ? ` CI ${m[2].replace(/\s+/g, "")}` : ""}`;
}

/** A labelled line of the note: HELD-FIXED, NEGATIVES or DISPROOF (Hyperloom's lesson turn). */
export function labelled(text: string, label: "HELD-FIXED" | "NEGATIVES" | "DISPROOF"): string | undefined {
  const re = new RegExp(`(?:^|\\n)\\s*${label.replace("-", "[- ]?")}\\s*:\\s*([^\\n]+)`, "i");
  const m = re.exec(text);
  return m ? m[1].trim().slice(0, 260) : undefined;
}

/** A keep's end-to-end gain: the recorded gainPct, else the first "+X%" in its reason (capped at 100; heuristic). */
export function gainOf(e: Pick<LedgerEntry, "gainPct" | "reason">): number | undefined {
  if (typeof e.gainPct === "number") return e.gainPct;
  const m = /\+(\d+(?:\.\d+)?)\s*%/.exec(e.reason ?? "");
  return m ? Math.min(100, Number(m[1])) : undefined;
}

/* ------------------------------------------------------------------------------------------ */
/* roof                                                                                        */

/** Kernel stems a ceiling note covers: its target's identifiers and any @kernel it cites. */
function ceilingStems(n: LedgerEntry): string[] {
  const target = n.target ?? "";
  const ids = [...(target.match(/[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+|\{[^{}]*\})+[A-Za-z0-9_]*/g) ?? [])].flatMap(expandBraces);
  return [...new Set([...ids, ...kernelMentions(target)].map((k) => kernelStem(k)).filter((s): s is string => !!s))];
}

export interface Roof {
  stem: string;
  pct: number;
  from: string;
}

/**
 * The target's current %-of-roof: the newest measured ceiling (loom_note kind ceiling) of the same kernel family, else
 * the champion's latest profile family that holds it. Undefined when neither knows it.
 */
export function roofFor(ledger: Ledger, f: LeverFamily, champion?: string): Roof | undefined {
  if (!f.stems.length) return undefined;
  for (const n of ledger.notes(["ceiling"])) {
    if (n.ceilingPct === undefined) continue;
    for (const s of ceilingStems(n)) {
      const hit = f.stems.find((x) => stemsMatch(x, s));
      if (hit) return { stem: hit, pct: n.ceilingPct, from: `ceiling note ${n.id}` };
    }
  }
  for (const fam of hotSpots(ledger, champion)) {
    if (fam.bwPct === undefined) continue;
    const hit = f.stems.find((x) => fam.kernels.some((k) => { const s = kernelStem(k); return !!s && stemsMatch(x, s); }));
    if (hit) return { stem: hit, pct: fam.bwPct, from: `profile family ${fam.name}` };
  }
  return undefined;
}

/* ------------------------------------------------------------------------------------------ */
/* doors from notes                                                                            */

type DoorCfg = Pick<LoomConfig, "workspace" | "stateDir" | "profile" | "closedDoors"> & Partial<Pick<LoomConfig, "venv">>;

const oneLine = (s: string, n: number) => s.replace(/\s+/g, " ").trim().slice(0, n);

/** A closed door from a rejected lever note (or a REJECTED.md section). */
export function doorFromNote(
  cfg: DoorCfg,
  o: { trial: string; lever: string; text: string; ts: string; stage?: string; roofPct?: number; mechanism?: string; from?: ClosedDoor["from"] },
): ClosedDoor {
  const f = leverFamily(o.lever, o.text);
  const effect = parseEffect(o.text);
  const kernels = [...new Set([...kernelMentions(o.lever), ...kernelMentions(o.text)])].slice(0, 6);
  const now = heldNow(cfg);
  const heldFixed = labelled(o.text, "HELD-FIXED");
  const negatives = labelled(o.text, "NEGATIVES");
  const disproof = labelled(o.text, "DISPROOF");
  const stage = o.stage ?? parseStage(o.text);
  return {
    ts: o.ts,
    workspace: path.basename(cfg.workspace),
    trial: o.trial,
    lever: oneLine(o.lever, 180),
    knobs: {},
    kernels,
    newKernels: [],
    families: inferFamilies(cfg, kernels, `${o.lever} ${o.text}`),
    outcome: /\b(noise|flat|within (the )?noise|below (the )?mde)\b/i.test(o.text) ? "noise" : "rejected",
    result: oneLine(o.text, 260),
    ...(o.mechanism ? { mechanism: oneLine(o.mechanism, 260) } : {}),
    ...(now ? { held: { ...(now.sdk ? { sdk: now.sdk } : {}), env: {} } } : {}),
    from: o.from ?? "note",
    familyKeys: familyKeys(f),
    ...(stage ? { stage } : {}),
    ...(effect ? { effect } : {}),
    ...(o.roofPct !== undefined ? { roofPct: o.roofPct } : {}),
    ...(heldFixed ? { heldFixed } : {}),
    ...(negatives ? { negatives } : {}),
    ...(disproof ? { disproof } : {}),
  };
}

/**
 * Append a lever note's door unless this workspace already has a note door for the same lever name: checkpoints ask for
 * every lever conclusion again, and one door per lever is enough to be found.
 */
export function appendNoteDoor(cfg: DoorCfg, door: ClosedDoor): boolean {
  const dup = readClosedDoors(cfg).some((d) => d.workspace === door.workspace && d.from === door.from && normLever(d.lever) === normLever(door.lever));
  return dup ? false : appendClosedDoor(cfg, door);
}

/** A door as the advice quotes it: what, where it died, the effect, the roof, and the labelled lines. */
export function formatDoor(d: ClosedDoor): string {
  const bits = [d.stage ? `died at ${d.stage}` : "", d.effect ?? "", d.roofPct !== undefined ? `roof ${d.roofPct}%` : ""].filter(Boolean).join(", ");
  const lines = [`[${d.workspace} ${d.trial} ${d.ts.slice(0, 10)}] ${d.lever}${bits ? ` (${bits})` : ""}: ${oneLine(d.result, 200)}`];
  if (d.heldFixed) lines.push(`    HELD-FIXED: ${d.heldFixed}`);
  if (d.negatives) lines.push(`    NEGATIVES: ${d.negatives}`);
  if (d.disproof) lines.push(`    DISPROOF: ${d.disproof}`);
  return lines.join("\n");
}

/** Closed doors (own log plus share) in a lever's family, newest first. */
export function familyDoors(cfg: DoorCfg, q: { lever?: string; family: LeverFamily; excludeTrial?: string }, max = 3): Array<{ door: ClosedDoor; why: string }> {
  const out: Array<{ door: ClosedDoor; why: string }> = [];
  for (const d of [...readClosedDoors(cfg)].sort((a, b) => b.ts.localeCompare(a.ts))) {
    if (q.excludeTrial && d.trial === q.excludeTrial) continue;
    const why = sameFamily(q, { lever: d.lever, family: doorFamily(d) });
    if (why) out.push({ door: d, why });
    if (out.length >= max) break;
  }
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* streak and family rules                                                                     */

/** The lane's own lever conclusions, newest row per lever name, oldest first. */
export function leverRows(ledger: Ledger): LedgerEntry[] {
  const last = new Map<string, LedgerEntry>();
  for (const e of ledger.read()) if (e.kind === "lever" && e.lever && e.source !== "harness") last.set(normLever(e.lever), e);
  return [...last.values()].sort((a, b) => a.ts.localeCompare(b.ts));
}

const rowFamily = (e: LedgerEntry): LeverFamily => familyFromKeys(e.family) ?? leverFamily(e.lever ?? "", e.reason ?? "");
const rowClass = (e: LedgerEntry): string => e.sourceClass ?? sourceClass(e.lever ?? "", e.reason ?? "", rowFamily(e));

export interface RuleState {
  /** Non-keeps in a row at the end of the lane's lever record (open levers neither extend nor end it). */
  streak: { count: number; classes: string[]; keys: string[]; levers: string[] };
  /** Families with at least familyRejects rejects in the window (own log plus share). */
  hot: Array<{ key: string; count: number; levers: string[] }>;
}

export function ruleState(cfg: DoorCfg & Pick<LoomConfig, "leverRules">, ledger: Ledger, now = Date.now()): RuleState {
  const run: LedgerEntry[] = [];
  const rows = leverRows(ledger);
  for (let i = rows.length - 1; i >= 0; i--) {
    const o = rows[i].outcome ?? "open";
    if (o === "kept") break;
    if (o === "open") continue;
    run.unshift(rows[i]);
  }
  const streak = {
    count: run.length,
    classes: [...new Set(run.map(rowClass))],
    keys: [...new Set(run.flatMap((e) => primaryKeys(rowFamily(e))))],
    levers: run.map((e) => e.lever!),
  };
  const hot: RuleState["hot"] = [];
  const { familyRejects, familyWindowH } = cfg.leverRules;
  if (familyRejects > 0) {
    const since = now - familyWindowH * 3_600_000;
    const byKey = new Map<string, string[]>();
    for (const d of readClosedDoors(cfg)) {
      if (Date.parse(d.ts) < since) continue;
      for (const k of primaryKeys(doorFamily(d))) byKey.set(k, [...(byKey.get(k) ?? []), d.lever]);
    }
    for (const [key, levers] of byKey) if (levers.length >= familyRejects) hot.push({ key, count: levers.length, levers });
    hot.sort((a, b) => b.count - a.count);
  }
  return { streak, hot };
}

/** Rule text for a lever in the given family and class, or undefined when no rule asks it to change. */
function ruleNudge(cfg: Pick<LoomConfig, "leverRules">, s: RuleState, f: LeverFamily, cls: SourceClass): string[] {
  const out: string[] = [];
  const keys = primaryKeys(f);
  const W = cfg.leverRules.streak;
  if (W > 0 && s.streak.count >= W) {
    const sameClass = s.streak.classes.includes(cls);
    const sameFam = keys.length > 0 && keys.some((k) => s.streak.keys.some((x) => keyMatch(k, x)));
    if (sameClass && (sameFam || !keys.length)) out.push(`Streak rule: ${s.streak.count} non-keeps in a row in this lane (${s.streak.levers.slice(-4).join(", ")}; class ${s.streak.classes.join("/")}). The next lever should come from a different family or source class (algorithmic, reference port, spec-decode vs kernel micro-opt).`);
  }
  for (const h of s.hot) {
    if (keys.some((k) => keyMatch(k, h.key))) out.push(`Family rule: ${h.count} rejects in ${h.key} within ${cfg.leverRules.familyWindowH} h (${h.levers.slice(0, 4).join(", ")}). Leave this family or say what new mechanism changes the outcome.`);
  }
  return out;
}

function keyMatch(a: string, b: string): boolean {
  if (a === b) return true;
  return a.startsWith("@") && b.startsWith("@") && stemsMatch(a.slice(1), b.slice(1));
}

/* ------------------------------------------------------------------------------------------ */
/* the advice                                                                                  */

type AdviceCfg = DoorCfg & Pick<LoomConfig, "leverRules">;

export interface LeverInput {
  lever?: string;
  text: string;
  /** An idea's target (a kernel or family). */
  target?: string;
  outcome?: "kept" | "rejected" | "inconclusive" | "open";
  source?: SourceClass;
  mechanism?: string;
  roofPct?: number;
  stage?: string;
}

export interface LeverAnalysis {
  family: LeverFamily;
  sourceClass: SourceClass;
  roof?: Roof;
  /** Fields recorded on the ledger row. */
  fields: Pick<LedgerEntry, "family" | "sourceClass" | "roofPct" | "mechanism" | "stage">;
}

export function analyseLever(cfg: Pick<LoomConfig, "stateDir">, ledger: Ledger, p: LeverInput): LeverAnalysis {
  const name = p.lever ?? p.target ?? "";
  const family = leverFamily(p.target && !p.lever ? `@${p.target.replace(/^@/, "")}` : name, `${p.lever && p.target ? `@${p.target.replace(/^@/, "")} ` : ""}${p.text}`);
  const cls = p.source ?? sourceClass(name, p.text, family);
  const roof = p.roofPct !== undefined && family.stems.length ? { stem: family.stems[0], pct: p.roofPct, from: "cited in the note" } : roofFor(ledger, family, readState(cfg.stateDir).champion?.label);
  const stage = p.outcome === "rejected" ? (p.stage ?? parseStage(p.text)) : p.stage;
  return {
    family,
    sourceClass: cls,
    roof,
    fields: {
      family: familyKeys(family),
      sourceClass: cls,
      ...(roof ? { roofPct: roof.pct } : {}),
      ...(p.mechanism ? { mechanism: oneLine(p.mechanism, 1200) } : {}),
      ...(stage ? { stage } : {}),
    },
  };
}

/**
 * The advice for a lever or idea. A proposal (an open lever, an idea, an implementer brief) gets the matching doors, the
 * roof check and the rules; a concluded non-keep gets the matching doors and any rule it has just put in force. `a` is
 * computed before the row is recorded and its door appended, so a lever never matches itself.
 */
export function leverAdvice(cfg: AdviceCfg, ledger: Ledger, p: LeverInput, a: LeverAnalysis, o: { proposal: boolean; now?: number; excludeTrial?: string; unknownRoof?: boolean }): string[] {
  const out: string[] = [];
  if (p.outcome === "kept") return out;
  if (cfg.closedDoors.notes) {
    const doors = familyDoors(cfg, { lever: p.lever, family: a.family, excludeTrial: o.excludeTrial });
    if (doors.length) {
      out.push(`Closed doors in this family (${doors[0].why}):`, ...doors.map((d) => formatDoor(d.door).replace(/^/gm, "  ")));
      if (o.proposal || p.outcome !== "rejected") out.push(p.mechanism ? "Recorded with your account of what differs." : "What differs this time? Say it in loom_note (mechanism) before building; this is advice, not a refusal.");
    }
  }
  const bar = cfg.leverRules.roofHeadroomPct;
  if (o.proposal && bar > 0 && a.family.stems.length) {
    if (a.roof && 100 - a.roof.pct < bar) out.push(`Roof: @${a.roof.stem} is at ${a.roof.pct}% of its ceiling (${a.roof.from}): ${Math.max(0, 100 - a.roof.pct).toFixed(0)}% headroom, under the ${bar}% bar. Say what this lever changes that the roof does not bound (fewer bytes, another unit), or pick a target with headroom.`);
    else if (!a.roof && o.unknownRoof !== false) out.push(`Roof: no %-of-roof figure for @${a.family.stems[0]}; cite it (roofPct) or measure it (loom_note kind ceiling) before building.`);
  }
  const s = ruleState(cfg, ledger, o.now);
  if (o.proposal) {
    const nudges = ruleNudge(cfg, s, a.family, a.sourceClass);
    if (nudges.length) out.push(...nudges, p.mechanism ? "Your new-mechanism paragraph is recorded in the ledger." : "To go ahead anyway, record a one-paragraph new-mechanism justification (loom_note kind lever, outcome open, mechanism); it is kept in the ledger.");
  }
  return out;
}

/** After a concluded non-keep is recorded: the rules it has just put in force for the next lever. */
export function rulesNowInForce(cfg: AdviceCfg, ledger: Ledger, a: LeverAnalysis, now?: number): string[] {
  const s = ruleState(cfg, ledger, now);
  const out: string[] = [];
  const W = cfg.leverRules.streak;
  if (W > 0 && s.streak.count >= W) out.push(`Streak rule in force: ${s.streak.count} non-keeps in a row (${s.streak.levers.slice(-4).join(", ")}). Make the next lever a different family or source class (algorithmic, reference port, spec-decode vs kernel micro-opt), or record a new-mechanism paragraph with it.`);
  for (const h of s.hot) if (primaryKeys(a.family).some((k) => keyMatch(k, h.key))) out.push(`Family rule in force: ${h.count} rejects in ${h.key} within ${cfg.leverRules.familyWindowH} h. Leave it, or record what new mechanism changes the outcome.`);
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* health: champion-curve AUC                                                                  */

export interface LeverHealth {
  kept: number;
  concluded: number;
  streak: number;
  /** Mean cumulative kept gain over the window, percent (the area under the champion curve divided by the window). */
  auc: number;
  windowH: number;
  keepsInWindow: number;
  /** Keeps in the window with no gain figure (counted as zero). */
  unsized: number;
}

/**
 * The lane's lever health. The champion curve is the cumulative end-to-end gain of its keeps (gainPct, else the first
 * "+X%" in the reason, a rough figure); its area over the last windowH hours divided by the window is high when gains
 * came early and stayed, and zero for a lane with no keep in the window.
 */
export function leverHealth(ledger: Ledger, windowH: number, now = Date.now()): LeverHealth {
  const rows = leverRows(ledger);
  const concluded = rows.filter((e) => e.outcome && e.outcome !== "open");
  let streak = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const o = rows[i].outcome ?? "open";
    if (o === "kept") break;
    if (o !== "open") streak++;
  }
  const start = now - windowH * 3_600_000;
  const keeps = concluded.filter((e) => e.outcome === "kept" && Date.parse(e.ts) >= start && Date.parse(e.ts) <= now);
  let area = 0;
  let unsized = 0;
  for (const k of keeps) {
    const g = gainOf(k);
    if (g === undefined) unsized++;
    else area += g * (now - Date.parse(k.ts));
  }
  return { kept: concluded.filter((e) => e.outcome === "kept").length, concluded: concluded.length, streak, auc: windowH > 0 ? area / (windowH * 3_600_000) : 0, windowH, keepsInWindow: keeps.length, unsized };
}

export function formatLeverHealth(h: LeverHealth): string {
  return `levers (notes): ${h.kept} kept of ${h.concluded} concluded, non-keep streak ${h.streak}; champion-curve AUC ${h.auc.toFixed(2)}% over ${h.windowH} h (${h.keepsInWindow} keeps${h.unsized ? `, ${h.unsized} without a gain figure` : ""})`;
}

/* ------------------------------------------------------------------------------------------ */
/* seeding                                                                                     */

/** Doors from a workspace's past rejected lever notes (idempotent: trial = note:<id>). */
export function seedDoorsFromLeverNotes(cfg: DoorCfg, ledger: Ledger): number {
  let added = 0;
  for (const e of ledger.read()) {
    if (e.kind !== "lever" || e.outcome !== "rejected" || e.source === "harness" || !e.lever) continue;
    const door = doorFromNote(cfg, { trial: `note:${e.id}`, lever: e.lever, text: e.reason ?? "", ts: e.ts, stage: e.stage, roofPct: e.roofPct, mechanism: e.mechanism });
    if (appendNoteDoor(cfg, door)) added++;
  }
  return added;
}

const unmark = (s: string) => s.replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim();

/**
 * Doors from a hand-kept REJECTED.md: one per `##` or `###` section; the heading is the lever, the body the result
 * (idempotent: trial = rejected-md:<hash of the heading>). A date in the heading dates the door.
 */
export function seedDoorsFromRejectedMd(cfg: DoorCfg, file: string): number {
  const text = fs.readFileSync(file, "utf-8");
  let added = 0;
  const parts = text.split(/^(?=#{2,3} )/m).filter((p) => /^#{2,3} /.test(p));
  for (const part of parts) {
    const [head, ...body] = part.split("\n");
    const heading = unmark(head.replace(/^#{2,3}\s+/, ""));
    const d = /(\d{4}-\d{2}-\d{2})(?:\s+(\d{2}:\d{2}))?/.exec(heading);
    const ts = d ? `${d[1]}T${d[2] ?? "00:00"}:00.000Z` : new Date(fs.statSync(file).mtimeMs).toISOString();
    // Without the date and the [Project] [lane]: tags, which would otherwise be every lever's prefix.
    const lever = heading.replace(/^\d{4}-\d{2}-\d{2}(\s+\d{2}:\d{2})?(\s+[A-Z]{2,4})?\s*[—–-]\s*/, "").replace(/^(\[[^\]]*\]\s*)+:?\s*/, "");
    const bodyText = body.join("\n");
    const door = doorFromNote(cfg, {
      trial: `rejected-md:${createHash("sha1").update(heading).digest("hex").slice(0, 10)}`,
      lever,
      text: `${unmark(bodyText)}\n${bodyText.split("\n").map((l) => unmark(l).replace(/^[-*]\s+/, "")).filter((l) => /^(HELD[- ]?FIXED|NEGATIVES|DISPROOF)\s*:/i.test(l)).join("\n")}`,
      ts,
      from: "rejected-md",
    });
    if (appendClosedDoor(cfg, door)) added++;
  }
  return added;
}
