// Static lints on Loom IR (lib/lint.ts, redesign F1.2): concurrent-launch alias hazards and approximate-math
// mismatches, judged against the champion's package; and the lint stage of a trial. Synthetic programs; no GPU.
//
//   node --test test/lint.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import type { Probe } from "../lib/gpu.ts";
import { Ledger } from "../lib/ledger.ts";
import { lintPackage, newFindings } from "../lib/lint.ts";
import { readState } from "../lib/state.ts";
import { loomTry } from "../lib/trial.ts";
import { tmp } from "./helpers.ts";

// Kernels in the package format: a grid header, then launch(...) with the parameters a kernel.launch passes.
const KERNELS = `func.def inline @put(%y: buffer, %i: index, %v: f32) {
  %zero = index.constant 0 : offset
  %yv = buffer.view %y[%zero] : buffer -> view<64xf32>
  view.store %v, %yv[%i] : f32, view<64xf32>
  func.return
}
kernel.def export("g_read") @g_read(%n: index) {
  kernel.launch.config workgroups(%n, %n, %n) workgroup_size(%n, %n, %n) : index
} launch(%n_arg: index, %arena: buffer, %out: buffer, %unused: buffer) {
  %zero = index.constant 0 : offset
  %src = buffer.view %arena[%zero] : buffer -> view<64xf32>
  %x = view.load %src[%n_arg] : view<64xf32> -> f32
  %dst = buffer.view %out[%zero] : buffer -> view<64xf32>
  view.store %x, %dst[%n_arg] : f32, view<64xf32>
  kernel.return
}
kernel.def export("g_commit") @g_commit(%n: index) {
  kernel.launch.config workgroups(%n, %n, %n) workgroup_size(%n, %n, %n) : index
} launch(%n_arg: index, %arena: buffer, %v: f32) {
  func.call @put(%arena, %n_arg, %v) : (buffer, index, f32) -> ()
  kernel.return
}
kernel.def export("g_vec") @g_vec(%n: index) {
  kernel.launch.config workgroups(%n, %n, %n) workgroup_size(%n, %n, %n) : index
} launch(%n_arg: index, %arena: buffer) {
  %zero = index.constant 0 : offset
  %w = buffer.view %arena[%zero] : buffer -> view<16x4xf16>
  vector.store %k, %w[%n_arg, %zero] : vector<4xf16>, view<16x4xf16>
  kernel.return
}
kernel.def export("g_rms_norm") @g_rms_norm(%n: index) {
  kernel.launch.config workgroups(%n, %n, %n) workgroup_size(%n, %n, %n) : index
} launch(%n_arg: index, %x: buffer) {
  %r = scalar.rsqrtf<afn> %m : f32
  kernel.return
}
kernel.def export("g_prep_multi") @g_prep_multi(%n: index) {
  kernel.launch.config workgroups(%n, %n, %n) workgroup_size(%n, %n, %n) : index
} launch(%n_arg: index, %x: buffer) {
  %r = scalar.rsqrtf %m : f32
  kernel.return
}
kernel.def export("g_prep_single") @g_prep_single(%n: index) {
  kernel.launch.config workgroups(%n, %n, %n) workgroup_size(%n, %n, %n) : index
} launch(%n_arg: index, %x: buffer) {
  %r = scalar.rsqrtf${"<afn>"} %m : f32
  kernel.return
}
template.decl @sel_commit(%g0: index, %a0: index, %a1: buffer, %a2: f32)
template.def<@sel_commit> target(@rdna3) @sel_commit_rdna3(%g0: index, %a0: index, %a1: buffer, %a2: f32) {
  kernel.launch @g_commit[%g0](%a0, %a1, %a2) : [index](index, buffer, f32)
  template.return
}
`;

/** A command whose body is `block` (lines indented by four spaces). */
const command = (block: string) => `command.def public @step(%t: index, %arena: buffer, %out: buffer, %spare: buffer, %v: f32, %gemm: i1) {
${block.trim().split("\n").map((l) => `  ${l.trim()}`).join("\n")}
  command.return
}
`;

function pkgWith(block: string, kernels = KERNELS): string {
  const pkg = tmp("pkg-");
  fs.mkdirSync(path.join(pkg, "program"));
  fs.writeFileSync(path.join(pkg, "program", "llm.loom"), kernels + command(block));
  return pkg;
}

const READ = "kernel.launch @g_read[%t](%t, %arena, %out, %spare) : [index](index, buffer, buffer, buffer)";
const COMMIT = "kernel.launch @g_commit[%t](%t, %arena, %v) : [index](index, buffer, f32)";
const conc = (lint: ReturnType<typeof lintPackage>) => lint!.filter((f) => f.rule === "concurrent-alias");

test("a launch that writes a binding another launch only reads, in one command.concurrent block, is found with file:line", () => {
  const f = conc(lintPackage(pkgWith(`command.concurrent {\n${READ}\n${COMMIT}\n}`)));
  assert.equal(f.length, 1);
  assert.match(f[0].text, /^llm\.loom:\d+ g_commit writes %arena, which llm\.loom:\d+ g_read reads, concurrently \(one command\.concurrent region in @step\)$/);
  const line = Number(/^llm\.loom:(\d+)/.exec(f[0].text)![1]);
  assert.match(fs.readFileSync(path.join(pkgWith(`command.concurrent {\n${READ}\n${COMMIT}\n}`), "program", "llm.loom"), "utf-8").split("\n")[line - 1], /kernel\.launch @g_commit/, "the line number points at the writing launch");
});

test("writes are followed through funcs, templates and vector.store; reads only through parameters a kernel uses", () => {
  const tmpl = "template.apply<@sel_commit>(%t, %t, %arena, %v) : (index, index, buffer, f32)";
  assert.equal(conc(lintPackage(pkgWith(`command.concurrent {\n${READ}\n${tmpl}\n}`))).length, 1, "a template that launches the writer");
  const vec = "kernel.launch @g_vec[%t](%t, %arena) : [index](index, buffer)";
  assert.equal(conc(lintPackage(pkgWith(`command.concurrent {\n${READ}\n${vec}\n}`))).length, 1, "vector.store is a write");
  const spareWriter = "kernel.launch @g_commit[%t](%t, %spare, %v) : [index](index, buffer, f32)";
  assert.equal(conc(lintPackage(pkgWith(`command.concurrent {\n${READ}\n${spareWriter}\n}`))).length, 0, "g_read never uses its fourth parameter");
  const sel = "%which = scf.select %gemm, %arena, %spare : buffer\nkernel.launch @g_commit[%t](%t, %which, %v) : [index](index, buffer, f32)";
  assert.equal(conc(lintPackage(pkgWith(`command.concurrent {\n${READ}\n${sel}\n}`))).length, 1, "a write through scf.select may hit either binding");
  const gridless = "kernel.launch @g_commit(%t, %arena, %v) : (index, buffer, f32)";
  assert.equal(conc(lintPackage(pkgWith(`command.concurrent {\n${READ}\n${gridless}\n}`))).length, 1, "a launch without a grid");
  assert.match(conc(lintPackage(pkgWith(`command.concurrent {\n${READ}\ntemplate.apply<@sel_commit>(%t, %t, %arena, %v) : (index, index, buffer, f32)\n}`)))[0].text, / g_commit writes %arena/, "a template is named by the kernel it launches");
});

test("only different children of one concurrent region run concurrently: an arm body is ordered, an inner region is not", () => {
  assert.equal(conc(lintPackage(pkgWith(`${READ}\n${COMMIT}`))).length, 0, "serialized");
  assert.equal(conc(lintPackage(pkgWith(`command.concurrent {\nscf.if %gemm {\n${READ}\n} else {\n${COMMIT}\n}\n}`))).length, 0, "exclusive arms of one child");
  // Inkling f6e5603: stat then commit as ordered statements of one arm, beside an unrelated sibling.
  assert.equal(conc(lintPackage(pkgWith(`command.concurrent {\nkernel.launch @g_vec[%t](%t, %spare) : [index](index, buffer)\nscf.if %gemm {\n${READ}\n${COMMIT}\n} else {\n${READ}\n}\n}`))).length, 0, "ordered inside one arm");
  // Inkling t35 (RCA bug 2): the same pair wrapped in an inner concurrent region inside the arm.
  assert.equal(conc(lintPackage(pkgWith(`command.concurrent {\nscf.if %gemm {\ncommand.concurrent {\n${READ}\n${COMMIT}\n}\n} else {\n${READ}\n}\n}`))).length, 1, "an inner concurrent region");
  assert.equal(conc(lintPackage(pkgWith(`command.concurrent {\nscf.if %gemm {\n${READ}\n}\n${COMMIT}\n}`))).length, 1, "two children of the region");
  assert.equal(conc(lintPackage(pkgWith(`command.concurrent {\n${COMMIT}\n${COMMIT}\n}`))).length, 0, "both write: partitioned outputs");
});

test("approximate math: in a norm/attention/sampler kernel, or in one twin only", () => {
  const f = lintPackage(pkgWith(READ), KERNELS)!;
  assert.ok(f.some((x) => x.rule === "afn-exact" && /llm\.loom:\d+ g_rms_norm uses scalar\.rsqrtf<afn> \(approximate math in a rms kernel\)/.test(x.text)));
  assert.ok(!f.some((x) => x.rule === "afn-twin"), "no twins declared");
  assert.ok(!lintPackage(pkgWith(READ), { exactKernels: "" })!.some((x) => x.rule === "afn-exact"), "an empty pattern turns the rule off");
  const t = lintPackage(pkgWith(READ), { twins: [["g_prep_multi", "g_prep_single"]] })!;
  assert.deepEqual(t.filter((x) => x.rule === "afn-twin").map((x) => x.text.replace(/^llm\.loom:\d+ /, "")), ["g_prep_single uses scalar.rsqrtf<afn> where its twin g_prep_multi uses exact scalar.rsqrtf"]);
});

test("only findings the champion does not have count, by number, and a new attention variant is not new", () => {
  const champ = lintPackage(pkgWith(`command.concurrent {\n${READ}\n${COMMIT}\n}`))!;
  const moved = lintPackage(pkgWith(`%a = index.constant 1 : index\ncommand.concurrent {\n${READ}\n${COMMIT}\n}`))!;
  assert.deepEqual(newFindings(moved, champ), [], "the same hazard on another line is not new");
  const vec = "kernel.launch @g_vec[%t](%t, %arena) : [index](index, buffer)";
  assert.equal(newFindings(lintPackage(pkgWith(`command.concurrent {\n${READ}\n${COMMIT}\n${vec}\n}`))!, champ).length, 1);
  const twice = lintPackage(pkgWith(`command.concurrent {\n${READ}\n${COMMIT}\n}\ncommand.concurrent {\n${READ}\n${COMMIT}\n}`))!;
  assert.equal(newFindings(twice, champ).length, 1, "a second copy of a known hazard is new");
  const variant = KERNELS + KERNELS.slice(KERNELS.indexOf('kernel.def export("g_rms_norm")'), KERNELS.indexOf('kernel.def export("g_prep_multi")')).replaceAll("g_rms_norm", "g_rms_norm_wide");
  assert.deepEqual(newFindings(lintPackage(pkgWith(READ, variant))!, lintPackage(pkgWith(READ))!), [], "the same approximate op in another norm kernel");
  assert.equal(lintPackage(tmp("empty-")), undefined, "no program: nothing to lint");
});

test("the lint stage rejects a trial that adds a hazard, before anything is measured; off by default", async () => {
  const quiet: Probe = { procs: async () => [], busy: () => [2], tempC: () => 50, exists: () => false, memAvailableBytes: () => 90 * 2 ** 30 };
  for (const lintOn of [false, true]) {
    const ws = tmp("ws-");
    for (const a of [["init", "-q"], ["config", "user.email", "t@t"], ["config", "user.name", "t"]]) await defaultRunner("git", a, { cwd: ws });
    fs.writeFileSync(path.join(ws, "program.loom"), KERNELS + command(READ));
    const log = path.join(tmp("perf-"), "log");
    const cfg = resolveConfig(
      {
        workspace: ws,
        noiseFloorPct: 1,
        ...(lintOn ? { quality: { lint: true } } : {}),
        commands: { build: 'mkdir -p {pkg}/program && cp {src}/program.loom {pkg}/program/llm.loom && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json', perf: `cat {pkg}/m.json; echo x >> ${log}` },
      },
      { cwd: ws },
    );
    const git = new Git(defaultRunner, ws);
    await git.commitAll("init");
    await git.excludeLocally(".loom-distro");
    const deps = { cfg, run: defaultRunner, ledger: new Ledger(cfg.ledgerPath), git, probe: quiet, sleep: async () => {} };
    assert.equal((await loomTry(deps, { lever: "baseline" })).status, "baseline");
    const runs = fs.readFileSync(log, "utf-8").split("\n").length;
    fs.writeFileSync(path.join(ws, "program.loom"), KERNELS + command(`command.concurrent {\n${READ}\n${COMMIT}\n}`));
    const r = await loomTry(deps, { lever: "overlap commit with read", env: { TPS: "60" } });
    if (!lintOn) {
      assert.equal(r.status, "kept", "with the lint off the race goes through on speed alone");
      continue;
    }
    assert.equal(r.status, "rejected");
    assert.match(r.cause!, /^lint: 1 new: llm\.loom:\d+ g_commit writes %arena, which llm\.loom:\d+ g_read reads/);
    assert.equal(fs.readFileSync(log, "utf-8").split("\n").length, runs, "nothing was measured");
    assert.equal(readState(cfg.stateDir).champion?.label, "t1");
  }
});

test("loom-pi lint PKG --vs PKG: the new findings and exit 1; nothing new exits 0; --all lists everything", () => {
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: "." }));
  const cli = (...a: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("../scripts/launch.mjs", import.meta.url).pathname, "lint", ...a], { cwd: ws, encoding: "utf-8" });
  const champ = pkgWith(READ);
  const racy = pkgWith(`command.concurrent {\n${READ}\n${COMMIT}\n}`);
  const r = cli(racy, "--vs", champ);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stdout, /concurrent-alias 1, afn-twin 0, afn-exact 1\nnew vs .* \(concurrent-alias 0, afn-twin 0, afn-exact 1\): 1\n {2}concurrent-alias: llm\.loom:\d+ g_commit writes %arena/);
  assert.equal(cli(champ, "--vs", champ).status, 0);
  const all = cli(racy, "--all");
  assert.equal(all.status, 0);
  assert.match(all.stdout, /concurrent-alias: llm\.loom:\d+ g_commit[\s\S]*afn-exact: llm\.loom:\d+ g_rms_norm/);
  assert.notEqual(cli(tmp("nothing-")).status, 0, "a directory without a program");
});
