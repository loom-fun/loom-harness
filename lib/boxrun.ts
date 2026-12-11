/**
 * GPU work on a box through the box's own runner (`boxes[].safeRun`, e.g. qwen38dual's safe-run on dualrig), as an
 * ordinary harness job (docs/cost-analysis-2026-12.md; /tmp/costan/perf-review.md items 1 and 4).
 *
 * In the qwen38dual lanes the agents did this by hand: 415 of 1,023 jobs were wait jobs they wrote themselves, 3,126
 * ssh status checks, a GPU queue run in HANDOFF.md, and 367 GPU jobs failed within a minute on a script or path error.
 * scripts/box-run.mjs, started by job_start box: NAME, does it instead:
 *   1. preflight, without the GPU: the box is not halted, the scripts the command runs exist and parse (bash -n,
 *      py_compile);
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
  const checks = scripts.map((f) => {
    const q = sq(f);
    const parse = f.endsWith(".py") ? `python3 -m py_compile ${q}` : `bash -n ${q}`;
    return `{ test -f ${q} || { echo "preflight: missing ${f.replace(/["$`\\]/g, "")}"; exit 3; }; ${parse} || { echo "preflight: ${f.replace(/["$`\\]/g, "")} does not parse"; exit 4; }; }`;
  });
  return [`if [ -e ${sr.locks}/HALT ]; then echo "preflight: the box is halted:"; head -c 600 ${sr.locks}/HALT; exit 98; fi`, ...checks, `echo "preflight: ok"`].join("; ");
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
  if (rc === 3 || rc === 4) return "refused by the preflight (missing or broken script)";
  if (rc === 5) return "refused: its dry run failed";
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
