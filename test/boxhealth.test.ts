// Prevention Part 4: Box-side enforced GPU flock (opt-in, default off) & before/after machine-health check (lib/boxhealth.ts).
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/boxhealth.test.ts

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as path from "node:path";
import { test } from "node:test";
import { remoteExecScript } from "../lib/box.ts";
import { checkMachineHealth, parseHealthSnapshot } from "../lib/boxhealth.ts";
import { tmp } from "./helpers.ts";

test("checkMachineHealth passes on clean snapshots and flags foreign procs, hot starts, overheating, and clock drops", () => {
  const cleanBefore = { at: "2026-11-30T10:00:00Z", tempC: 48, gfxClkMHz: 2900, gpuBusyPct: 0, foreignProcs: [] };
  const cleanAfter = { at: "2026-11-30T10:02:00Z", tempC: 68, gfxClkMHz: 2850, gpuBusyPct: 2, foreignProcs: [] };
  const ok = checkMachineHealth(cleanBefore, cleanAfter);
  assert.equal(ok.ok, true);
  assert.equal(ok.contaminated, false);
  assert.deepEqual(ok.reasons, []);

  // Foreign GPU process appeared during measurement -> contaminated!
  const withForeign = checkMachineHealth(cleanBefore, { ...cleanAfter, foreignProcs: [{ pid: 4242, cmd: "loom-serve --listen 8080" }] });
  assert.equal(withForeign.contaminated, true);
  assert.match(withForeign.reasons[0], /foreign GPU proc.*4242/);

  // Hot start + gfxclk thermal throttle -> both flagged!
  const hotThrottled = checkMachineHealth(
    { ...cleanBefore, tempC: 67, gfxClkMHz: 2900 },
    { ...cleanAfter, tempC: 97, gfxClkMHz: 2200 },
  );
  assert.equal(hotThrottled.contaminated, true);
  assert.ok(hotThrottled.reasons.some((r) => /hot start/.test(r)));
  assert.ok(hotThrottled.reasons.some((r) => /overheated/.test(r)));
  assert.ok(hotThrottled.reasons.some((r) => /gfxclk throttled/.test(r)));
});

test("parseHealthSnapshot extracts JSON even with SSH banner noise", () => {
  const out = "Authorized personnel only.\n{\"at\":\"2026-11-30T10:00:00Z\",\"tempC\":51.2,\"gfxClkMHz\":2900,\"gpuBusyPct\":0,\"foreignProcs\":[]}\n";
  const s = parseHealthSnapshot(out);
  assert.equal(s.tempC, 51.2);
  assert.equal(s.gfxClkMHz, 2900);
  assert.deepEqual(s.foreignProcs, []);
});

test("remoteExecScript with gpuFlockFile enforces exclusive box-side flock (exit 11 when busy), off by default", async () => {
  const d = tmp("bflock-");
  const lockFile = path.join(d, "gpu.lock");

  // Default (no gpuFlockFile): no flock line generated.
  const plain = remoteExecScript({ cwd: d, tag: "t-plain", cmd: "echo hi" });
  assert.ok(!plain.includes("flock -n"), "flock must be opt-in / off by default");

  // With gpuFlockFile: first holder blocks second concurrent caller with exit 11!
  const s1 = remoteExecScript({ cwd: d, tag: "t-fl1", cmd: "sleep 3", gpuFlockFile: lockFile });
  const s2 = remoteExecScript({ cwd: d, tag: "t-fl2", cmd: "echo second", gpuFlockFile: lockFile });
  const p1 = spawn("bash", ["-c", s1], { stdio: ["pipe", "ignore", "ignore"], detached: true });
  try {
    await new Promise((r) => setTimeout(r, 350));
    const r2 = spawnSync("bash", ["-c", s2], { encoding: "utf-8" });
    assert.equal(r2.status, 11, `expected exit 11 when box gpu.lock is held, got ${r2.status}: ${r2.stderr}`);
    assert.match(r2.stderr, /GPU lock .* is busy/);
  } finally {
    try { p1.stdin.end(); process.kill(-p1.pid!, "SIGTERM"); } catch {}
  }
});
