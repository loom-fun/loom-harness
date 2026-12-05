// Prevention Part 1 (K0): Static command.concurrent hazard & structural lint (lib/conclint.ts).
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/conclint.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { lintConcurrentIr, lintConcurrentPackage } from "../lib/conclint.ts";
import { tmp } from "./helpers.ts";

const KERNELS_IR = `
kernel.def target(@gpu) export("k_stat") @k_stat() {
  return
} launch(%in: buffer<f16>, %stats: buffer<f32>) {
  %sv = buffer.view %stats[0]
  view.store %val, %sv[0]
}

kernel.def target(@gpu) export("k_commit") @k_commit() {
  return
} launch(%stats: buffer<f32>, %kv: buffer<f16>) {
  %kv_v = buffer.view %kv[0]
  view.store %x, %kv_v[0]
}

kernel.def target(@gpu) export("k_other") @k_other() {
  return
} launch(%a: buffer<f16>, %b: buffer<f16>) {
  %bv = buffer.view %b[0]
  view.store %x, %bv[0]
}
`;

test("catches 0060501-style RAW/WAR race AND multi-launch scf.if child inside command.concurrent", () => {
  const buggy = `${KERNELS_IR}
command.def @llm_advance() {
  command.concurrent {
    scf.if %cond {
      kernel.launch @k_stat[1](%x, %stats)
      kernel.launch @k_commit[1](%stats, %kv)
    }
    kernel.launch @k_other[1](%x, %out)
  }
}
`;
  const r = lintConcurrentIr(buggy);
  assert.equal(r.ok, false);
  assert.equal(r.blocks, 1);
  assert.ok(r.hazards.some((h) => h.kind === "RAW/WAR" && h.buffer === "%stats" && h.launchA === "k_stat" && h.launchB === "k_commit"), JSON.stringify(r.hazards));
  assert.ok(r.hazards.some((h) => h.kind === "MULTI_LAUNCH_CHILD" && h.launchA === "k_stat" && h.launchB === "k_commit"), JSON.stringify(r.hazards));
});

test("passes when stat->commit is wrapped in command.serial or separated across concurrent blocks, and allows mutually exclusive if/else", () => {
  const fixed = `${KERNELS_IR}
command.def @llm_advance() {
  command.concurrent {
    command.serial {
      scf.if %cond {
        kernel.launch @k_stat[1](%x, %stats)
        kernel.launch @k_commit[1](%stats, %kv)
      }
    }
    scf.if %alt {
      kernel.launch @k_other[1](%x, %out1)
    } else {
      kernel.launch @k_other[1](%x, %out2)
    }
  }
}
`;
  const r = lintConcurrentIr(fixed);
  assert.equal(r.ok, true, JSON.stringify(r.hazards));
  assert.equal(r.hazards.length, 0);
});

test("lintConcurrentPackage resolves kernels in llm.loom called from control.loom", () => {
  const pkg = tmp("concpkg-");
  fs.mkdirSync(path.join(pkg, "program"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "program", "llm.loom"), KERNELS_IR);
  fs.writeFileSync(
    path.join(pkg, "program", "control.loom"),
    `command.def @llm_advance() {\n  command.concurrent {\n    kernel.launch @k_stat[1](%x, %stats)\n    kernel.launch @k_commit[1](%stats, %kv)\n  }\n}\n`,
  );
  const r = lintConcurrentPackage(pkg);
  assert.equal(r.ok, false);
  assert.ok(r.hazards.some((h) => h.kind === "RAW/WAR" && h.file === "program/control.loom"));
});
