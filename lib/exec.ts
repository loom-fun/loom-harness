/**
 * Process execution behind one injectable seam.
 *
 * Every lib module that runs something takes a `Runner`, so tests substitute a
 * fake and never touch the GPU. As a second line of defence, when
 * `LOOM_DISTRO_TEST` is set the default runner refuses to spawn anything that
 * names a GPU or compiler binary: a test that forgot to inject a fake fails
 * loudly instead of disturbing a benchmark running on the same machine.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { shouldAutoCapExec, wrapMemoryCap } from "./memcap.ts";
import { TAG_VAR, killTagged, newTag, tagValue, taggedPids } from "./proctag.ts";

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface RunOpts {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  input?: string;
  signal?: AbortSignal;
  /** Cap on captured stdout/stderr, each. Output past it is dropped from the front. */
  maxBuffer?: number;
  /** Reap any surviving descendants carrying this command's process tag when the child exits (catches orphan servers). */
  reapOnExit?: boolean;
  /** Per-command Linux memory cap (systemd-run --user --scope, default "24G" for shells/workloads; false/0 disables). */
  memoryMax?: number | string | false;
}

export type Runner = (cmd: string, args: string[], opts?: RunOpts) => Promise<RunResult>;

const GPU_WORDS = /\b(loom-serve|llama-server|llama-bench|llama-cli|loom-compile|loom-test|loom-run|rocprof\w*|vllm)\b/;

/** The first `name` on PATH, or undefined. */
function onPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (dir && fs.existsSync(`${dir}/${name}`)) return `${dir}/${name}`;
  }
  return undefined;
}

/**
 * Why the default runner would refuse this command in test mode, if it would.
 * `claude` and `pi` (paid API calls) are refused unless the first one on PATH is a test shim in LOOM_DISTRO_FAKE_BIN.
 */
export function refusedUnderTest(cmd: string, args: string[]): string | undefined {
  if (!process.env.LOOM_DISTRO_TEST) return undefined;
  const bin = cmd.split("/").pop();
  if (bin === "claude" || bin === "pi") {
    const resolved = cmd.includes("/") ? cmd : onPath(bin);
    const fake = process.env.LOOM_DISTRO_FAKE_BIN;
    if (!fake || !resolved || !resolved.startsWith(`${fake}/`)) return `LOOM_DISTRO_TEST: refusing to run the real ${bin} CLI (put a shim named ${bin} first on PATH and set LOOM_DISTRO_FAKE_BIN)`;
  }
  const hit = GPU_WORDS.exec([cmd, ...args].join(" "));
  return hit ? `LOOM_DISTRO_TEST: refusing to run ${hit[1]} (tests must inject a fake Runner)` : undefined;
}

export const defaultRunner: Runner = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    const refusal = refusedUnderTest(cmd, args);
    if (refusal) return reject(new Error(refusal));
    const max = opts.maxBuffer ?? 8 * 1024 * 1024;
    // A command with a timeout, abort signal, or reapOnExit carries a tag (lib/proctag.ts): timeout/abort/exit also
    // stops what it started in a new session (e.g. a gate_sc loom-serve that outlived its parent).
    const env = { ...process.env, ...opts.env } as Record<string, string | undefined>;
    const tag = opts.timeoutMs || opts.signal || opts.reapOnExit ? newTag(path.basename(cmd)) : undefined;
    const cap = shouldAutoCapExec(cmd, opts) ? wrapMemoryCap(cmd, args, { memoryMax: opts.memoryMax }) : { cmd, args, capped: false };
    const child = spawn(cap.cmd, cap.args, {
      cwd: opts.cwd,
      env: (tag ? { ...env, [TAG_VAR]: tagValue(env, tag) } : env) as NodeJS.ProcessEnv,
      stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      signal: opts.signal,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const clip = (s: string) => (s.length > max ? s.slice(s.length - max) : s);
    child.stdout!.on("data", (d) => (stdout = clip(stdout + d)));
    child.stderr!.on("data", (d) => (stderr = clip(stderr + d)));
    const onAbort = () => {
      if (tag) void killTagged(tag).catch(() => {});
    };
    if (opts.signal) opts.signal.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
    };
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
          setTimeout(() => child.kill("SIGKILL"), 5000).unref();
          void killTagged(tag).catch(() => {});
        }, opts.timeoutMs)
      : undefined;
    child.on("error", (e) => {
      cleanup();
      if (!settled) {
        settled = true;
        reject(e);
      }
    });
    // If reapOnExit is set and an orphan in a new session survived child exit (even holding stdout/stderr open),
    // reap it on "exit" so the orphan neither survives nor hangs "close".
    let reaping: Promise<unknown> | undefined;
    child.on("exit", () => {
      if (opts.reapOnExit && tag && taggedPids(tag).length) {
        reaping = killTagged(tag).catch(() => {});
      }
    });
    child.on("close", (code) => {
      cleanup();
      const finish = () => {
        if (!settled) {
          settled = true;
          resolve({ code, stdout, stderr, timedOut });
        }
      };
      if (reaping) void reaping.finally(finish);
      else if (opts.reapOnExit && tag && taggedPids(tag).length) void killTagged(tag).catch(() => {}).finally(finish);
      else finish();
    });
    if (opts.input !== undefined) {
      // A child that exits without reading all its input closes the pipe: that is its failure to report, not ours.
      child.stdin!.on("error", () => {});
      child.stdin!.end(opts.input);
    }
  });

/** Last JSON object in `text`, looking at lines of the form `{...}` or `PREFIX: {...}`. */
export function lastJson(text: string): Record<string, unknown> | undefined {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const at = lines[i].indexOf("{");
    if (at < 0) continue;
    try {
      const v = JSON.parse(lines[i].slice(at));
      if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      // not a JSON line
    }
  }
  return undefined;
}

/** Keep the tail of a log for a tool result: at most `maxChars`, cut at a line boundary. */
/**
 * The head (where a cause usually is: the first error or traceback) and the tail (the last lines) of a long output.
 * A finish stage's failure kept only its tail, and t103's card-evidence cause was among 1214 omitted characters.
 */
export function headTailText(text: string, head: number, tail: number): string {
  if (text.length <= head + tail + 40) return text;
  const h = text.slice(0, head);
  const cutH = h.lastIndexOf("\n") > head / 2 ? h.slice(0, h.lastIndexOf("\n")) : h;
  const t = text.slice(text.length - tail);
  const nl = t.indexOf("\n");
  const cutT = nl >= 0 && nl < tail / 2 ? t.slice(nl + 1) : t;
  return `${cutH}\n[... ${text.length - cutH.length - cutT.length} chars omitted]\n${cutT}`;
}

export function tailText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.slice(text.length - maxChars);
  const nl = cut.indexOf("\n");
  return `[... ${text.length - maxChars} chars omitted]\n${nl >= 0 ? cut.slice(nl + 1) : cut}`;
}
