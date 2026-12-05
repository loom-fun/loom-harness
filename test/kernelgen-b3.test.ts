// Job (B) B3: kernel-loop-tools u16 DRAM unwrap + ROCprofGUI read-only headless adapter.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/kernelgen-b3.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { unwrapDramU16Series } from "../lib/gpumetrics.ts";
import { buildHeadlessMcpArgs, discoverRocprofStudio, parseWaitDependencyReport } from "../lib/rocprofgui.ts";

test("unwrapDramU16Series unwraps 65,536 MB/s u16 rollover smoothly on Strix Halo LPDDR5X bandwidth", () => {
  // Physically smooth Strix Halo EWMA ramp (|delta| < 32.7 GB/s per sample across 65,536 & 131,072 rollover boundaries)
  const truth = [40_000, 60_000, 72_000, 98_000, 125_000, 140_000, 115_000, 88_000, 62_000, 40_000];
  const wrapped = truth.map((v) => v % 65_536);
  const unwrapped = unwrapDramU16Series(wrapped, 260_000);
  assert.deepEqual(unwrapped, truth);
});

test("discoverRocprofStudio, buildHeadlessMcpArgs, and parseWaitDependencyReport work read-only", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rocprof-"));
  const missing = discoverRocprofStudio({ env: { PATH: dir, HOME: dir } });
  assert.equal(missing.available, false);

  const bin = path.join(dir, "rocprof-studio");
  fs.writeFileSync(bin, "#!/bin/sh\n");
  const found = discoverRocprofStudio({ env: { PATH: dir, HOME: dir } });
  assert.equal(found.available, true);
  assert.equal(found.binary, bin);
  assert.equal(found.mode, "headless-mcp");

  const args = buildHeadlessMcpArgs({ port: 8765 });
  assert.deepEqual(args, ["--headless", "--mcp-port", "8765"]);

  const w = parseWaitDependencyReport({ kernel: "g_ink_moe_m256i", vmcnt_waits: 14, lgkmcnt_waits: 6, hidden_ratio: 0.82, top_bottlenecks: ["vmcnt(0) @ +0x120"] });
  assert.equal(w?.totalWaits, 20);
  assert.equal(w?.hiddenRatio, 0.82);
  assert.deepEqual(w?.topBottlenecks, ["vmcnt(0) @ +0x120"]);
});
