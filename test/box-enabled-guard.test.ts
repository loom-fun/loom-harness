import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { assertGpuEnabled, gpuNames, loadConfig } from "../lib/config.ts";
import { findBox } from "../lib/box.ts";

function makeTempWorkspace(boxes: any[], gpuLocks?: any): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-box-disabled-"));
  fs.writeFileSync(
    path.join(dir, "loom-distro.json"),
    JSON.stringify({
      name: "test-ws",
      boxes,
      gpuLocks: { enabled: true, ...(gpuLocks ?? {}) },
      commands: { build: "true", perf: "true" },
      metrics: { primary: "tps" },
    }, null, 2),
  );
  return dir;
}

test("gpuNames excludes enabled:false boxes even when listed in gpuLocks.gpus, and assertGpuEnabled / findBox throw", () => {
  const ws = makeTempWorkspace(
    [
      { name: "rig2", enabled: false, host: "user@192.0.2.10" },
      { name: "rig3", enabled: true, host: "user@192.0.2.11" },
    ],
    { gpus: ["local", "rig2", "rig3"] },
  );
  try {
    const cfg = loadConfig(ws);
    assert.deepEqual(gpuNames(cfg), ["local", "rig3"]);
    assert.throws(() => assertGpuEnabled(cfg, "rig2"), /disabled \(enabled: false\)/i);
    assert.throws(() => findBox(cfg, "rig2"), /disabled \(enabled: false\)/i);
    assert.doesNotThrow(() => assertGpuEnabled(cfg, "rig3"));
    assert.doesNotThrow(() => findBox(cfg, "rig3"));
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("box-exec.mjs and launch.mjs gpu lock/run refuse enabled:false boxes at CLI level without connecting", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const ws = makeTempWorkspace([
    { name: "rig2", enabled: false, host: "user@192.0.2.10" },
    { name: "rig3", enabled: true, host: "user@192.0.2.11" },
  ]);
  try {
    const rBox = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", path.join(root, "scripts", "box-exec.mjs"), ws, "rig2", "echo hi"],
      { encoding: "utf8" },
    );
    assert.notEqual(rBox.status, 0);
    assert.match(rBox.stderr + rBox.stdout, /disabled \(enabled: false\)/i);

    const rGpuRun = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", path.join(root, "scripts", "launch.mjs"), "gpu", "run", "rig2", "--purpose", "test", "--", "echo", "hi"],
      { cwd: ws, encoding: "utf8" },
    );
    assert.notEqual(rGpuRun.status, 0);
    assert.match(rGpuRun.stderr + rGpuRun.stdout, /disabled \(enabled: false\)/i);

    const rGpuLock = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", path.join(root, "scripts", "launch.mjs"), "gpu", "lock", "rig2", "--purpose", "test"],
      { cwd: ws, encoding: "utf8" },
    );
    assert.notEqual(rGpuLock.status, 0);
    assert.match(rGpuLock.stderr + rGpuLock.stdout, /disabled \(enabled: false\)/i);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
