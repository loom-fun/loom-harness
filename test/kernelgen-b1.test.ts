// Job (B) Batch 1 (B1): kernel-loop-tools fault latch & D-state GPU detector + KernelBrain Rung-0 symbol validation,
// per-stage timeouts, and target-box MDE.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/kernelgen-b1.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { clearFaultLatch, findDStateGpuProcs, parseProcStat, readFaultLatch, stageTimeoutMs, writeFaultLatch } from "../lib/gpuhang.ts";
import { listPackageKernels, validateKernelSymbols } from "../lib/precheck.ts";
import { mdeFor } from "../lib/stack.ts";
import { deviceKey, writeCalibration } from "../lib/calibrate.ts";
import { sdkVersion } from "../lib/conditions.ts";

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test("hardware-fault latch round-trips per box and clears cleanly", () => {
  const sd = tmp("latch-");
  assert.equal(readFaultLatch(sd, "rig3"), undefined);
  const w = writeFaultLatch(sd, { box: "rig3", reason: "GPU D-state hang in perf", trial: "t222", dStatePids: [4242] });
  assert.equal(w.box, "rig3");
  const r = readFaultLatch(sd, "rig3");
  assert.equal(r?.reason, "GPU D-state hang in perf");
  assert.deepEqual(r?.dStatePids, [4242]);
  assert.equal(readFaultLatch(sd, "local"), undefined);
  assert.equal(clearFaultLatch(sd, "rig3"), true);
  assert.equal(readFaultLatch(sd, "rig3"), undefined);
});

test("findDStateGpuProcs detects only D-state processes holding /dev/kfd or /dev/dri/renderD*", () => {
  assert.deepEqual(parseProcStat("1234 (loom serve (1)) D 1 2 3"), { comm: "loom serve (1)", state: "D" });
  const root = tmp("proc-");
  // PID 101: D-state + /dev/kfd -> flagged!
  fs.mkdirSync(path.join(root, "101", "fd"), { recursive: true });
  fs.writeFileSync(path.join(root, "101", "stat"), "101 (loom-serve) D 1 2 3");
  fs.symlinkSync("/dev/kfd", path.join(root, "101", "fd", "7"));
  // PID 102: S-state + /dev/kfd -> NOT hung!
  fs.mkdirSync(path.join(root, "102", "fd"), { recursive: true });
  fs.writeFileSync(path.join(root, "102", "stat"), "102 (loom-serve) S 1 2 3");
  fs.symlinkSync("/dev/kfd", path.join(root, "102", "fd", "7"));
  // PID 103: D-state without GPU FD -> NOT a GPU hang!
  fs.mkdirSync(path.join(root, "103", "fd"), { recursive: true });
  fs.writeFileSync(path.join(root, "103", "stat"), "103 (sync) D 1 2 3");
  fs.symlinkSync("/tmp/foo", path.join(root, "103", "fd", "3"));

  const found = findDStateGpuProcs(root);
  assert.equal(found.length, 1);
  assert.equal(found[0].pid, 101);
  assert.deepEqual(found[0].gpuFds, ["/dev/kfd"]);
});

test("stageTimeoutMs reads cfg.trial.stageTimeoutsMs and falls back cleanly", () => {
  const cfg = resolveConfig({ trial: { stageTimeoutsMs: { compile: 180_000, perf: 600_000 } } }, { cwd: tmp("tmo-") });
  assert.equal(stageTimeoutMs(cfg, "compile"), 180_000);
  assert.equal(stageTimeoutMs(cfg, "perf"), 600_000);
  assert.equal(stageTimeoutMs(cfg, "guards"), 3_600_000);
});

test("Rung-0 validateKernelSymbols rejects typos with nearest suggestions before compile, skips non-.loom packages", () => {
  const emptyPkg = tmp("noloom-");
  assert.equal(listPackageKernels(emptyPkg), undefined);
  assert.equal(validateKernelSymbols(emptyPkg, ["any_name"]).ok, true);

  const pkg = tmp("loompkg-");
  fs.writeFileSync(
    path.join(pkg, "llm.loom"),
    [
      "kernel.def target(@rdna3) @g_ink_flash2_near_v2(%a: !buf) {",
      "}",
      "kernel.def target(@rdna3) @g_ink_moe_m256i_gu(%a: !buf) {",
      "}",
      "template.def<@decl> @t_ink_ctrl_apply(%a: !buf) {",
      "}",
    ].join("\n"),
  );
  assert.equal(validateKernelSymbols(pkg, ["g_ink_flash2_near_v2", "t_ink_ctrl_apply"]).ok, true);
  const bad = validateKernelSymbols(pkg, ["g_ink_flash2_near_v2", "g_ink_flash2_near_v3"]);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.missing, ["g_ink_flash2_near_v3"]);
  assert.equal(bad.suggestions["g_ink_flash2_near_v3"][0], "g_ink_flash2_near_v2");
  assert.match(bad.detail ?? "", /did you mean: g_ink_flash2_near_v2/);
});

test("mdeFor uses target box calibrated MDE when trial.localTimed=false routes to a single box", () => {
  const ws = tmp("boxmde-");
  const raw = {
    noiseFloorPct: 0.2,
    trial: { localTimed: false },
    boxes: [{ name: "rig3", host: "h3", enabled: true }],
  };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
  const cfg = resolveConfig(raw, { cwd: ws });
  const last = String(cfg.measure.looks.at(-1));
  const sdk = sdkVersion(cfg.venv);
  // Local has huge noisy floor 2.5%, rig3 has tight quiet floor 0.35%.
  writeCalibration(cfg.stateDir, {
    device: deviceKey(sdk),
    pairs: 10,
    at: new Date().toISOString(),
    metrics: { tok_s: { sdPct: 1.0, halfWidthPct: { [last]: 2.5 } } as any },
  });
  writeCalibration(cfg.stateDir, {
    device: deviceKey(sdk, "rig3"),
    pairs: 10,
    at: new Date().toISOString(),
    metrics: { tok_s: { sdPct: 0.12, halfWidthPct: { [last]: 0.35 } } as any },
  });
  assert.equal(mdeFor(cfg, "tok_s"), 0.35);
});
