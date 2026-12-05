/**
 * Per-workspace escaped-bug registry (Prevention Part 5 / quality_audit_20261130/GENERALIZE.md).
 * Self-contained, directly importable by both loom-distro and loom-lite.
 *
 * Stored at `<workspace>/escaped-bugs.json`. Every escaped bug gets a structured entry naming its bug class,
 * root cause, the check that should have caught it, and the new check added so no bug class escapes twice.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type BugClass =
  | "ordering-and-races"
  | "oob-and-tail-rows"
  | "numerics-non-exact"
  | "state-leak"
  | "config-and-packaging"
  | "harness-bug"
  | "contaminated-measurement"
  | "context-dependent";

export interface EscapedBug {
  id: string;
  date: string;
  class: BugClass;
  commit?: string;
  summary: string;
  rootCause: string;
  missedBy: string;
  checkAdded: string;
  status: "mitigated" | "open";
}

export const REGISTRY_FILE = "escaped-bugs.json";

/** Seed entries from quality_audit_20261130/GENERALIZE.md (2026-11-26..30 fleet incidents). */
export const SEED_ESCAPED_BUGS: EscapedBug[] = [
  {
    id: "eb-20261130-0060501-race",
    date: "2026-11-30",
    class: "ordering-and-races",
    commit: "0060501",
    summary: "attn_post sconv_stat <-> sconv_commit race in command.concurrent caused 32k history/timing divergence",
    rootCause: "Both launches sat in one scf.if child of command.concurrent without command.serial, racing on %arena",
    missedBy: "Single-request fresh golden & self-consistency gate (timing hid the race)",
    checkAdded: "lib/conclint.ts (K0 static RAW/WAR + multi-launch child lint) + lib/determinism.ts (serial-diff/dirty/pc0)",
    status: "mitigated",
  },
  {
    id: "eb-20261130-t21-oob",
    date: "2026-11-30",
    class: "oob-and-tail-rows",
    commit: "cb01c8c",
    summary: "T21 g_ink_ctrl_apply_pre padded rows clobbered row tokens-1 at non-multiple tile lengths",
    rootCause: "Unguarded clamped store wrote padded tile rows onto the last valid row",
    missedBy: "Power-of-two / aligned prompt shapes without poisoned tail buffers",
    checkAdded: "PROPOSAL.md K2/K4 poisoned buffers + non-multiple boundary sweep (t=66/80)",
    status: "mitigated",
  },
  {
    id: "eb-20261130-n1-1ulp",
    date: "2026-11-30",
    class: "numerics-non-exact",
    summary: "N1 1-ULP divergence from zero-filled V paired with P=0 in WMMA attention",
    rootCause: "WMMA rounding depended on masked V entries even when P=0",
    missedBy: "F16 output-only check with zero-filled masked operands",
    checkAdded: "PROPOSAL.md K1 f32 accumulator parity + K3 non-zero/NaN masked-operand invariance",
    status: "mitigated",
  },
  {
    id: "eb-20261130-max-tokens",
    date: "2026-11-30",
    class: "config-and-packaging",
    summary: "Default max_tokens=4096 in model.json broke agent compaction requests omitting max_tokens",
    rootCause: "Packaged default truncated long completions for clients not specifying max_tokens",
    missedBy: "Short-prompt smoke tests that always passed explicit max_tokens",
    checkAdded: "Schema & real-client smoke test without explicit max_tokens before release",
    status: "mitigated",
  },
  {
    id: "eb-20261130-rebase-noop",
    date: "2026-11-30",
    class: "harness-bug",
    commit: "9de74c5",
    summary: "Auto-rebase dropped shared-base (38cf448) and sibling working-tree edits on failed in-flight trials (t110, t118)",
    rootCause: "rebaseOntoChampion diffed failed trial against champion base instead of its own head and ignored sibling deps",
    missedBy: "Async trial tests only covered single-commit independent working-tree edits",
    checkAdded: "3b2871c + 9de74c5 head-attributed rebase + lib/canary.ts daily harness canaries",
    status: "mitigated",
  },
  {
    id: "eb-20261130-confirm-rule",
    date: "2026-11-30",
    class: "harness-bug",
    commit: "8dea6db",
    summary: "Confirm rule rejected Inkling t129 (+13.16% then +11.81%) as a measurement artifact",
    rootCause: "Relative 10% ratio |a-b|/a penalized double-digit same-sign wins only 1.35pp apart",
    missedBy: "Unit test only checked +20%/+20% and +20%/+4%",
    checkAdded: "8dea6db confirmCheck max(2pp, 25% of smaller) or CI overlap + lib/canary.ts +15% win canary",
    status: "mitigated",
  },
  {
    id: "eb-20261130-oom-101gb",
    date: "2026-11-30",
    class: "harness-bug",
    commit: "fe7e6f0",
    summary: "Runaway loom-check hit 101 GB RSS -> global OOM killed Neon-Inkling tmux scope (7.5h lost)",
    rootCause: "Local jobs ran uncapped inside the shared tmux user scope with oom_score_adj=0",
    missedBy: "Optional memMaxGiB was unset by default",
    checkAdded: "fe7e6f0 lib/memcap.ts systemd-run --user --scope MemoryMax=24G MemorySwapMax=0 oom_score_adj=1000",
    status: "mitigated",
  },
  {
    id: "eb-20261130-contamination",
    date: "2026-11-30",
    class: "contaminated-measurement",
    commit: "b2a42b9",
    summary: "Subagent work and lapsed short locks overlapped live timed runs on rig3",
    rootCause: "Locks were laptop-only without box-local enforcement or before/after health checks",
    missedBy: "Single-point start preflight without box flock or post-run clock/proc audit",
    checkAdded: "b2a42b9 lib/boxhealth.ts before/after health check + opt-in box-side gpuFlock",
    status: "mitigated",
  },
];

export const registryPath = (workspace: string) => path.join(workspace, REGISTRY_FILE);

/** Read `<workspace>/escaped-bugs.json` (returns [] if absent). */
export function readEscapedBugs(workspace: string): EscapedBug[] {
  const f = registryPath(workspace);
  if (!fs.existsSync(f)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(f, "utf-8"));
    return Array.isArray(raw) ? raw : Array.isArray(raw?.bugs) ? raw.bugs : [];
  } catch {
    return [];
  }
}

/** Write `<workspace>/escaped-bugs.json` atomically. */
export function writeEscapedBugs(workspace: string, bugs: EscapedBug[]): void {
  const f = registryPath(workspace);
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ schema: "loom-escaped-bugs/1", bugs }, null, 2) + "\n");
  fs.renameSync(tmp, f);
}

/** Append or update one escaped bug entry by `id` in `<workspace>/escaped-bugs.json`. */
export function recordEscapedBug(workspace: string, bug: EscapedBug): EscapedBug[] {
  const list = readEscapedBugs(workspace);
  const idx = list.findIndex((b) => b.id === bug.id);
  if (idx >= 0) list[idx] = bug;
  else list.push(bug);
  writeEscapedBugs(workspace, list);
  return list;
}

/** Seed `<workspace>/escaped-bugs.json` with missing entries from `SEED_ESCAPED_BUGS` (idempotent). */
export function seedEscapedBugs(workspace: string, entries: EscapedBug[] = SEED_ESCAPED_BUGS): { added: number; total: number } {
  const list = readEscapedBugs(workspace);
  const have = new Set(list.map((b) => b.id));
  let added = 0;
  for (const e of entries) {
    if (!have.has(e.id)) {
      list.push(e);
      have.add(e.id);
      added++;
    }
  }
  if (added > 0 || !fs.existsSync(registryPath(workspace))) writeEscapedBugs(workspace, list);
  return { added, total: list.length };
}

/** Format compact status/doctor summary lines for escaped bugs (highlights any `open` entries). */
export function formatEscapedBugs(bugs: EscapedBug[]): string[] {
  if (!bugs.length) return [];
  const open = bugs.filter((b) => b.status === "open");
  const lines = [`escaped-bug registry: ${bugs.length} recorded (${open.length} open, ${bugs.length - open.length} mitigated)`];
  for (const b of open.slice(0, 5)) {
    lines.push(`  OPEN [${b.class}] ${b.id}: ${b.summary} (check needed: ${b.checkAdded})`);
  }
  return lines;
}
