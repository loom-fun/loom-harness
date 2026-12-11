/**
 * GPU work on a box through the box's own runner (`boxes[].safeRun`, e.g. qwen38dual's safe-run on dualrig), as an
 * ordinary harness job (docs/cost-analysis-2026-12.md; /tmp/costan/perf-review.md items 1 and 4).
 *
 * In the qwen38dual lanes the agents did this by hand: 415 of 1,023 jobs were wait jobs they wrote themselves, 3,126
 * ssh status checks, a GPU queue run in HANDOFF.md, and 367 GPU jobs failed within a minute on a script or path error.
 * scripts/box-run.mjs, started by job_start box: NAME, does it instead:
 *   1. preflight, without the GPU: the box is not halted, the scripts the command runs exist and parse (bash -n,
 *      py_compile); with boxRun.deepPreflight also cd targets, interpreters, sourced files, scripts a shell script
 *      names, and a python script's arguments (deepPreflightScript);
 *   2. the box's queue: the harness's GPU lock for the box (lib/gpulock.ts; priorities, `loom-pi gpu status BOX`),
 *      shared by every workspace whose locks.root is the same;
 *   3. a detached run (bg), then wait until it ends, reconnecting when ssh drops;
 *   4. on a halt, a fault report (the HALT text, the kernel's GPU lines, the command) and an incident event; with
 *      denyOnFault, the script is added to DENY so it cannot halt the box again. Clearing the halt stays a person's
 *      call (`loom-pi gpu halt-clear BOX`).
 * The job's end wakes the agent with the run's tail and exit code; no agent-written waits or polls.
 */

import type { BoxConfig } from "./config.ts";

export interface BoxRunRequest {
  tag: string;
  cmd: string;
  priority: "release" | "trial" | "quality" | "replay" | "other";
  /** safe-run -d (e.g. r9700, igpu, both); omitted: the runner's default. */
  device?: string;
  /** safe-run -t, seconds. */
  timeoutS?: number;
  /** safe-run -m, e.g. 140G. */
  memMax?: string;
  who: string;
  /** Run the command with safeRun.dryRunEnv first (CPU only, no queue); stop if it fails. */
  dryRun?: boolean;
  /** Result files on the box (globs) to read when the run ends: a table of them closes the job's output. */
  results?: string[];
  /** Regex for the rows of that table. */
  keys?: string;
  /** The lever this run measures (the name a loom_note kind lever uses), for box-runs.jsonl (lib/boxruns.ts). */
  lever?: string;
  /** What the run is: screen, gate, guard, profile, release, fill or other (default). */
  stage?: string;
  /** The job's meta file (job_start): its phases are stamped there as they happen. */
  jobMeta?: string;
  /** The job's log, for the record. */
  log?: string;
  /** Background fill (lib/boxfill.ts): queued behind every other waiter. */
  fill?: boolean;
  /** A short paired perf screen to run first (boxRun.screen; lib/screen.ts): it can only reject. */
  screen?: { cmd: string; timeoutS?: number };
}

export const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The ssh argv for a remote shell command. */
export const sshArgv = (box: Pick<BoxConfig, "sshBin" | "sshArgs" | "host">, remote: string): [string, string[]] => [box.sshBin, [...box.sshArgs, box.host, remote]];

/** A run tag safe for the box runner's job files: the workspace tag, the job name and a short nonce. */
export const runTag = (ws: string, name: string, nonce: string) => `${ws}-${name}-${nonce}`.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 100);

/** The scripts a command runs (bash X.sh, ./X.sh, python3 X.py ...), to check before it reaches the GPU. */
export function scriptsOf(cmd: string): string[] {
  const out = new Set<string>();
  for (const stage of cmd.split(/\s*(?:&&|\|\||;|\|)\s*/)) {
    const toks = stage.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < toks.length && (/^\w+=/.test(toks[i]) || ["env", "nohup", "time", "timeout", "exec"].includes(toks[i]) || (toks[i - 1] === "timeout" && /^\d/.test(toks[i])))) i++;
    const first = toks[i];
    if (!first) continue;
    if (/^(?:bash|sh|python3?|python3?\.\d+)$/.test(first.split("/").pop()!)) {
      const arg = toks.slice(i + 1).find((t) => !t.startsWith("-"));
      if (arg && /\.(?:sh|py)$/.test(arg)) out.add(arg);
    } else if (/\.(?:sh|py)$/.test(first)) out.add(first);
  }
  return [...out];
}

/**
 * The preflight, one remote shell line: refuse when the box is halted (exit 98, the HALT text), when a script is
 * missing (exit 3) or does not parse (exit 4). No GPU, no lock.
 */
export function preflightScript(sr: NonNullable<BoxConfig["safeRun"]>, scripts: string[]): string {
  return [`if [ -e ${sr.locks}/HALT ]; then echo "preflight: the box is halted:"; head -c 600 ${sr.locks}/HALT; exit 98; fi`, ...scriptChecks(scripts), `echo "preflight: ok"`].join("; ");
}

/** The script checks alone (a box without its own runner has no HALT file): missing exits 3, does not parse 4. */
export function scriptChecks(scripts: string[]): string[] {
  return scripts.map((f) => {
    const q = sq(f);
    const parse = f.endsWith(".py") ? `python3 -m py_compile ${q}` : `bash -n ${q}`;
    return `{ test -f ${q} || { echo "preflight: missing ${f.replace(/["$`\\]/g, "")}"; exit 3; }; ${parse} || { echo "preflight: ${f.replace(/["$`\\]/g, "")} does not parse"; exit 4; }; }`;
  });
}

/**
 * One thing the deep preflight checks, in command order: a cd target (relative paths after it resolve there), an
 * interpreter or program given by path, a sourced file, a script (exists, parses; a shell script's literal absolute
 * paths to other scripts exist and parse), and a python script's arguments (argparse, with --help appended).
 */
export type PreflightStep =
  | { kind: "cd"; path?: string }
  | { kind: "exe"; path: string }
  | { kind: "source"; path: string }
  | { kind: "script"; path: string }
  | { kind: "args"; interp: string; path: string; argv: string[] };

const PREFIX = ["env", "nohup", "time", "exec", "command", "stdbuf"];
const isInterp = (t: string) => /^(?:bash|sh|python3?|python3?\.\d+)$/.test(t.split("/").pop()!);
const isPython = (t: string) => /^python/.test(t.split("/").pop()!);
/** A word whose value is known without running anything (no expansion but a leading ~/). */
const isStatic = (t: string) => !/[$`*?[\]{}]/.test(t) && !/[<>]/.test(t);

/** Shell words of one simple command: whitespace-split, honoring single and double quotes (no expansion). */
export function shellWords(stage: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q: string | undefined;
  let any = false;
  for (const ch of stage) {
    if (q) {
      if (ch === q) q = undefined;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      q = ch;
      any = true;
    } else if (/\s/.test(ch)) {
      if (cur || any) out.push(cur);
      cur = "";
      any = false;
    } else cur += ch;
  }
  if (cur || any) out.push(cur);
  return out;
}

/** What the deep preflight checks for a command (see PreflightStep); dynamic paths ($VAR, globs) are skipped. */
export function preflightSteps(cmd: string): PreflightStep[] {
  const out: PreflightStep[] = [];
  let cwdKnown = true;
  const rel = (p: string) => !p.startsWith("/") && !p.startsWith("~/");
  const ok = (p: string) => isStatic(p) && (cwdKnown || !rel(p));
  for (const stage of cmd.split(/\s*(?:&&|\|\||;|\|)\s*/)) {
    if (/\$\(|`/.test(stage)) {
      if (/^\s*cd\b/.test(stage)) cwdKnown = false;
      continue;
    }
    const toks = shellWords(stage.trim());
    let i = 0;
    while (i < toks.length) {
      const t = toks[i];
      if (/^\w+=/.test(t) || PREFIX.includes(t)) i++;
      else if (t === "timeout" || t === "nice" || t === "taskset") {
        i++;
        while (i < toks.length && (toks[i].startsWith("-") || /^[\d.,smhd-]+$/.test(toks[i]))) i++;
      } else break;
    }
    const first = toks[i];
    if (!first) continue;
    if (first === "cd") {
      const d = toks[i + 1];
      if (d && isStatic(d) && (cwdKnown || !rel(d))) {
        out.push({ kind: "cd", path: d });
        cwdKnown = true;
      } else {
        out.push({ kind: "cd" });
        cwdKnown = false;
      }
      continue;
    }
    if (first === "source" || first === ".") {
      if (toks[i + 1] && ok(toks[i + 1])) out.push({ kind: "source", path: toks[i + 1] });
      continue;
    }
    if (isInterp(first)) {
      if (first.includes("/") && ok(first)) out.push({ kind: "exe", path: first });
      // python -m module, -c code: no script file.
      const rest = toks.slice(i + 1);
      const j = rest.findIndex((t) => !t.startsWith("-") || t === "-m" || t === "-c");
      if (j < 0 || rest[j] === "-m" || rest[j] === "-c") continue;
      const script = rest[j];
      if (!/\.(?:sh|py)$/.test(script) || !ok(script)) continue;
      out.push({ kind: "script", path: script });
      const argv = rest.slice(j + 1);
      if (isPython(first) && script.endsWith(".py") && argv.every(isStatic) && (!first.includes("/") || ok(first))) out.push({ kind: "args", interp: first, path: script, argv });
      continue;
    }
    if (/\.(?:sh|py)$/.test(first)) {
      if (ok(first)) out.push({ kind: "script", path: first });
    } else if (first.includes("/") && ok(first)) out.push({ kind: "exe", path: first });
  }
  return out;
}

/** A path for the remote shell: quoted, with a leading ~/ left to expand. */
const qp = (p: string) => (p.startsWith("~/") ? `~/${sq(p.slice(2))}` : sq(p));
const shown = (p: string) => p.replace(/["$`\\]/g, "");
const PY = (interp?: string) => (interp && isPython(interp) ? qp(interp) : "python3");

/**
 * The deep preflight (boxRun.deepPreflight), one remote shell line, no GPU and no lock: refuse when the box is halted
 * (98), a cd target, interpreter, sourced file or script is missing (3), a script or a script it names does not parse
 * (4), or a python script rejects its arguments or cannot import (6). The argument check runs the script with --help
 * appended, GPUs hidden and a 60 s cap, only when it uses argparse: argparse checks choices and types of the options
 * before it reaches --help, so `invalid choice: 'code'` fails here instead of after 80 min in the queue (neon C2).
 * Unclear outcomes (a timeout, another exit code) are reported and do not refuse.
 */
export function deepPreflightScript(sr: NonNullable<BoxConfig["safeRun"]>, cmd: string, opts: { argCheck?: boolean } = {}): string {
  const lines = [`if [ -e ${sr.locks}/HALT ]; then echo "preflight: the box is halted:"; head -c 600 ${sr.locks}/HALT; exit 98; fi`];
  let interp: string | undefined;
  for (const s of preflightSteps(cmd)) {
    if (s.kind === "cd") {
      if (s.path) lines.push(`cd ${qp(s.path)} 2>/dev/null || { echo "preflight: cd target missing: ${shown(s.path)}"; exit 3; }`);
    } else if (s.kind === "exe") {
      interp = s.path;
      lines.push(`[ -x ${qp(s.path)} ] || { echo "preflight: missing or not executable: ${shown(s.path)}"; exit 3; }`);
    } else if (s.kind === "source") lines.push(`[ -f ${qp(s.path)} ] || { echo "preflight: missing (sourced): ${shown(s.path)}"; exit 3; }`);
    else if (s.kind === "script") {
      const q = qp(s.path);
      const parse = s.path.endsWith(".py") ? `${PY(interp)} -m py_compile ${q}` : `bash -n ${q}`;
      lines.push(`{ test -f ${q} || { echo "preflight: missing ${shown(s.path)}"; exit 3; }; ${parse} || { echo "preflight: ${shown(s.path)} does not parse"; exit 4; }; }`);
      // A shell script's literal absolute (or ~/) paths to scripts: exist, and the python ones compile.
      if (s.path.endsWith(".sh"))
        lines.push(
          `grep -v '^[[:space:]]*#' ${q} | grep -oE '(^|[[:space:]="(])(/|~/)[A-Za-z0-9_./+-]+\.(py|sh)([[:space:]"'"'"');]|$)' | sed -E 's/^[[:space:]="(]//; s/[[:space:]"'"'"');]$//' | sort -u | while read -r f; do g="\${f/#\~/$HOME}"; [ -f "$g" ] || { echo "preflight: ${shown(s.path)} runs $f, which is missing"; exit 3; }; case "$g" in *.py) python3 -m py_compile "$g" || { echo "preflight: $f (run by ${shown(s.path)}) does not parse"; exit 4; };; *.sh) bash -n "$g" || { echo "preflight: $f (run by ${shown(s.path)}) does not parse"; exit 4; };; esac; done || exit $?`,
        );
    } else if (s.kind === "args" && opts.argCheck !== false) {
      const q = qp(s.path);
      const run = [qp(s.interp), q, ...s.argv.map(sq), "--help"].join(" ");
      lines.push(
        `if grep -q argparse ${q}; then o=$(env ROCR_VISIBLE_DEVICES=-1 HIP_VISIBLE_DEVICES=-1 CUDA_VISIBLE_DEVICES= timeout 60 ${run} 2>&1 >/dev/null); rc=$?; if [ $rc -eq 2 ] || printf %s "$o" | grep -qE '^(ModuleNotFoundError|ImportError|SyntaxError)'; then printf '%s\n' "$o" | tail -6; echo "preflight: ${shown(s.path)} rejects its arguments or cannot import (exit $rc)"; exit 6; elif [ $rc -ne 0 ]; then echo "preflight: argument check of ${shown(s.path)} unclear (exit $rc); going on"; fi; fi`,
      );
    }
  }
  lines.push(`echo "preflight: ok"`);
  return lines.join("; ");
}

/** The detached start: `bg TAG [-d DEV] [-t S] [-m MEM] -- bash -c CMD`. */
export function startScript(sr: NonNullable<BoxConfig["safeRun"]>, r: BoxRunRequest): string {
  const opts = [...(r.device ? ["-d", r.device] : []), ...(r.timeoutS ? ["-t", String(Math.round(r.timeoutS))] : []), ...(r.memMax ? ["-m", r.memMax] : [])];
  return [sr.bg, sq(r.tag), ...opts.map(sq), "--", "bash", "-c", sq(r.cmd)].join(" ");
}

export const waitScript = (sr: NonNullable<BoxConfig["safeRun"]>, tag: string, maxS: number) => `${sr.wait} ${sq(tag)} ${maxS}`;

/** The fault report's remote part: the HALT text and the kernel's GPU lines of the last hour. */
export const faultScript = (sr: NonNullable<BoxConfig["safeRun"]>) =>
  `echo "== HALT"; cat ${sr.locks}/HALT 2>/dev/null | head -c 2000; echo; echo "== kernel (amdgpu, last hour)"; journalctl -k --since "-1h" --no-pager 2>/dev/null | grep -E "amdgpu|oom|Out of memory" | tail -25`;

/** A DENY line for a script that halted the box: its path, regex-escaped, with when and why as a comment above. */
export function denyLines(script: string, tag: string, when: Date): string {
  const re = script.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `# ${when.toISOString().slice(0, 16)} denied by the harness: run ${tag} halted the box\n${re}\n`;
}

export const denyAppendScript = (sr: NonNullable<BoxConfig["safeRun"]>, lines: string) => `printf %s ${sq(lines)} >> ${sr.locks}/DENY`;

/** What an exit code of the box runner means, for the job's last line. */
export function describeExit(rc: number): string {
  if (rc === 0) return "done";
  if (rc === 99) return "HALTED the box (all GPU work stops until a person clears it: loom-pi gpu halt-clear)";
  if (rc === 98) return "refused: the box is halted";
  if (rc === 95) return "refused by the box's DENY list";
  if (rc === 96) return "refused: foreign GPU processes on the box";
  if (rc === 97) return "refused: the box is short of memory, disk or too hot";
  if (rc === 3 || rc === 4) return "refused by the preflight (missing or broken script, path or interpreter)";
  if (rc === 6) return "refused by the preflight (the script rejects its arguments or cannot import)";
  if (rc === 5) return "refused: its dry run failed";
  if (rc === 8) return "rejected by the screen (it only rejects; nothing was kept)";
  if (rc === 7) return "refused: this lane already has boxRun.maxQueuedPerLane runs queued for the box";
  if (rc === 124 || rc === 137) return "timed out";
  return `failed (exit ${rc})`;
}

/**
 * The dry run: the command with the box's dry-run variable, GPUs hidden from ROCm and HIP (a script that ignores the
 * variable fails instead of reaching a GPU outside the runner), capped at 5 minutes. Exit 5 when it fails.
 */
export const dryRunScript = (sr: NonNullable<BoxConfig["safeRun"]>, cmd: string) =>
  `env ${sr.dryRunEnv} ROCR_VISIBLE_DEVICES=-1 HIP_VISIBLE_DEVICES=-1 timeout 300 bash -c ${sq(cmd)} 2>&1 | tail -15; rc=\${PIPESTATUS[0]}; [ $rc -eq 0 ] && echo "dry run: ok" || { echo "dry run: failed (exit $rc)"; exit 5; }`;
