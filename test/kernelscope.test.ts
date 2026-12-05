// Which kernels a change touches, from two packages' Loom source (lib/kernelscope.ts).
//
//   node --test test/kernelscope.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { changedKernels, guardScenario, loomBlocks } from "../lib/kernelscope.ts";
import { tmp } from "./helpers.ts";

const LOOM = (gu: string, helper: string, step: string) => `target.decl @device
amdgpu.target<gfx11-generic> @rdna3

// a comment
func.def inline @g_scale(%x: f32) -> (f32) {
  %y = ${helper}
  func.return %y : f32
}

kernel.def export("g_moe_gu") @g_moe_gu(%n: index,
    %tokens: index) {
  %a = ${gu}
  %b = call @g_scale(%a)
}

kernel.def export("g_attn_pf") @g_attn_pf(%n: index) {
  %c = arith.addf
}

command.def public target(@device) @llm_advance() launch(%w: buffer) {
  ${step}
  kernel.launch @g_moe_gu[%n](%n)
}
`;

function pkgs(a: [string, string, string], b: [string, string, string], extra?: (dir: string) => void) {
  const mk = (v: [string, string, string]) => {
    const d = tmp("pkg-");
    fs.mkdirSync(path.join(d, "program"));
    fs.writeFileSync(path.join(d, "program", "llm.loom"), LOOM(...v));
    fs.writeFileSync(path.join(d, "model.json"), "{}");
    return d;
  };
  const x = mk(a);
  const y = mk(b);
  extra?.(y);
  return [x, y];
}

const base: [string, string, string] = ["arith.mulf", "arith.mulf", "// step"];

test("definitions are found by their own name, including multi-line signatures and host commands", () => {
  const b = loomBlocks(LOOM(...base));
  assert.deepEqual([...b.keys()], ["target.decl device", "amdgpu.target<gfx11-generic> rdna3", "func.def g_scale", "kernel.def g_moe_gu", "kernel.def g_attn_pf", "command.def llm_advance"]);
});

test("a change inside one kernel touches that kernel only", () => {
  const [a, b] = pkgs(base, ["arith.divf", "arith.mulf", "// step"]);
  assert.deepEqual(changedKernels(a, b), { kernels: ["g_moe_gu"] });
});

test("a changed inline helper touches every kernel that calls it", () => {
  const [a, b] = pkgs(base, ["arith.mulf", "arith.divf", "// step"]);
  assert.deepEqual(changedKernels(a, b), { kernels: ["g_moe_gu"] });
});

test("host code, other files, or added definitions are not local: every guard runs", () => {
  const [a, b] = pkgs(base, ["arith.mulf", "arith.mulf", "// a different step"]);
  assert.match((changedKernels(a, b) as { notLocal: string }).notLocal, /command\.def llm_advance changed \(not a kernel body\)/);
  const [c, d] = pkgs(base, base, (dir) => fs.writeFileSync(path.join(dir, "model.json"), '{"draft_depth": 0}'));
  assert.match((changedKernels(c, d) as { notLocal: string }).notLocal, /model\.json differs/);
});

test("a guard's workload is inferred from its perf_decode.py options", () => {
  assert.equal(guardScenario("perf_decode.py {pkg} --context 64000 --temperature 1"), "long64k");
  assert.equal(guardScenario("perf_decode.py {pkg} --context 32000"), "long32k");
  assert.equal(guardScenario("perf_decode.py {pkg} --context 32000,64000"), undefined, "several workloads: no single profile stands for them");
  assert.equal(guardScenario("perf_decode.py {pkg} --depth 0 --temperature 1"), "dec-d0");
  assert.equal(guardScenario("perf_decode.py {pkg} --part c4"), "c4");
  assert.equal(guardScenario("my_bench.sh {pkg}"), undefined, "unknown commands are never skipped");
  assert.equal(guardScenario("my_bench.sh {pkg}", "pf8k"), "pf8k");
});
