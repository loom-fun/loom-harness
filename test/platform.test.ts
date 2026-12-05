// The platform layer: Git Bash on Windows (never WSL's bash), process tables from ps and from Win32_Process,
// stopping by pid, and memory. Windows paths are exercised with an injected runner, so this runs anywhere.
//
//   node --test test/platform.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Runner } from "../lib/exec.ts";
import { listProcs } from "../lib/gpu.ts";
import { gitBash, memAvailable, processTable, shell, stopPid } from "../lib/platform.ts";

const recorder = (stdout = "") => {
  const calls: string[][] = [];
  const run: Runner = async (cmd, args) => (calls.push([cmd, ...args]), { code: 0, stdout, stderr: "", timedOut: false });
  return { run, calls };
};

test("Linux runs templates with bash -lc", () => {
  assert.deepEqual(shell("echo hi", "linux"), ["bash", ["-lc", "echo hi"]]);
});

test("Git Bash is found by path; a bare bash (possibly WSL) is never used", () => {
  const exists = (p: string) => p === "C:\\Users\\user\\AppData\\Local\\Programs\\Git\\bin\\bash.exe";
  assert.equal(gitBash({ LOCALAPPDATA: "C:\\Users\\user\\AppData\\Local" }, exists), "C:\\Users\\user\\AppData\\Local\\Programs\\Git\\bin\\bash.exe");
  assert.equal(gitBash({ LOOM_BASH: "D:\\git\\bash.exe" }, (p) => p === "D:\\git\\bash.exe"), "D:\\git\\bash.exe");
  assert.throws(() => gitBash({}, () => false), /Git Bash not found/);
});

test("Windows process rows from Win32_Process parse like ps rows, without .exe", async () => {
  const { run, calls } = recorder("4 0 90000 System \r\n7120 612 345 loom-serve C:\\v\\Scripts\\loom-serve.exe --model=x\r\n8000 612 10 python C:\\v\\python.exe perf.py\r\n");
  const procs = await listProcs(run, "win32");
  assert.equal(calls[0][0], "powershell");
  assert.deepEqual(procs.map((p) => [p.pid, p.ppid, p.etimes, p.comm]), [[4, 0, 90000, "System"], [7120, 612, 345, "loom-serve"], [8000, 612, 10, "python"]]);
});

test("Linux process rows come from ps", async () => {
  const { run, calls } = recorder("  77 1 30 loom-serve loom-serve --model=x\n");
  assert.equal((await processTable(run, "linux")).trim().split(/\s+/)[0], "77");
  assert.deepEqual(calls[0].slice(0, 2), ["ps", "-eo"]);
});

test("stopping a process targets its pid (and on Windows its tree), never a name", async () => {
  const w = recorder();
  await stopPid(w.run, 7120, "win32");
  assert.deepEqual(w.calls[0], ["taskkill", "/PID", "7120", "/T", "/F"]);
  const l = recorder();
  await stopPid(l.run, 77, "linux");
  assert.deepEqual(l.calls[0], ["kill", "-TERM", "77"]);
});

test("Windows memory comes from FreePhysicalMemory (KB)", async () => {
  const { run } = recorder("58312000\r\n");
  assert.equal(await memAvailable(run, "win32"), 58312000 * 1024);
  assert.equal(await memAvailable(recorder("").run, "win32"), undefined);
});

import { commandEnv } from "../lib/platform.ts";

test("commands on Windows run with Python's UTF-8 mode; on Linux the environment is untouched", () => {
  assert.deepEqual(commandEnv("win32"), { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" });
  assert.deepEqual(commandEnv("linux"), {});
});
