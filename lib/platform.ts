/**
 * The few things that differ between Linux and Windows: how a command template is run, how processes are listed
 * and stopped, and where memory comes from. Everything else in the harness is portable.
 *
 * On Windows, templates run in Git Bash, found by path and never as a bare `bash`, which can be WSL's
 * System32\bash.exe. Processes are listed with PowerShell's Win32_Process (names lose their .exe), and a process is
 * stopped with `taskkill /T` on its own pid, so only its own tree goes.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Runner } from "./exec.ts";

export const isWindows = (platform = process.platform) => platform === "win32";

/** Git Bash on Windows: LOOM_BASH, else the usual install locations. */
export function gitBash(env: NodeJS.ProcessEnv = process.env, exists = fs.existsSync): string {
  const cands = [
    env.LOOM_BASH,
    "C:\\Program Files\\Git\\bin\\bash.exe",
    env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"),
    env.ProgramFiles && path.win32.join(env.ProgramFiles, "Git", "bin", "bash.exe"),
  ].filter((c): c is string => !!c);
  const found = cands.find((c) => exists(c));
  if (!found) throw new Error("Git Bash not found: install Git for Windows or set LOOM_BASH to its bash.exe");
  return found;
}

/** The system Python for the harness's own helpers (symbol index): `python` on Windows, `python3` elsewhere. */
export const systemPython = (platform = process.platform) => (isWindows(platform) ? "python" : "python3");

/**
 * Environment every command template gets. On Windows, Python's UTF-8 mode: Loom's tooling is written on Linux and
 * opens files without an encoding, which on Windows means cp1252 (an em dash written as byte 0x97 breaks a later
 * UTF-8 read; found building Inkling on the lab machine).
 */
export const commandEnv = (platform = process.platform): Record<string, string> => (isWindows(platform) ? { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" } : {});

/**
 * The configured SDK first for a local command: LOOM_VENV (scripts/loom/loomserve.py serves from it) and its bin dir
 * ahead of the inherited PATH (loom-compile, loom-serve), prepended when the command starts. Without it a local build
 * and serve took whatever was on PATH (hrx-loom 0.2 while the config said 0.3; 2026-11-25).
 */
export function venvEnv(venv: string | undefined, platform = process.platform, inherited = process.env.PATH ?? ""): Record<string, string> {
  if (!venv) return {};
  const bin = isWindows(platform) ? `${venv}\\Scripts` : `${venv}/bin`;
  const sep = isWindows(platform) ? ";" : ":";
  return { LOOM_VENV: venv, PATH: inherited ? `${bin}${sep}${inherited}` : bin };
}

/**
 * Put the configured venv first in this process's own environment (the agent's shell commands inherit it), once:
 * LOOM_VENV set, and its bin prepended to PATH only if it is not already first (a reload runs this again).
 */
export function applyVenvToProcess(venv: string | undefined, env: NodeJS.ProcessEnv = process.env, platform = process.platform): void {
  if (!venv || !fs.existsSync(venv)) return;
  const want = venvEnv(venv, platform, "");
  const sep = isWindows(platform) ? ";" : ":";
  env.LOOM_VENV = venv;
  const parts = (env.PATH ?? "").split(sep).filter((p) => p && p !== want.PATH);
  env.PATH = [want.PATH, ...parts].join(sep);
}

/** The environment of a command the harness runs on this machine: commandEnv plus the configured venv first. */
export const localEnv = (cfg: { venv?: string }, platform = process.platform): Record<string, string> => ({ ...commandEnv(platform), ...venvEnv(cfg.venv, platform) });

/** How to run a shell command line (command templates, git archive | tar). */
export function shell(cmd: string, platform = process.platform): [string, string[]] {
  return isWindows(platform) ? [gitBash(), ["-c", cmd]] : ["bash", ["-lc", cmd]];
}

const PS_LIST =
  "Get-CimInstance Win32_Process | ForEach-Object { $age = if ($_.CreationDate) { [int]((Get-Date) - $_.CreationDate).TotalSeconds } else { 0 }; '{0} {1} {2} {3} {4}' -f $_.ProcessId, $_.ParentProcessId, $age, ($_.Name -replace '\\.exe$',''), $_.CommandLine }";

/** `pid ppid etimes comm args` lines, from ps on Linux and Win32_Process on Windows. */
export async function processTable(run: Runner, platform = process.platform): Promise<string> {
  if (isWindows(platform)) {
    const r = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", PS_LIST], { timeoutMs: 30_000 });
    return r.stdout;
  }
  const r = await run("ps", ["-eo", "pid=,ppid=,etimes=,comm=,args="]);
  return r.stdout;
}

/** Stop one process and its children. Never by name. */
export async function stopPid(run: Runner, pid: number, platform = process.platform): Promise<void> {
  if (isWindows(platform)) await run("taskkill", ["/PID", String(pid), "/T", "/F"]);
  else await run("kill", ["-TERM", String(pid)]);
}

/** Available memory in bytes: /proc/meminfo on Linux, Win32_OperatingSystem on Windows. */
export async function memAvailable(run: Runner, platform = process.platform): Promise<number | undefined> {
  if (isWindows(platform)) {
    const r = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory"], { timeoutMs: 30_000 });
    const kb = Number(r.stdout.trim());
    return Number.isFinite(kb) && kb > 0 ? kb * 1024 : undefined;
  }
  try {
    const m = /MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync("/proc/meminfo", "utf-8"));
    return m ? Number(m[1]) * 1024 : undefined;
  } catch {
    return undefined;
  }
}
