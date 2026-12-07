/**
 * Option inventory: every loom-serve flag the workspace leaves at its default, and whether anyone has decided it does
 * not matter here. `loom-serve --help=all` lists the flags with their defaults; the flags the workspace sets are the
 * ones its configured commands (and the scripts they run, and `options.scan` files) name. Each unset flag wants a
 * recorded verdict (`loom-pi options verdict FLAG VERDICT why`), kept per hrx-loom version: a new SDK reopens them.
 * The inventory is a list to work through, never a gate.
 *
 * Borrowed from Hyperloom's option reviews (AMD-AGI/Hyperloom, MIT): a specialist of a session whose server it builds
 * records a verdict on every option the base launch leaves unset.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";

export const VERDICTS = ["candidate", "no_effect", "default_already", "changes_workload", "not_usable"] as const;
export type OptionVerdict = (typeof VERDICTS)[number];

export interface ServeFlag {
  flag: string;
  /** The default `--help=all` prints; undefined for a flag with no default (repeatable or required). */
  default?: string;
  help: string;
}

export interface VerdictRecord {
  verdict: OptionVerdict;
  why: string;
  sdk?: string;
  at: string;
}

/** Parse `loom-serve --help=all`: "# description" lines, then "--flag=default" or "# --flag=..." (no default). */
export function parseHelpAll(text: string): ServeFlag[] {
  const out: ServeFlag[] = [];
  let help: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const set = /^--([a-z][a-z0-9_]*)=(.*)$/.exec(line);
    const bare = /^# --([a-z][a-z0-9_]*)=\.\.\.$/.exec(line);
    if (set || bare) {
      const flag = (set ?? bare)![1];
      if (!out.some((f) => f.flag === flag)) out.push({ flag, ...(set ? { default: set[2] } : {}), help: help.join(" ") });
      help = [];
    } else if (/^#( |$)/.test(line) && !/^# (Flags in |=)/.test(line)) help.push(line.slice(2).trim());
    else help = [];
  }
  return out;
}

/** Flag names (`--name`) that appear in the given texts. */
export function flagsNamed(texts: string[]): Set<string> {
  const out = new Set<string>();
  for (const t of texts) for (const m of t.matchAll(/--([a-z][a-z0-9_]*)\b/g)) out.add(m[1]);
  return out;
}

/** The texts that say how the workspace runs loom-serve: its commands, the scripts they run, and `options.scan` files. */
export function workspaceTexts(cfg: Pick<LoomConfig, "workspace" | "commands" | "options">): string[] {
  const cmds = Object.values(cfg.commands ?? {}).flatMap((c) => (typeof c === "string" ? [c] : c && typeof c === "object" ? Object.values(c).filter((v): v is string => typeof v === "string") : []));
  const scripts = cmds.flatMap((c) => [...c.matchAll(/(?:^|\s)([^\s'"]+\.(?:py|sh|mjs))/g)].map((m) => m[1])).filter((s) => !s.includes("{"));
  const files = [...scripts, ...(cfg.options.scan ?? [])];
  const texts = [...cmds];
  for (const f of new Set(files)) {
    try {
      texts.push(fs.readFileSync(path.resolve(cfg.workspace, f), "utf-8"));
    } catch {
      // a missing script is doctor's to report
    }
  }
  return texts;
}

const verdictsFile = (stateDir: string) => path.join(stateDir, "options.json");

export function readVerdicts(stateDir: string): Record<string, VerdictRecord> {
  try {
    return JSON.parse(fs.readFileSync(verdictsFile(stateDir), "utf-8"));
  } catch {
    return {};
  }
}

export function recordVerdict(stateDir: string, flag: string, verdict: string, why: string, sdk: string | undefined, now = new Date()): VerdictRecord {
  if (!(VERDICTS as readonly string[]).includes(verdict)) throw new Error(`verdict must be one of ${VERDICTS.join(", ")}`);
  if (!why.trim()) throw new Error("say why (one line of evidence)");
  const all = readVerdicts(stateDir);
  const rec: VerdictRecord = { verdict: verdict as OptionVerdict, why: why.trim(), ...(sdk ? { sdk } : {}), at: now.toISOString() };
  all[flag] = rec;
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(verdictsFile(stateDir), `${JSON.stringify(all, null, 1)}\n`);
  return rec;
}

export interface InventoryRow {
  flag: ServeFlag;
  verdict?: VerdictRecord;
  /** The verdict was recorded under another hrx-loom version. */
  stale: boolean;
}

/** Flags the workspace leaves unset, each with its verdict (if any). Open rows (no current verdict) first. */
export function inventory(flags: ServeFlag[], setFlags: Set<string>, verdicts: Record<string, VerdictRecord>, sdk: string | undefined): InventoryRow[] {
  const rows = flags
    .filter((f) => !setFlags.has(f.flag))
    .map((flag) => {
      const verdict = verdicts[flag.flag];
      return { flag, verdict, stale: !!verdict && !!verdict.sdk && !!sdk && verdict.sdk !== sdk };
    });
  const open = (r: InventoryRow) => !r.verdict || r.stale;
  return [...rows.filter(open), ...rows.filter((r) => !open(r))];
}

export function formatInventory(rows: InventoryRow[], setCount: number): string {
  const open = rows.filter((r) => !r.verdict || r.stale);
  const lines = [`loom-serve flags left at their default: ${rows.length} (${setCount} set by the workspace); without a current verdict: ${open.length}`];
  for (const r of rows) {
    const def = r.flag.default === undefined ? "(no default)" : `=${r.flag.default}`;
    const v = r.verdict ? `${r.stale ? `stale (SDK ${r.verdict.sdk}) ` : ""}${r.verdict.verdict}: ${r.verdict.why}` : "OPEN";
    lines.push(`  --${r.flag.flag}${def}  ${v}${!r.verdict || r.stale ? `\n      ${r.flag.help.slice(0, 160)}` : ""}`);
  }
  if (open.length) lines.push(`record one: loom-pi options verdict FLAG ${VERDICTS.join("|")} "why"`);
  return lines.join("\n");
}

const helpCache = (stateDir: string, sdk: string | undefined) => path.join(stateDir, `options-help-${sdk ?? "unknown"}.txt`);

/** The flags of this SDK's loom-serve from the cache `loom-pi options` writes; undefined before it has run. */
export function cachedFlags(stateDir: string, sdk: string | undefined): ServeFlag[] | undefined {
  try {
    return parseHelpAll(fs.readFileSync(helpCache(stateDir, sdk), "utf-8"));
  } catch {
    return undefined;
  }
}

/** Cache this SDK's `loom-serve --help=all` (run with the workspace's venv on PATH) and return its flags. */
export function cacheHelp(stateDir: string, sdk: string | undefined, helpText: string): ServeFlag[] {
  const flags = parseHelpAll(helpText);
  if (!flags.length) throw new Error("loom-serve --help=all listed no flags");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(helpCache(stateDir, sdk), helpText);
  return flags;
}

/** One loom_status line while flags lack a current verdict; reads the cache only (never runs loom-serve). */
export function optionsStatusLine(cfg: Pick<LoomConfig, "workspace" | "stateDir" | "commands" | "options">, sdk: string | undefined): string | undefined {
  if (!cfg.options.enabled) return undefined;
  const flags = cachedFlags(cfg.stateDir, sdk);
  if (!flags) return "option inventory: not taken for this SDK yet (loom-pi options)";
  const open = inventory(flags, flagsNamed(workspaceTexts(cfg)), readVerdicts(cfg.stateDir), sdk).filter((r) => !r.verdict || r.stale);
  return open.length ? `option inventory: ${open.length} loom-serve flags left at their default have no verdict (loom-pi options)` : undefined;
}
