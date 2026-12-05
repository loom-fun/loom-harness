// loom_try end to end with fake build/perf/gate scripts (plain bash), a real
// temp git repo, and a faked GPU probe and process list. No GPU is touched.
//
//   node --test test/trial.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { type Runner, defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import type { Probe, Proc } from "../lib/gpu.ts";
import { Ledger } from "../lib/ledger.ts";
import { readState, updateState } from "../lib/state.ts";
import { boxConfig, boxProbe, mapPaths } from "../lib/box.ts";
import { maybeQueueStack, park, parked, stackEnv, stackRelation, stackSummary, unpark, voidStackResult } from "../lib/stack.ts";
import { finish, takeNext } from "../lib/queue.ts";
import { addItem } from "../lib/workqueue.ts";
import { execFileSync } from "node:child_process";
import { Trace } from "../lib/trace.ts";
import { fixSpeed, loomTry } from "../lib/trial.ts";
import { tmp } from "./helpers.ts";

const quiet: Probe = { procs: async () => [], busy: () => [2], tempC: () => 50, exists: () => false, memAvailableBytes: () => 90 * 2 ** 30 };

async function setup(over: { commands?: Record<string, string>; probe?: Partial<Probe>; runner?: Runner } = {}) {
  const ws = tmp("ws-");
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  await defaultRunner("git", ["config", "user.email", "t@t"], { cwd: ws });
  await defaultRunner("git", ["config", "user.name", "t"], { cwd: ws });
  fs.writeFileSync(path.join(ws, "kernel.py"), "v = 0\n");
  const log = path.join(ws, "..", `perf-${path.basename(ws)}.log`);
  const cfg = resolveConfig(
    {
      workspace: ws,
      noiseFloorPct: 1,
      commands: {
        // build writes metrics (from $TPS) into the package dir; perf prints them and logs which pkg ran
        build: 'mkdir -p {pkg} && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json',
        perf: `cat {pkg}/m.json; echo {pkg} >> ${log}`,
        ...(over.commands ?? {}),
      },
    },
    { cwd: ws },
  );
  const git = new Git(defaultRunner, ws);
  await git.commitAll("init");
  await git.excludeLocally(".loom-distro");
  const ledger = new Ledger(cfg.ledgerPath);
  const trace = new Trace(cfg.traceDir, { session: "t" });
  const deps = { cfg, run: over.runner ?? defaultRunner, ledger, git, probe: { ...quiet, ...(over.probe ?? {}) }, trace, sleep: async () => {}, };
  const edit = (n: number) => fs.writeFileSync(path.join(ws, "kernel.py"), `v = ${n}\n`);
  const perfLog = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf-8").trim().split("\n") : []);
  return { ws, cfg, git, ledger, trace, deps, edit, perfLog };
}

test("the first trial is measured and becomes the champion", async () => {
  const s = await setup();
  const r = await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  assert.equal(r.status, "baseline");
  const st = readState(s.cfg.stateDir);
  assert.equal(st.champion?.label, "t1");
  assert.equal(st.champion?.metrics.dec_tps, 50);
  assert.equal(st.busy, undefined);
  assert.deepEqual(s.ledger.levers().map((l) => [l.lever, l.outcome]), [["baseline", "kept"]]);
});

test("a real win becomes the new champion and is committed", async () => {
  const s = await setup();
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "wider tile", env: { TPS: "54" } });
  assert.equal(r.status, "kept");
  assert.ok(r.comparisons!.dec_tps.deltaPct > 7);
  assert.equal(r.comparisons!.dec_tps.verdict, "better");
  const st = readState(s.cfg.stateDir);
  assert.equal(st.champion?.label, "t2");
  assert.equal((await s.git.changedFiles()).length, 0, "the kept change was committed");
  assert.match(r.summary, /KEPT/);
});

test("a clear win stops at the first look (3 pairs), interleaved ABBA: champion, trial, trial, champion, champion, trial", async () => {
  const s = await setup();
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  const champPkg = readState(s.cfg.stateDir).champion!.pkg!;
  s.edit(1);
  await loomTry(s.deps, { lever: "x", env: { TPS: "54" } });
  const calls = s.perfLog().slice(1); // skip the baseline's single run
  assert.equal(calls.length, 6, "3 pairs: a clear result does not pay for more");
  assert.deepEqual(calls.map((p) => p === champPkg), [true, false, false, true, true, false]);
});

test("a change inside the noise is rejected as noise; the champion and the working tree are untouched", async () => {
  const s = await setup();
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "tweak", env: { TPS: "50.2" } });
  assert.equal(r.status, "rejected");
  assert.match(r.cause!, /noise/);
  assert.equal(readState(s.cfg.stateDir).champion?.label, "t1");
  assert.equal(fs.readFileSync(path.join(s.ws, "kernel.py"), "utf-8"), "v = 1\n", "the edit is still there");
  const ref = await defaultRunner("git", ["rev-parse", "--verify", "refs/loom-distro/trials/t2"], { cwd: s.ws });
  assert.equal(ref.code, 0, "snapshot saved");
  assert.equal(s.ledger.levers().find((l) => l.lever === "tweak")!.outcome, "rejected");
});

test("a regression is rejected and the gate is never run (cheapest first)", async () => {
  const gateRan = path.join(tmp(), "gate-ran");
  const s = await setup({ commands: { gate: `touch ${gateRan}; echo '{"verdict":"PASS"}'` } });
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "bad", env: { TPS: "45" } });
  assert.equal(r.status, "rejected");
  assert.ok(!r.stages.some((x) => x.name === "gate"));
});

test("a win that fails its gate is rejected, with the gate's output as the cause", async () => {
  const s = await setup({ commands: { gate: `echo '{"verdict":"FAIL","bad":2}'; exit 1` } });
  // baseline also gates (no champion yet), so make that one pass by using a first-run flag file
  await loomTry({ ...s.deps, cfg: { ...s.cfg, commands: { ...s.cfg.commands, gate: undefined } } }, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "fast but wrong", env: { TPS: "56" } });
  assert.equal(r.status, "rejected");
  assert.match(r.cause!, /^gate:/);
  assert.equal(readState(s.cfg.stateDir).champion?.label, "t1");
});

test("gate control: a gate that crashes for the champion too is the environment's fault: unmeasured, an infra event, resubmittable", async () => {
  const runs = path.join(tmp(), "gate-runs");
  // Like t65 on rig2: the gate's own setup fails whatever the package (a tool missing on the box), no verdict printed.
  const s = await setup({ commands: { gate: `echo {pkg} >> ${runs}; echo 'RuntimeError: loom-kb not found: set LOOM_KB_ROOT' >&2; exit 1` } });
  await loomTry({ ...s.deps, cfg: { ...s.cfg, commands: { ...s.cfg.commands, gate: undefined } } }, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "win", env: { TPS: "56" } });
  assert.equal(r.status, "unmeasured", r.summary);
  assert.match(r.cause!, /^gate: .*loom-kb not found.*\[infrastructure: the champion t1 fails this gate the same way/s);
  assert.equal(fs.readFileSync(runs, "utf-8").trim().split("\n").length, 2, "the candidate's run, then the champion's control run");
  assert.match(fs.readFileSync(path.join(s.cfg.stateDir, "events.jsonl"), "utf-8"), /"type":"infra","text":"t2 win: the gate crashed on the environment/);
  assert.match(s.ledger.latest("t2")!.verdict!, /^could not measure: gate:/);
  assert.equal(s.ledger.levers().find((l) => l.lever === "win"), undefined, "no lever verdict");
  assert.equal(findRepeat(s.ledger, s.ledger.latest("t2")!.conditions!.hash!), undefined, "the same source may be submitted again");
  assert.equal(readState(s.cfg.stateDir).champion?.label, "t1");
  assert.ok(!fs.existsSync(path.join(s.cfg.stateDir, "trees", "t2-control")), "the control tree is removed");
});

test("gate control: a crash only the candidate's source causes is the candidate's: rejected", async () => {
  // The gate reads the trial's source ({src}): the candidate's kernel.py makes it crash, the champion's passes.
  const s = await setup({ commands: { gate: `if grep -q "v = 1" {src}/kernel.py; then echo 'Traceback: IndexError' >&2; exit 1; else echo '{"verdict":"PASS"}'; fi` } });
  await loomTry({ ...s.deps, cfg: { ...s.cfg, commands: { ...s.cfg.commands, gate: undefined } } }, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "crashes the gate", env: { TPS: "56" } });
  assert.equal(r.status, "rejected", r.summary);
  assert.doesNotMatch(r.cause!, /infrastructure/);
  assert.ok(!fs.existsSync(path.join(s.cfg.stateDir, "events.jsonl")) || !/"type":"infra"/.test(fs.readFileSync(path.join(s.cfg.stateDir, "events.jsonl"), "utf-8")));
});

test("gate control: a gate verdict (FAIL) is final, no control run; with gateControl off a crash is rejected as before", async () => {
  const runs = path.join(tmp(), "gate-runs");
  const s = await setup({ commands: { gate: `echo {pkg} >> ${runs}; echo '{"verdict":"FAIL"}'; exit 1` } });
  await loomTry({ ...s.deps, cfg: { ...s.cfg, commands: { ...s.cfg.commands, gate: undefined } } }, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  assert.equal((await loomTry(s.deps, { lever: "wrong", env: { TPS: "56" } })).status, "rejected");
  assert.equal(fs.readFileSync(runs, "utf-8").trim().split("\n").length, 1, "no control run after a verdict");
  s.edit(2);
  const crash = { ...s.cfg, commands: { ...s.cfg.commands, gate: "echo 'ModuleNotFoundError: no module named x' >&2; exit 1" }, quality: { ...s.cfg.quality, gateControl: false } };
  assert.equal((await loomTry({ ...s.deps, cfg: crash }, { lever: "off", env: { TPS: "57" } })).status, "rejected");
});

test("gate control: scenarios that crash for the champion too are unmeasured", async () => {
  const s = await setup({ commands: { scenarios: "echo 'ConnectionRefusedError: [Errno 111] Connection refused' >&2; exit 1" } });
  await loomTry({ ...s.deps, cfg: { ...s.cfg, commands: { ...s.cfg.commands, scenarios: undefined } } }, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "win", env: { TPS: "56" } });
  assert.equal(r.status, "unmeasured", r.summary);
  assert.match(r.cause!, /^scenarios: .*Connection refused.*\[infrastructure: the champion t1 fails this scenarios the same way/s);
});

test("a build failure stops right there, before any later stage", async () => {
  const s = await setup({ commands: { build: "echo 'ImportError: no module foo' >&2; exit 2" } });
  const r = await loomTry(s.deps, { lever: "broken" });
  assert.equal(r.status, "failed");
  assert.deepEqual(r.stages.map((x) => x.name), ["build"]);
  assert.match(r.cause!, /ImportError/);
});

test("a kernel over its VGPR budget is rejected before any benchmark", async () => {
  const fixture = new URL("./fixtures/compile-report.json", import.meta.url).pathname;
  const s = await setup({ commands: { compile: `cp ${fixture} {report}` } });
  const r = await loomTry(s.deps, { lever: "far-merge", env: { TPS: "50" }, kernels: ["g_ink_attention_flash2_swa"] });
  assert.equal(r.status, "rejected");
  assert.match(r.cause!, /VGPR 255 > budget 216/);
  assert.ok(!r.stages.some((x) => x.name === "perf"));
  assert.equal(s.perfLog().length, 0);
});

test("the exact same source and env is a repeat: no stages, the earlier verdict", async () => {
  const s = await setup();
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  const again = await loomTry(s.deps, { lever: "baseline again", env: { TPS: "50" } });
  assert.equal(again.status, "repeat");
  assert.equal(again.stages.length, 0);
  assert.match(again.summary, /already tried/);
  assert.equal(s.perfLog().length, 1);
});

test("if someone else is on the GPU, nothing is built or changed", async () => {
  const foreign: Proc = { pid: 999, ppid: 1, etimes: 7200, comm: "loom-serve", args: "loom-serve" };
  const s = await setup({ probe: { procs: async () => [foreign] } });
  const r = await loomTry(s.deps, { lever: "x" });
  assert.equal(r.status, "refused");
  assert.match(r.summary, /pid 999.*not ours/);
  assert.equal(s.perfLog().length, 0);
  assert.equal(readState(s.cfg.stateDir).trialSeq, undefined, "no trial consumed");
  assert.equal(fs.existsSync(path.join(s.cfg.stateDir, "pkgs")), false);
});

test("a hot GPU is not measured", async () => {
  const s = await setup({ probe: { tempC: () => 85 } });
  const r = await loomTry({ ...s.deps, cfg: { ...s.cfg, thermal: { maxStartC: 60, timeoutS: 20 } } }, { lever: "x" });
  assert.equal(r.status, "failed");
  assert.match(r.cause!, /GPU stayed at 85C/);
});

test("servers a trial started are stopped; ones that were already there, or someone else's that appeared meanwhile, are not", async () => {
  const killed: string[] = [];
  let listing = 0;
  // Pids that do not exist here, so ownership is judged by ancestry: "mid" descends from this process (its trial
  // started it), "foreign" appeared meanwhile but belongs to someone else, and must survive.
  const pre: Proc = { pid: 999_999_10, ppid: 1, etimes: 5, comm: "loom-serve", args: "x" };
  const shellP: Proc = { pid: 999_999_55, ppid: process.pid, etimes: 1, comm: "bash", args: "" };
  const mid: Proc = { pid: 999_999_77, ppid: 999_999_55, etimes: 1, comm: "llama-server", args: "y" };
  const foreign: Proc = { pid: 999_999_88, ppid: 1, etimes: 1, comm: "loom-serve", args: "another session's calibration" };
  const runner: Runner = async (cmd, args, opts) => {
    if (cmd === "ps") {
      listing++;
      const procs = listing === 1 ? [pre] : [pre, shellP, mid, foreign];
      return { code: 0, stdout: procs.map((p) => `${p.pid} ${p.ppid} ${p.etimes} ${p.comm} ${p.args}`).join("\n"), stderr: "", timedOut: false };
    }
    if (cmd === "kill") {
      killed.push(args.join(" "));
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    }
    return defaultRunner(cmd, args, opts);
  };
  // the pre-existing server is "ours" for preflight purposes here: the point is what cleanup stops
  const s = await setup({ runner, probe: { procs: async () => [] } });
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  assert.deepEqual(killed, ["-TERM 99999977"]);
});

test("stages and decisions are written to the trace with their full output", async () => {
  const s = await setup();
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  const evs = s.trace.events();
  assert.deepEqual(evs.filter((e) => e.type === "stage").map((e) => e.name), ["build", "perf"]);
  assert.ok(evs.some((e) => e.type === "decision" && e.what === "baseline"));
  const perf = evs.find((e) => e.type === "stage" && e.name === "perf")!;
  assert.equal(perf.trial, "t1");
});

test("only the champion's and the frozen baseline's package directories survive garbage collection", async () => {
  const s = await setup();
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  await loomTry(s.deps, { lever: "worse", env: { TPS: "40" } });
  s.edit(2);
  await loomTry(s.deps, { lever: "better", env: { TPS: "56" } });
  const dirs = fs.readdirSync(path.join(s.cfg.stateDir, "pkgs")).sort();
  const st = readState(s.cfg.stateDir);
  assert.deepEqual(dirs, [path.basename(st.champion!.pkg!), path.basename(st.baseline!.pkg!)].sort());
});

test("releaseFinished: a finished champion's package survives garbage collection until a release (t37 was pruned when t42 was kept)", async () => {
  for (const on of [true, false]) {
    const s = await setup();
    s.cfg.autoRelease = { ...s.cfg.autoRelease, enabled: true, releaseFinished: on, holdWhileTesting: false };
    await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
    s.edit(1);
    await loomTry(s.deps, { lever: "better", env: { TPS: "56" } });
    const finished = path.basename(readState(s.cfg.stateDir).champion!.pkg!);
    new Ledger(s.cfg.ledgerPath).append({ kind: "task", label: "finish", verdict: "PASS", evidence: "t2", pkg: finished } as any);
    s.edit(2);
    await loomTry(s.deps, { lever: "best", env: { TPS: "62" } });
    assert.equal(readState(s.cfg.stateDir).champion!.label, "t3");
    assert.equal(fs.existsSync(path.join(s.cfg.stateDir, "pkgs", finished)), on, `releaseFinished ${on}`);
  }
});

test("autoRelease.main: the last dev release's package survives garbage collection (its main check needs it after newer keeps)", async () => {
  const s = await setup();
  s.cfg.autoRelease = { ...s.cfg.autoRelease, enabled: true, releaseFinished: false, main: { enabled: true } };
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  await loomTry(s.deps, { lever: "better", env: { TPS: "56" } });
  const released = path.basename(readState(s.cfg.stateDir).champion!.pkg!);
  new Ledger(s.cfg.ledgerPath).append({ kind: "task", label: "release-dev", verdict: "PASS", evidence: "t2", pkg: released, sha: "4781bf2b" } as any);
  s.edit(2);
  await loomTry(s.deps, { lever: "best", env: { TPS: "62" } });
  assert.equal(readState(s.cfg.stateDir).champion!.label, "t3");
  assert.ok(fs.existsSync(path.join(s.cfg.stateDir, "pkgs", released)));
});

function scripted(s: Awaited<ReturnType<typeof setup>>, values: { champ: number[]; trial: number[] }) {
  const vf = path.join(s.ws, "..", `values-${path.basename(s.ws)}.json`);
  fs.writeFileSync(vf, JSON.stringify(values));
  const counters = path.join(s.ws, "..", `counters-${path.basename(s.ws)}`);
  const script = new URL("./fixtures/scripted-perf.mjs", import.meta.url).pathname;
  return { cmd: `node ${script} {pkg} {workspace}/.loom-distro/state.json ${vf} ${counters}`, count: (arm: string) => Number(fs.existsSync(path.join(counters, arm)) ? fs.readFileSync(path.join(counters, arm), "utf-8") : 0) };
}

test("data that cannot separate a change from noise is inconclusive after looks at 3, 6 and 10 pairs, and nothing is kept", async () => {
  const s0 = await setup();
  await loomTry(s0.deps, { lever: "baseline", env: { TPS: "50" } });
  const noisy = [44, 56, 49, 53, 47, 57, 51, 46, 55, 50];
  const sc = scripted(s0, { champ: noisy, trial: [...noisy].reverse().map((v) => v + 0.3) });
  // Noise everywhere, not one transient run: the outlier re-measure is off here so the looks alone are tested.
  const deps = { ...s0.deps, cfg: { ...s0.cfg, measure: { ...s0.cfg.measure, outlierPct: 0 }, commands: { ...s0.cfg.commands, perf: sc.cmd } } };
  s0.edit(1);
  // A distinct package (TPS is baked in), so it is measured; the scripted perf decides the numbers.
  const r = await loomTry(deps, { lever: "tweak", env: { TPS: "50.1" } });
  assert.equal(r.status, "inconclusive");
  assert.equal(sc.count("trial"), 10, "escalated to 10 rounds");
  assert.equal(sc.count("champ"), 10);
  assert.match(r.summary, /INCONCLUSIVE/);
  assert.match(r.cause!, /cannot be resolved better than/);
  assert.equal(readState(s0.cfg.stateDir).champion?.label, "t1", "champion unchanged");
  assert.equal(s0.ledger.levers().find((l) => l.lever === "tweak")!.outcome, "inconclusive");
});

test("a clear result stops at 3 pairs: no escalation when the first look decides", async () => {
  const s0 = await setup();
  await loomTry(s0.deps, { lever: "baseline", env: { TPS: "50" } });
  const sc = scripted(s0, { champ: [50, 50.1, 49.9, 50, 50.1, 49.9], trial: [53, 53.1, 52.9, 53, 53.1, 52.9] });
  const deps = { ...s0.deps, cfg: { ...s0.cfg, commands: { ...s0.cfg.commands, perf: sc.cmd } } };
  s0.edit(1);
  const r = await loomTry(deps, { lever: "win", env: { TPS: "53" } });
  assert.equal(r.status, "kept");
  assert.equal(sc.count("trial"), 3);
  assert.match(r.summary, /dec_tps: 50\.\d\d -> 53\.\d\d \(\+[56]\.\d\d% \[\+[56]\.\d\d%, \+[56]\.\d\d%\], better, n=3\)/);
});

const flat = (v: number, n = 10) => Array.from({ length: n }, (_, i) => v + (i % 2) * 0.05);

test("a very large win is re-measured in the opposite order and kept only if the two measurements agree", async () => {
  const s0 = await setup();
  await loomTry(s0.deps, { lever: "baseline", env: { TPS: "50" } });
  const sc = scripted(s0, { champ: flat(50), trial: flat(60) }); // +20%: above the 10% ceiling
  const deps = { ...s0.deps, cfg: { ...s0.cfg, commands: { ...s0.cfg.commands, perf: sc.cmd } } };
  s0.edit(1);
  const r = await loomTry(deps, { lever: "big win", env: { TPS: "60" } });
  assert.equal(r.status, "kept");
  assert.deepEqual(r.stages.map((x) => x.name), ["build", "perf", "confirm"]);
  assert.equal(sc.count("trial"), 7, "3 pairs decide, then 4 to confirm");
  const st = readState(s0.cfg.stateDir);
  assert.ok(Math.abs(st.largestKeptGainPct! - 20) < 0.5);
  assert.ok(Math.abs(st.claimed!.dec_tps - 1.2) < 0.01);
});

test("a large win that does not reproduce in the opposite order is rejected as a likely measurement artifact", async () => {
  const s0 = await setup();
  await loomTry(s0.deps, { lever: "baseline", env: { TPS: "50" } });
  const sc = scripted(s0, { champ: flat(50), trial: [...flat(60, 3), ...flat(52, 4)] }); // +20% first, then +4%
  const deps = { ...s0.deps, cfg: { ...s0.cfg, commands: { ...s0.cfg.commands, perf: sc.cmd } } };
  s0.edit(1);
  const r = await loomTry(deps, { lever: "too good", env: { TPS: "60" } });
  assert.equal(r.status, "rejected");
  assert.match(r.cause!, /^confirm: unconfirmed: first measured \+\d+\.\d+%, the confirmation in the opposite order measured \+\d+\.\d+%.*likely a measurement artifact/);
  assert.ok(!r.stages.some((x) => x.name === "gate"), "no gate is spent on an unconfirmed win");
  assert.equal(readState(s0.cfg.stateDir).champion?.label, "t1");
});

test("confirm accepts two same-sign double-digit wins within tolerance (inkling2 t129: +13.16% then +11.81%)", async () => {
  const { confirmCheck } = await import("../lib/measure.ts");
  const s0 = await setup();
  await loomTry(s0.deps, { lever: "baseline", env: { TPS: "100" } });
  // +13.16% on first 3 pairs, +11.81% on 4 opposite-order confirmation pairs (1.35pp apart; previously rejected by 10% relative rule)
  const sc = scripted(s0, { champ: flat(100), trial: [...flat(113.165, 3), ...flat(111.815, 4)] });
  const deps = { ...s0.deps, cfg: { ...s0.cfg, commands: { ...s0.cfg.commands, perf: sc.cmd } } };
  s0.edit(1);
  const r = await loomTry(deps, { lever: "intuit dspark drafter", env: { TPS: "113" } });
  assert.equal(r.status, "kept", r.summary);
  assert.deepEqual(r.stages.map((x) => x.name), ["build", "perf", "confirm"]);
  assert.match(r.stages.find((x) => x.name === "confirm")?.detail ?? "", /confirmed: \+13\.16% then \+11\.81%/);

  // Direct unit check on confirmCheck: CI overlap, absolute tolerance, and rejection on noise/opposite-sign/huge drop.
  const mk = (verdict: "better" | "noise" | "worse", deltaPct: number, lo = deltaPct, hi = deltaPct) => ({
    verdict,
    pairs: 3,
    dropped: 0,
    reason: "",
    comparisons: { dec_tps: { base: 100, cand: 100 + deltaPct, deltaPct, ciLowPct: lo, ciHighPct: hi, resolvablePct: 0.5, pairs: 3, verdict } },
  });
  assert.equal(confirmCheck(mk("better", 13.16), mk("better", 11.81), s0.cfg).ok, true, "13.16 vs 11.81 confirms");
  assert.equal(confirmCheck(mk("better", 20), mk("better", 4), s0.cfg).ok, false, "20 vs 4 still rejected as artifact");
  assert.equal(confirmCheck(mk("better", 13.16), mk("noise", 0.3), s0.cfg).ok, false, "noise does not confirm");
  assert.equal(confirmCheck(mk("better", 13.16), mk("worse", -2.0), s0.cfg).ok, false, "opposite sign does not confirm");
  assert.equal(confirmCheck(mk("better", 18, 13, 23), mk("better", 12, 9, 15), s0.cfg).ok, true, "overlapping 95% CIs confirm");
});

test("a win more than twice the largest previous win is also confirmed, even below the ceiling", async () => {
  const s0 = await setup();
  await loomTry(s0.deps, { lever: "baseline", env: { TPS: "50" } });
  const a = scripted(s0, { champ: flat(50), trial: flat(52) }); // +4%: kept without confirmation
  const depsA = { ...s0.deps, cfg: { ...s0.cfg, commands: { ...s0.cfg.commands, perf: a.cmd } } };
  s0.edit(1);
  const r1 = await loomTry(depsA, { lever: "small", env: { TPS: "52" } });
  assert.equal(r1.status, "kept");
  assert.ok(!r1.stages.some((x) => x.name === "confirm"));
  const b = scripted(s0, { champ: flat(52), trial: flat(57) }); // +9.6%: below 10% but more than 2 x 4%
  const depsB = { ...s0.deps, cfg: { ...s0.cfg, commands: { ...s0.cfg.commands, perf: b.cmd } } };
  s0.edit(2);
  const r2 = await loomTry(depsB, { lever: "bigger", env: { TPS: "57" } });
  assert.equal(r2.status, "kept");
  assert.ok(r2.stages.some((x) => x.name === "confirm"));
});

test("the frozen baseline package survives garbage collection, for the audit", async () => {
  const s0 = await setup();
  await loomTry(s0.deps, { lever: "baseline", env: { TPS: "50" } });
  const baseline = readState(s0.cfg.stateDir).baseline!.pkg!;
  s0.edit(1);
  await loomTry(s0.deps, { lever: "better", env: { TPS: "56" } });
  s0.edit(2);
  await loomTry(s0.deps, { lever: "better again", env: { TPS: "62" } });
  assert.ok(fs.existsSync(baseline), "baseline package kept");
});

test("a borderline change gets more pairs: undecided at 3, decided at 6", async () => {
  const s0 = await setup();
  await loomTry(s0.deps, { lever: "baseline", env: { TPS: "50" } });
  // +3% with one pair at +0.5%: the 99% look at 3 pairs cannot exclude a small effect; 6 pairs at 95% can
  const sc = scripted(s0, { champ: [50, 50, 50, 50, 50, 50], trial: [51.5, 50.25, 51.5, 51.6, 51.4, 51.5] });
  const deps = { ...s0.deps, cfg: { ...s0.cfg, commands: { ...s0.cfg.commands, perf: sc.cmd } } };
  s0.edit(1);
  const r = await loomTry(deps, { lever: "borderline", env: { TPS: "51" } });
  assert.equal(sc.count("trial"), 6);
  assert.equal(r.status, "kept");
});

import { freeze, findRepeat, runFrozen, trialHash } from "../lib/trial.ts";

test("frozen source: edits made after submission do not reach the build, and the champion is what was measured", async () => {
  // the build reads the frozen copy via {src}, and records what it saw
  const s0 = await setup({ commands: { build: 'mkdir -p {pkg} && cp {src}/kernel.py {pkg}/seen.py && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json' } });
  await loomTry(s0.deps, { lever: "baseline", env: { TPS: "50" } });
  s0.edit(1); // the change under test
  const input = { lever: "v1", env: { TPS: "56" } };
  const frozen = await freeze(s0.deps, input, await trialHash(s0.git, input));
  s0.edit(2); // the agent keeps working while the trial waits or runs
  const r = await runFrozen(s0.deps, input, frozen);
  assert.equal(r.status, "kept");
  const st = readState(s0.cfg.stateDir);
  assert.equal(fs.readFileSync(path.join(st.champion!.pkg!, "seen.py"), "utf-8"), "v = 1\n", "the build saw the submitted source");
  const committed = await defaultRunner("git", ["show", "HEAD:kernel.py"], { cwd: s0.ws });
  assert.equal(committed.stdout, "v = 1\n", "the champion commit is what was measured");
  assert.equal(fs.readFileSync(path.join(s0.ws, "kernel.py"), "utf-8"), "v = 2\n", "the newer edit is still in the working tree");
  assert.deepEqual(await s0.git.changedFiles(), ["kernel.py"], "and shows as uncommitted");
  assert.equal(fs.existsSync(path.join(s0.cfg.stateDir, "trees", frozen.trial)), false, "the frozen copy is cleaned up");
});

test("keeping a champion applies only the trial's own changes: files other agents committed after the freeze survive", async () => {
  const s0 = await setup();
  const sh = (cmd: string) => defaultRunner("bash", ["-c", cmd], { cwd: s0.ws });
  await loomTry(s0.deps, { lever: "baseline", env: { TPS: "50" } });
  // Another agent commits a note between the champion and the freeze.
  fs.writeFileSync(path.join(s0.ws, "KNOWLEDGE.md"), "k1\n");
  fs.writeFileSync(path.join(s0.ws, "old.py"), "x\n");
  await sh("git add KNOWLEDGE.md old.py && git commit -q -m 'notes (other agent)'");
  // The trial: an edit and a deletion, uncommitted.
  s0.edit(1);
  fs.rmSync(path.join(s0.ws, "old.py"));
  const input = { lever: "v1", env: { TPS: "56" } };
  const frozen = await freeze(s0.deps, input, await trialHash(s0.git, input));
  // While it waits or runs: other agents commit a new file and edit the note again; the worker keeps editing.
  fs.writeFileSync(path.join(s0.ws, "RUNBOOK.md"), "run\n");
  fs.writeFileSync(path.join(s0.ws, "KNOWLEDGE.md"), "k2\n");
  await sh("git add RUNBOOK.md KNOWLEDGE.md && git commit -q -m 'runbook (other agent)'");
  s0.edit(2);
  const r = await runFrozen(s0.deps, input, frozen);
  assert.equal(r.status, "kept");
  const show = async (f: string) => (await defaultRunner("git", ["show", `HEAD:${f}`], { cwd: s0.ws })).stdout;
  assert.equal(await show("RUNBOOK.md"), "run\n", "a file committed after the freeze is not deleted");
  assert.equal(await show("KNOWLEDGE.md"), "k2\n", "a file edited after the freeze is not reverted");
  assert.equal(await show("kernel.py"), "v = 1\n", "the trial's change is what was measured");
  assert.equal((await defaultRunner("git", ["cat-file", "-e", "HEAD:old.py"], { cwd: s0.ws })).code !== 0, true, "the trial's deletion is kept");
  assert.equal(fs.readFileSync(path.join(s0.ws, "kernel.py"), "utf-8"), "v = 2\n", "the working tree is left alone");
  assert.deepEqual(await s0.git.changedFiles(), ["kernel.py"], "only the worker's newer edit shows as uncommitted");
});

test("a rejected trial's ref is what was measured, not later edits", async () => {
  const s0 = await setup();
  await loomTry(s0.deps, { lever: "baseline", env: { TPS: "50" } });
  s0.edit(1);
  const input = { lever: "worse", env: { TPS: "40" } };
  const frozen = await freeze(s0.deps, input, await trialHash(s0.git, input));
  s0.edit(2);
  const r = await runFrozen(s0.deps, input, frozen);
  assert.equal(r.status, "rejected");
  const atRef = await defaultRunner("git", ["show", `refs/loom-distro/trials/${frozen.trial}:kernel.py`], { cwd: s0.ws });
  assert.equal(atRef.stdout, "v = 1\n");
});

test("trial ids are allocated at submission, and a queued submission counts as a repeat", async () => {
  const s0 = await setup();
  const input = { lever: "x", env: { TPS: "50" } };
  const hash = await trialHash(s0.git, input);
  const a = await freeze(s0.deps, input, hash);
  const b = await freeze(s0.deps, { lever: "y" }, await trialHash(s0.git, { lever: "y" }));
  assert.deepEqual([a.trial, b.trial], ["t1", "t2"]);
  assert.match(findRepeat(s0.ledger, hash, [{ trial: a.trial, hash }])!, /already queued as t1/);
});

test("the 'measuring' marker is set during the perf stage and cleared afterwards", async () => {
  const probeFile = path.join(tmp(), "measuring.log");
  const s0 = await setup({ commands: { perf: `node -e 'const s=JSON.parse(require("fs").readFileSync("{workspace}/.loom-distro/state.json"));require("fs").appendFileSync("${probeFile}", (s.measuring ? s.measuring.stage : "none") + "\\n")'; cat {pkg}/m.json` } });
  await loomTry(s0.deps, { lever: "baseline", env: { TPS: "50" } });
  s0.edit(1);
  await loomTry(s0.deps, { lever: "x", env: { TPS: "56" } }); // +12%: also triggers the confirm stage
  const seen = fs.readFileSync(probeFile, "utf-8").trim().split("\n");
  assert.deepEqual([...new Set(seen.slice(1))], ["perf", "confirm"], "every timed run saw the marker of its stage; none ran unmarked");
  assert.equal(readState(s0.cfg.stateDir).measuring, undefined);
});

test("audit: when every kept gain was real, the claims hold up against the frozen baseline", async () => {
  const s0 = await setup();
  const deps = { ...s0.deps, cfg: { ...s0.cfg, measure: { ...s0.cfg.measure, audit: { everyKeeps: 2, rounds: 3 } } } };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });
  s0.edit(1);
  await loomTry(deps, { lever: "a", env: { TPS: "52" } });
  s0.edit(2);
  const r = await loomTry(deps, { lever: "b", env: { TPS: "54.08" } });
  assert.equal(r.status, "kept");
  assert.ok(r.stages.some((x) => x.name === "audit"));
  assert.match(r.summary, /audit: dec_tps: kept changes claimed \+8\.\d\d% in total; measured against baseline t1 now: \+8\.\d\d% .*\(claims hold up\)/);
  assert.equal(readState(s0.cfg.stateDir).keepsSinceAudit, 0);
  assert.match(fs.readFileSync(s0.cfg.ledgerPath, "utf-8"), /"label":"audit"/);
});

test("audit: a measurement that flattered every candidate shows up as a shortfall", async () => {
  // perf that reads 2% high for whatever is not the current champion: each comparison overstates the candidate
  const biased = `node -e 'const fs=require("fs");const s=JSON.parse(fs.readFileSync("{workspace}/.loom-distro/state.json"));const m=JSON.parse(fs.readFileSync("{pkg}/m.json"));const champ=s.champion&&s.champion.pkg;if(champ&&champ!=="{pkg}")m.dec_tps*=1.02;console.log(JSON.stringify(m))'`;
  const s0 = await setup({ commands: { perf: biased } });
  const deps = { ...s0.deps, cfg: { ...s0.cfg, measure: { ...s0.cfg.measure, audit: { everyKeeps: 2, rounds: 3 } } } };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });
  s0.edit(1);
  await loomTry(deps, { lever: "a", env: { TPS: "51" } }); // truly +2%, measured +4%
  s0.edit(2);
  const r = await loomTry(deps, { lever: "b", env: { TPS: "52" } }); // truly +2%, measured +4%
  assert.equal(r.status, "kept");
  assert.match(r.summary, /claimed \+8\.\d\d% in total; measured against baseline t1 now: \+1\.\d\d%.*points of the claimed gain did not hold up/);
});

test("with a profile command, the result carries a per-kernel table against the champion, and the champion's profile is cached", async () => {
  // the build writes HAL-style statistics into the package: attention gets faster as TPS rises
  const build = 'mkdir -p {pkg} && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json && A=$(awk "BEGIN{print 3000/${TPS:-50}}") && printf "dispatch_function_total=%s ms\\n  session=1 dispatch g_attn  count=96 total=%s ms avg=1 us\\n  session=1 dispatch g_mv  count=240 total=30 ms avg=1 us\\n" $(awk "BEGIN{print $A+30}") $A > {pkg}/stats.txt';
  const profiled = path.join(tmp(), "profiled.log");
  const s0 = await setup({ commands: { build, profile: `echo {pkg} >> ${profiled}; cat {pkg}/stats.txt` } });
  await loomTry(s0.deps, { lever: "baseline", env: { TPS: "50" } });
  s0.edit(1);
  const r = await loomTry(s0.deps, { lever: "faster attention", env: { TPS: "60" } }); // above the ceiling: also confirmed
  assert.equal(r.status, "kept");
  assert.match(r.summary, /profile:\nprofile dec: GPU busy [^\n]+\n[\s\S]*?GPU time in profile: 80\.00 ms \(champion 90\.00 ms\)\ntop kernels \(change vs champion\):\n  g_attn: 63% of GPU time, 96 calls -17%\n  g_mv: 38% of GPU time, 240 calls \+0%/);
  assert.equal(fs.readFileSync(profiled, "utf-8").trim().split("\n").length, 2, "baseline profiled once (cached), the trial once");
});

test("the packages directory exists before the build, so a build may write its log beside {pkg}", async () => {
  const s0 = await setup({ commands: { build: 'echo building > {pkg}.build.log && mkdir -p {pkg} && echo "{\\"dec_tps\\": 50}" > {pkg}/m.json' } });
  const r = await loomTry(s0.deps, { lever: "baseline" });
  assert.equal(r.status, "baseline", r.summary);
});

test("a trial that failed for an infrastructure reason does not block retrying the same source", async () => {
  const marker = path.join(tmp(), "fixed");
  const s0 = await setup({ commands: { build: `test -f ${marker} || { echo "toolchain broken" >&2; exit 1; }; mkdir -p {pkg} && echo '{"dec_tps": 50}' > {pkg}/m.json` } });
  const first = await loomTry(s0.deps, { lever: "baseline" });
  assert.equal(first.status, "failed");
  fs.writeFileSync(marker, "");
  const again = await loomTry(s0.deps, { lever: "baseline" });
  assert.equal(again.status, "baseline", again.summary);
  assert.match(fs.readFileSync(s0.cfg.ledgerPath, "utf-8"), /"verdict":"failed: build:/);
});

test("a rejected trial that asks for a profile gets its table (profiled before its package is cleaned up); one that does not, is not profiled", async () => {
  const build = 'mkdir -p {pkg} && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json && printf "dispatch_function_total=10 ms\\n  session=1 dispatch g_k  count=1 total=10 ms avg=1 us\\n" > {pkg}/stats.txt';
  const s0 = await setup({ commands: { build, profile: "cat {pkg}/stats.txt" } });
  await loomTry(s0.deps, { lever: "baseline", env: { TPS: "50" } });
  s0.edit(1);
  const r = await loomTry(s0.deps, { lever: "worse", env: { TPS: "40" }, profile: true });
  assert.equal(r.status, "rejected");
  assert.match(r.summary, /profile:\nprofile dec: GPU busy [^\n]+\n[\s\S]*?GPU time in profile: 10\.00 ms \(champion 10\.00 ms\)/);
  assert.ok(r.stages.find((x) => x.name === "profile")!.ok);
  s0.edit(2);
  const plain = await loomTry(s0.deps, { lever: "worse again", env: { TPS: "39" } });
  assert.equal(plain.status, "rejected");
  assert.ok(!plain.stages.some((x) => x.name === "profile"), "a rejection that did not ask is not profiled (15-73 s saved)");
});

import { effectiveKnobs } from "../lib/trial.ts";

test("knobs: the build template's defaults, overridden by the trial's env", () => {
  const tpl = "MOE_R=${MOE_R:-4} PROPOSE_HEAD=${PROPOSE_HEAD:-q4_0} python build.py --draft-depth ${DEPTH:-3}";
  assert.deepEqual(effectiveKnobs(tpl, { DEPTH: "1" }), { MOE_R: "4", PROPOSE_HEAD: "q4_0", DEPTH: "1" });
  assert.deepEqual(effectiveKnobs(undefined, { X: "1" }), { X: "1" });
});

test("every trial row carries what a lever card needs: principle, hypothesis, mechanism, knobs, scope, profile top, gate", async () => {
  const build = 'mkdir -p {pkg} && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json && printf "dispatch_function_total=10 ms\\n  session=1 dispatch g_moe  count=1 total=7 ms avg=1 us\\n  session=1 dispatch g_attn  count=1 total=3 ms avg=1 us\\n" > {pkg}/stats.txt';
  const s0 = await setup({ commands: { build, profile: "cat {pkg}/stats.txt", gate: "echo '{\"verdict\":\"PASS\"}'" } });
  await loomTry(s0.deps, { lever: "baseline", env: { TPS: "50" } });
  s0.edit(1);
  await loomTry(s0.deps, { lever: "f16 combine", principle: "precision", hypothesis: "combine is bandwidth-bound on f32", mechanism: "halves bytes moved in the combine", env: { TPS: "54" } });
  const row = s0.ledger.query({ kind: "variant" }).at(-1)!;
  assert.equal(row.principle, "precision");
  assert.equal(row.mechanism, "halves bytes moved in the combine");
  assert.deepEqual(row.knobs, { TPS: "54" });
  assert.deepEqual(row.scope, ["kernel.py"]);
  assert.deepEqual(row.profileTop!.map((k) => [k.name, k.sharePct]), [["g_moe", 70], ["g_attn", 30]]);
  assert.equal(row.gate, "pass");
});

test("guards: a short-decode win that slows long-context decode is rejected, one that does not is kept", async () => {
  // short decode comes from perf; the long-context number only from the guard's own command (as in real use)
  const build = 'mkdir -p {pkg} && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json && echo "{\\"dec32k_tps\\": ${LONG:-38}}" > {pkg}/long.json';
  const s0 = await setup({ commands: { build } });
  const guards = [{ name: "long32k", command: "cat {pkg}/long.json", marginPct: 2, pairs: 2, metrics: ["dec32k_tps"] }];
  const deps = { ...s0.deps, cfg: { ...s0.cfg, measure: { ...s0.cfg.measure, primary: ["dec_tps"], guards } } };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50", LONG: "38" } });
  s0.edit(1);
  const bad = await loomTry(deps, { lever: "short win, long loss", env: { TPS: "53", LONG: "35" } });
  assert.equal(bad.status, "rejected");
  assert.match(bad.cause!, /^guard long32k regressed: dec32k_tps -7\.\d\d%/);
  assert.ok(!bad.stages.some((x) => x.name === "gate"), "no gate spent on a change the guard rejects");
  s0.edit(2);
  const good = await loomTry(deps, { lever: "short win, long same", env: { TPS: "53", LONG: "38" } });
  assert.equal(good.status, "kept", good.summary);
  assert.match(good.summary, /guard long32k \(margin 2%, 2 pairs\): OK: dec32k_tps \+0\.00%/);
  // Both rows record their guard runs (name, verdict, pairs, seconds): what orders guards cheapest first next time.
  assert.deepEqual(s0.ledger.latest(bad.trial)!.guards!.map((g) => [g.name, g.verdict, g.pairs]), [["long32k", "regressed", 2]]);
  const run = s0.ledger.latest(good.trial)!.guards!;
  assert.deepEqual(run.map((g) => [g.name, g.verdict, g.pairs]), [["long32k", "ok", 2]]);
  assert.equal(typeof run[0].seconds, "number");
});

test("guards are not run for a candidate that is not winning (they cost real time)", async () => {
  const ran = path.join(tmp(), "guard-ran");
  const s0 = await setup();
  const deps = { ...s0.deps, cfg: { ...s0.cfg, measure: { ...s0.cfg.measure, guards: [{ name: "g", command: `touch ${ran}; cat {pkg}/m.json`, marginPct: 2, pairs: 2 }] } } };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });
  s0.edit(1);
  await loomTry(deps, { lever: "worse", env: { TPS: "45" } });
  assert.equal(fs.existsSync(ran), false);
});

test("a change that builds a package byte-identical to the champion's is a no-op: nothing is measured", async () => {
  const s = await setup();
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  const before = s.perfLog().length;
  s.edit(1); // a source edit the (fake) build does not use: same package bytes
  const r = await loomTry(s.deps, { lever: "ignored knob", env: { TPS: "50", UNUSED: "1" } });
  assert.equal(r.status, "rejected");
  assert.match(r.cause!, /^no-op: the built package is byte-identical/);
  assert.equal(s.perfLog().length, before, "no benchmark ran");
  assert.deepEqual(r.stages.map((x) => x.name), ["build"]);
});

test("every measured round is kept in the ledger row, with temperatures and start time", async () => {
  const s = await setup();
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  await loomTry(s.deps, { lever: "x", env: { TPS: "54" } });
  const row = s.ledger.query({ kind: "variant" }).at(-1)!;
  assert.equal(row.rounds?.length, 3);
  assert.deepEqual(row.rounds![0].c, { dec_tps: 50 });
  assert.deepEqual(row.rounds![0].t, { dec_tps: 54 });
  assert.equal(row.rounds![0].tc, 50);
  assert.ok(row.rounds![0].at);
});

test("one transient slow run in one arm is measured again instead of widening the interval", async () => {
  const s0 = await setup();
  await loomTry(s0.deps, { lever: "baseline", env: { TPS: "50" } });
  // ABBA: round 2 runs the trial first, and that run is 4.8% slow (the lab machine's transient slow mode).
  const sc = scripted(s0, { champ: [50, 50, 50, 50, 50, 50], trial: [50.1, 47.7, 50.1, 50.1, 50.1, 50.1] });
  const deps = { ...s0.deps, cfg: { ...s0.cfg, commands: { ...s0.cfg.commands, perf: sc.cmd } } };
  s0.edit(1);
  const r = await loomTry(deps, { lever: "tweak", env: { TPS: "50.1" } });
  assert.equal(r.status, "rejected");
  assert.match(r.cause!, /^noise/, "decided at the first look, as the clean data would be");
  assert.equal(sc.count("trial"), 4, "3 rounds plus 1 measured again");
  const perf = r.stages.find((x) => x.name === "perf")!;
  assert.match(perf.detail!, /1 round\(s\) measured again after an outlier run \(round 2\)/);
  const row = s0.ledger.query({ kind: "variant" }).at(-1)!;
  assert.deepEqual(row.rounds!.map((x) => x.t.dec_tps), [50.1, 50.1, 50.1], "the replacement, not the slow run, is in the ledger");
});

test("outlier rounds: a consistent effect is never flagged; one arm's transient run is; both arms slow is not", async () => {
  const { outlierRounds } = await import("../lib/measure.ts");
  const cfg = (await setup()).cfg;
  const r = (c: number, t: number) => ({ champ: { dec_tps: c }, trial: { dec_tps: t } });
  assert.deepEqual(outlierRounds([r(50, 55), r(50, 55.1), r(50, 54.9), r(50.2, 55)], cfg), [], "a real +10% moves every round alike");
  assert.deepEqual(outlierRounds([r(50, 50), r(50, 47.6), r(50, 50.1), r(50, 50)], cfg), [1]);
  assert.deepEqual(outlierRounds([r(50, 50), r(47.6, 47.7), r(50, 50.1)], cfg), [], "both arms slow keeps the ratio");
  assert.deepEqual(outlierRounds([r(50, 50), r(50, 47)], cfg), [], "too few rounds to judge");
});

test("a win that breaks a serving scenario is rejected with the scenario's first failures, after the gate passed", async () => {
  const s = await setup({ commands: { gate: 'echo \'{"verdict": "PASS"}\'', scenarios: `if [ "$TPS" = 55 ]; then echo '{"verdict": "FAIL", "failures": ["staggered: request 1 (4000 tokens) diverges from its alone output at character 0"]}'; exit 1; fi; echo '{"verdict": "PASS"}'` } });
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "faster but racy", env: { TPS: "55" } });
  assert.equal(r.status, "rejected");
  assert.match(r.cause!, /^scenarios: staggered: request 1 \(4000 tokens\) diverges/);
  assert.deepEqual(r.stages.map((x) => x.name).slice(-2), ["gate", "scenarios"]);
  assert.equal(readState(s.cfg.stateDir).champion?.label, "t1");
});

test("a regression never runs the scenarios (cheapest first)", async () => {
  const ran = path.join(tmp(), "scen-ran");
  const s = await setup({ commands: { scenarios: `touch ${ran}; echo '{"verdict": "PASS"}'` } });
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  await loomTry(s.deps, { lever: "slower", env: { TPS: "45" } });
  assert.ok(fs.existsSync(ran), "the baseline ran them once");
  fs.rmSync(ran);
  s.edit(2);
  await loomTry(s.deps, { lever: "slower still", env: { TPS: "44" } });
  assert.ok(!fs.existsSync(ran));
});

/**
 * Fix mode: the package records whether it is broken ($BROKEN at build time); the scenarios fail a broken package
 * once the check is "turned on" (a flag file), as when a new gate catches a bug in a champion kept before it existed.
 */
async function fixSetup() {
  const flag = path.join(tmp(), "gate-on");
  const s = await setup({
    commands: {
      build: 'mkdir -p {pkg} && cp {src}/kernel.py {pkg}/ && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json && echo ${BROKEN:-0} > {pkg}/broken',
      scenarios: `if [ -f ${flag} ] && [ "$(cat {pkg}/broken)" = 1 ]; then echo '{"verdict": "FAIL", "failures": ["staggered: server exited with 1; server log: DATA_LOSS"]}'; exit 1; fi; echo '{"verdict": "PASS"}'`,
    },
  });
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50", BROKEN: "1" } });
  fs.writeFileSync(flag, "");
  return s;
}

test("fix mode: a same-speed fix of a broken champion is kept, after a normal trial of it was rejected as noise", async () => {
  const s = await fixSetup();
  s.edit(1);
  const normal = await loomTry(s.deps, { lever: "fix the propose race", env: { TPS: "50", BROKEN: "0" } });
  assert.equal(normal.status, "rejected", "not faster, so a normal trial cannot keep it");

  const r = await loomTry(s.deps, { lever: "fix the propose race", fix: true, env: { TPS: "50", BROKEN: "0" } });
  assert.equal(r.status, "kept", r.summary);
  assert.equal(r.stages[1].name, "champion-check");
  assert.match(r.stages[1].detail!, /the champion t1 fails: scenarios: staggered: server exited/);
  assert.ok(r.stages.some((x) => x.name === "scenarios" && x.ok), "the fix passes the same checks");
  assert.match(r.summary, /kept as a fix: the champion t1 failed .*DATA_LOSS.*; this passes, no slower than the champion beyond its noise floor \(dec_tps \+0\.00% \[\+0\.00%, \+0\.00%\] vs 1%\)/);
  const st = readState(s.cfg.stateDir);
  assert.equal(st.champion?.label, "t3");
  assert.equal(st.largestKeptGainPct ?? 0, 0, "a fix claims no speed gain");
  assert.match(s.ledger.query({ kind: "variant" }).at(-1)!.verdict!, /^fix: /);
});

test("fix mode: a healthy champion is refused before anything is measured", async () => {
  const s = await setup({ commands: { build: 'mkdir -p {pkg} && cp {src}/kernel.py {pkg}/ && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json', scenarios: `echo '{"verdict": "PASS"}'` } });
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  const before = s.perfLog().length;
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "not really a fix", fix: true, env: { TPS: "50" } });
  assert.equal(r.status, "rejected");
  assert.match(r.cause!, /^champion-check: the champion t1 passes the gate and scenarios now, so there is nothing to fix/);
  assert.equal(s.perfLog().length, before, "no benchmark ran");
});

test("fix mode: a fix that is slower beyond noise, or still broken, is not kept", async () => {
  const s = await fixSetup();
  s.edit(1);
  const slow = await loomTry(s.deps, { lever: "fix, but slow", fix: true, env: { TPS: "45", BROKEN: "0" } });
  assert.equal(slow.status, "rejected");
  assert.match(slow.cause!, /fix not kept: dec_tps -10\.00% .*slower than the champion by more than 1%/);

  s.edit(2);
  const still = await loomTry(s.deps, { lever: "not fixed", fix: true, env: { TPS: "50", BROKEN: "1" } });
  assert.equal(still.status, "rejected");
  assert.match(still.cause!, /^scenarios: staggered: server exited/);
  assert.equal(readState(s.cfg.stateDir).champion?.label, "t1");
});

test("perf exemption: a slower fix waits for the user, still passes the checks, and is kept after approve", async () => {
  const { decidePending } = await import("../lib/approval.ts");
  const { readEvents } = await import("../lib/events.ts");
  const s = await fixSetup();
  s.edit(1);
  const strict = await loomTry(s.deps, { lever: "fix, slower", fix: true, env: { TPS: "45", BROKEN: "0" } });
  assert.equal(strict.status, "rejected", "without the exemption a slower fix is rejected");
  const r = await loomTry(s.deps, { lever: "fix, slower", fix: true, perfExemptReason: "correct verify lowers code acceptance", env: { TPS: "45", BROKEN: "0" } });
  assert.equal(r.status, "awaiting", "resubmitted as an exempt fix: measured, not refused as a repeat or near-duplicate");
  assert.ok(r.stages.some((x) => x.name === "champion-check" && x.ok) && r.stages.some((x) => x.name === "scenarios" && x.ok), "the champion check and the gate still run");
  assert.match(r.summary, /loom-pi approve t3 or loom-pi decline t3/);
  assert.equal(readState(s.cfg.stateDir).champion?.label, "t1", "never kept automatically");
  const q = readEvents(s.cfg.stateDir).filter((e) => e.type === "question").at(-1)!;
  assert.match(q.text, /t3 fix, slower: .*dec_tps -10\.00%.*correct verify lowers code acceptance/);
  const msg = await decidePending({ cfg: s.cfg, git: s.git, ledger: s.ledger }, "t3", "approve");
  assert.match(msg, /t3 kept as the champion: a perf-exempt fix/);
  const st = readState(s.cfg.stateDir);
  assert.equal(st.champion?.label, "t3");
  assert.equal(st.champion?.perfExempt?.reason, "correct verify lowers code acceptance");
  assert.equal(st.pendingApproval?.t3, undefined);
  assert.match(fs.readFileSync(path.join(st.champion!.pkg!, "kernel.py"), "utf-8"), /v = 1/);
  const row = s.ledger.query({ kind: "variant", label: "t3" }).at(-1)!;
  assert.equal(row.perfExempt?.decision, "approved");
  assert.match(row.verdict!, /^fix \(perf-exempt, approved by user\): dec_tps -10\.00%/);
  assert.equal(readEvents(s.cfg.stateDir).at(-1)!.type, "fix");
  const { dashboard } = await import("../lib/dashboard.ts");
  assert.match(dashboard(s.cfg), /champion t3 .*kept as a perf-exempt fix \(dec_tps -10\.00%/);
});

test("perf exemption: a declined fix is rejected and the champion stays", async () => {
  const { decidePending } = await import("../lib/approval.ts");
  const s = await fixSetup();
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "fix, slower", fix: true, perfExemptReason: "needed for correctness", env: { TPS: "45", BROKEN: "0" } });
  assert.equal(r.status, "awaiting");
  const { dashboard } = await import("../lib/dashboard.ts");
  assert.match(dashboard(s.cfg), /AWAITING APPROVAL t2 fix, slower/);
  assert.match(await decidePending({ cfg: s.cfg, git: s.git, ledger: s.ledger }, "t2", "decline"), /t2 declined: the champion stays t1/);
  const st = readState(s.cfg.stateDir);
  assert.equal(st.champion?.label, "t1");
  assert.equal(st.pendingApproval?.t2, undefined);
  assert.match(s.ledger.query({ kind: "variant", label: "t2" }).at(-1)!.verdict!, /^rejected: perf-exempt fix declined/);
  await assert.rejects(decidePending({ cfg: s.cfg, git: s.git, ledger: s.ledger }, "t2", "approve"), /t2 is not awaiting approval/);
});

test("quality.needsUser: a win matching a rule (its knobs) waits for the user with its numbers, is never kept automatically, and approve keeps it as a plain 'better'; others are kept as usual", async () => {
  const { decidePending } = await import("../lib/approval.ts");
  const { readEvents } = await import("../lib/events.ts");
  const s = await setup();
  s.cfg.quality = { ...s.cfg.quality, needsUser: [{ name: "WY-chunked GDN prefill", reason: "changes prefill numerics; breaks the g_gdn_recurrence twin", env: "^GDN_FUSED2", kernels: "^g_gdn_f[ab]$" }] };
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "WY prefill", env: { TPS: "56", GDN_FUSED2: "1" } });
  assert.equal(r.status, "awaiting");
  assert.match(r.summary, /awaiting the user: WY-chunked GDN prefill \(knobs GDN_FUSED2\): changes prefill numerics/);
  const st = readState(s.cfg.stateDir);
  assert.equal(st.champion?.label, "t1", "never kept automatically");
  assert.equal(st.pendingApproval?.t2?.kind, "needs-user");
  assert.match(readEvents(s.cfg.stateDir).filter((e) => e.type === "question").at(-1)!.text, /t2 WY prefill: measured better than t1 \(dec_tps \+12\.00%.*needs the user: WY-chunked GDN prefill/);
  assert.match(await decidePending({ cfg: s.cfg, git: s.git, ledger: s.ledger }, "t2", "approve"), /t2 kept as the champion \(approved by user\): dec_tps \+12\.00%/);
  assert.equal(readState(s.cfg.stateDir).champion?.label, "t2");
  assert.equal(s.ledger.query({ kind: "variant", label: "t2" }).at(-1)!.verdict, "better");
  assert.equal(readEvents(s.cfg.stateDir).at(-1)!.type, "kept");
  // A win that matches no rule: kept as before.
  s.edit(2);
  assert.equal((await loomTry(s.deps, { lever: "plain", env: { TPS: "60", GDN_FUSED2: "1" } })).status, "kept", "the champion's own knob is not this trial's change");
});

test("quality.needsUser until numericGate (user, 2026-11-28): a WY win is held for the strict numeric gate, its run starts; pass keeps it, fail rejects it with the report, cannot keeps it held", async () => {
  const { decideHeldByGate } = await import("../lib/approval.ts");
  const { readEvents } = await import("../lib/events.ts");
  const { updateState } = await import("../lib/state.ts");
  const s = await setup();
  const started: string[] = [];
  s.deps.startNumericGate = async (_cfg, trial) => void started.push(trial);
  s.cfg.quality = { ...s.cfg.quality, numericGate: { enabled: true } as any, needsUser: [{ name: "WY / chunked tensor-core GDN prefill", reason: "not exact", env: "^GDN_(FUSED2|WY)", until: "numericGate" }] };
  const D = { cfg: s.cfg, git: s.git, ledger: s.ledger };
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "WY #29353-style", env: { TPS: "56", GDN_WY: "1" } });
  assert.equal(r.status, "awaiting");
  assert.match(r.summary, /held for the strict numeric gate: WY \/ chunked tensor-core GDN prefill \(knobs GDN_WY\): kept if the gate passes, rejected with its report if not/);
  assert.equal(readState(s.cfg.stateDir).pendingApproval?.t2?.kind, "numeric-gate");
  assert.equal(readState(s.cfg.stateDir).champion?.label, "t1", "not kept before the gate");
  assert.deepEqual(started, ["t2"], "the gate run starts at once");
  assert.match(readEvents(s.cfg.stateDir).at(-1)!.text, /t2 WY #29353-style: measured better than t1 .*held for the strict numeric gate.*the gate run started/);
  assert.equal(readEvents(s.cfg.stateDir).at(-1)!.type, "result", "nothing for the user to answer");
  // A check that cannot run: still held, and the user hears why.
  assert.equal((await decideHeldByGate(D, "t2", { status: "cannot", report: "strict gate t2: cannot: no tok" })).decided, false);
  assert.equal(readState(s.cfg.stateDir).pendingApproval?.t2?.kind, "numeric-gate");
  assert.equal(readEvents(s.cfg.stateDir).at(-1)!.type, "question");
  // Pass: kept as a plain 'better', the report recorded.
  assert.match((await decideHeldByGate(D, "t2", { status: "pass", report: "strict gate t2 (vs champion t1): pass" })).text, /t2 kept as the champion \(approved by strict numeric gate\)/);
  assert.equal(readState(s.cfg.stateDir).champion?.label, "t2");
  const kept = s.ledger.query({ kind: "variant", label: "t2" }).at(-1) as any;
  assert.equal(kept.verdict, "better");
  assert.match(kept.numericGate, /vs champion t1\): pass/);
  assert.equal(s.ledger.query({ kind: "task" }).filter((x) => x.label === "strict-gate").length, 2);
  // Fail (plain F16 WY, as t68): rejected with the gate report; the champion stays.
  s.edit(2);
  assert.equal((await loomTry(s.deps, { lever: "F16 WY like t68", env: { TPS: "62", GDN_WY: "2" } })).status, "awaiting");
  await decideHeldByGate(D, "t3", { status: "fail", report: "strict gate t3 (vs champion t2): fail\n  corpus/exact: fail: mean KLD 8.3e-3 > 5e-4" });
  assert.equal(readState(s.cfg.stateDir).champion?.label, "t2");
  assert.equal(readState(s.cfg.stateDir).pendingApproval?.t3, undefined);
  assert.match(s.ledger.query({ kind: "variant", label: "t3" }).at(-1)!.verdict!, /^rejected: the strict numeric gate failed \(WY .*\n.*corpus\/exact: fail: mean KLD 8\.3e-3/s);
  assert.match(readEvents(s.cfg.stateDir).at(-1)!.text, /t3 F16 WY like t68: rejected by the strict numeric gate; the champion stays t2\n.*mean KLD/s);
  // The champion moved while the gate ran: rejected even on a pass, to be re-applied.
  s.edit(3);
  assert.equal((await loomTry(s.deps, { lever: "WY v2", env: { TPS: "64", GDN_WY: "3" } })).status, "awaiting");
  updateState(s.cfg.stateDir, (st) => void (st.champion = { ...st.champion!, label: "t9" }));
  await decideHeldByGate(D, "t4", { status: "pass", report: "strict gate t4: pass" });
  assert.match(s.ledger.query({ kind: "variant", label: "t4" }).at(-1)!.verdict!, /the champion moved from t2 to t9 while it ran/);
  await assert.rejects(decideHeldByGate(D, "t4", { status: "pass", report: "" }), /t4 is not held for the strict numeric gate/);
});

test("quality.needsUser until numericGate without quality.numericGate: waits for the user as before", async () => {
  const s = await setup();
  let started = 0;
  s.deps.startNumericGate = async () => void started++;
  s.cfg.quality = { ...s.cfg.quality, needsUser: [{ name: "WY", reason: "not exact", env: "^GDN_WY", until: "numericGate" }] };
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "WY", env: { TPS: "56", GDN_WY: "1" } });
  assert.match(r.summary, /awaiting the user: WY \(knobs GDN_WY\)/);
  assert.equal(readState(s.cfg.stateDir).pendingApproval?.t2?.kind, "needs-user");
  assert.equal(started, 0);
});

test("a trial refused after waiting for the GPU leaves no 'waiting for the GPU' entry in the status (qwen36 t5, 2026-11-28)", async () => {
  const { freeze, runFrozen, trialHash } = await import("../lib/trial.ts");
  const s = await setup();
  s.cfg.gpu = { ...s.cfg.gpu, queueWaitMin: 0.5 };
  const input = { lever: "re-tune depth 4", env: { TPS: "50" } };
  const frozen = await freeze(s.deps, input, await trialHash(s.git, input));
  // Queued and frozen, then someone's server takes the GPU for the whole wait (the 91877 orphan).
  s.deps.probe = { ...s.deps.probe, procs: async () => [{ pid: 91877, ppid: 1, etimes: 180, comm: "loom-serve", args: "loom-serve --model=/tmp/gate_sc_x/dep_lg_d0_d0.json" }] };
  let sawWait = false;
  const sleep0 = s.deps.sleep;
  s.deps.sleep = async (ms: number) => { sawWait ||= /waiting for the GPU/.test(readState(s.cfg.stateDir).busy ?? ""); return sleep0(ms); };
  const r = await runFrozen(s.deps, input, frozen);
  assert.ok(sawWait, "the wait was shown while it lasted");
  assert.equal(r.status, "refused");
  assert.match(r.summary, /the GPU is still not free \(loom-serve \(pid 91877/);
  assert.equal(readState(s.cfg.stateDir).busy, undefined, "the wait is not shown as running after the refusal");
});

test("needsUserMatch: new kernels (candidate launches, champion does not), changed knobs, or text", async () => {
  const { needsUserMatch } = await import("../lib/needsuser.ts");
  const mk = (kernels: string[]) => {
    const d = tmp("pkg-");
    fs.mkdirSync(path.join(d, "program"));
    fs.writeFileSync(path.join(d, "program", "llm.loom"), kernels.map((k) => `  kernel.launch @${k}[%n](%t)`).join("\n"));
    return d;
  };
  const rules = [{ name: "WY", reason: "twin", kernels: "^g_gdn_f[ab]", env: "^GDN_FUSED2", text: "\\bWY\\b" }];
  const champ = mk(["g_gdn_recurrence", "g_gdn_recurrence_pf"]);
  assert.equal(needsUserMatch(rules, { candPkg: mk(["g_gdn_recurrence", "g_gdn_recurrence_pf", "g_gdn_fa_rdna4"]), champPkg: champ, text: "prefill" })?.why, "new kernels g_gdn_fa_rdna4");
  assert.equal(needsUserMatch(rules, { candPkg: champ, champPkg: champ, env: { GDN_FUSED2: "1" }, champEnv: {}, text: "x" })?.why, "knobs GDN_FUSED2");
  assert.equal(needsUserMatch(rules, { candPkg: champ, champPkg: champ, env: { GDN_FUSED2: "1" }, champEnv: { GDN_FUSED2: "1" }, text: "x" }), undefined);
  for (const off of ["0", "off", "", "FALSE", "no"]) assert.equal(needsUserMatch(rules, { candPkg: champ, champPkg: champ, env: { GDN_FUSED2: off }, champEnv: {}, text: "x" }), undefined, `GDN_FUSED2=${off} is off`);
  assert.equal(needsUserMatch(rules, { candPkg: champ, champPkg: champ, text: "a WY chunked form" })?.why, "its description");
  assert.equal(needsUserMatch(undefined, { text: "WY" }), undefined);
});

test("perf exemption: refused without fix, before anything is built or measured", async () => {
  const s = await fixSetup();
  const before = s.perfLog().length;
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "just slower", perfExemptReason: "please", env: { TPS: "45" } });
  assert.equal(r.status, "refused");
  assert.match(r.summary, /perfExemptReason applies only to a correctness fix \(fix: true\)/);
  assert.equal(s.perfLog().length, before, "no benchmark ran");
  assert.equal(readState(s.cfg.stateDir).pendingApproval, undefined);
});

test("fixSpeed: within the margin is ok, beyond it slower, an interval straddling it unsure", () => {
  const cfg = resolveConfig({ workspace: ".", measure: { primary: ["dec_tps"] } }, { cwd: tmp() });
  const dec = (lo: number, hi: number) => ({ verdict: "noise" as const, pairs: 6, dropped: 0, reason: "", comparisons: { dec_tps: { base: 50, cand: 50, deltaPct: (lo + hi) / 2, ciLowPct: lo, ciHighPct: hi, resolvablePct: (hi - lo) / 2, pairs: 6, verdict: "noise" as const } } });
  assert.equal(fixSpeed(dec(-0.4, 0.3), cfg, 1).verdict, "ok");
  assert.equal(fixSpeed(dec(-3, -1.5), cfg, 1).verdict, "slower");
  assert.equal(fixSpeed(dec(-1.6, 0.2), cfg, 1).verdict, "unsure");
});

test("events: a baseline and a kept change are raised for watchers, with the hottest kernel before and after", async () => {
  const { readEvents } = await import("../lib/events.ts");
  const s = await setup({ commands: { profile: `echo "dispatch g_\${TOP:-moe} count=10 total=5.0ms"` } });
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  await loomTry(s.deps, { lever: "fuse", env: { TPS: "55", TOP: "attn" } });
  const evs = readEvents(s.cfg.stateDir);
  assert.deepEqual(evs.map((e) => e.type), ["baseline", "kept"]);
  assert.match(evs[1].text, /^t2 fuse: dec_tps \+10\.00%/);
  assert.deepEqual([evs[1].data?.trial, evs[1].data?.top, evs[1].data?.prevTop], ["t2", "g_attn", "g_moe"], "the hot kernel changed: a cue for the scouts");
});

test("loom_try flags a side effect: a kernel outside the declared ones moved", async () => {
  // The profile reports q1 slower when Q1 is set: an edit that leaked into the q1 path.
  const s = await setup({ commands: { profile: `echo "dispatch g_q4 count=10 total=\${Q4:-20}ms"; echo "dispatch g_q1 count=10 total=\${Q1:-20}ms"; echo "dispatch g_moe count=10 total=60ms"` } });
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "q4 near loop", kernels: ["g_q4"], env: { TPS: "45", Q4: "16", Q1: "25" }, profile: true });
  assert.match(r.summary, /side effects: kernels outside the declared ones \(g_q4\) moved: g_q1 \+25%/);
  assert.match(s.ledger.query({ kind: "variant" }).at(-1)!.sideEffects!, /g_q1 \+25%/);
});

test("focus: a trial's paired rounds run the benchmark for what it targets; another focus on the same source is a new trial", async () => {
  const s = await setup({
    commands: {
      build: 'mkdir -p {pkg} && cp {src}/kernel.py {pkg}/ && echo "{\\"dec_tps\\": ${TPS:-50}, \\"pf8k_tps\\": ${PF:-1800}}" > {pkg}/m.json',
      perfFocus: { decode: `python3 -c "import json;d=json.load(open('{pkg}/m.json'));print(json.dumps({'dec_tps':d['dec_tps']}))"`, prefill: `python3 -c "import json;d=json.load(open('{pkg}/m.json'));print(json.dumps({'pf8k_tps':d['pf8k_tps']}))"` },
    },
  });
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50", PF: "1800" } });
  s.edit(1);
  const dec = await loomTry(s.deps, { lever: "flash2 tile", focus: "decode", env: { TPS: "50", PF: "2000" } });
  assert.equal(dec.status, "rejected", "measured for decode, a prefill-only change is noise");
  assert.deepEqual(Object.keys(dec.comparisons ?? {}), ["dec_tps"]);
  const pf = await loomTry(s.deps, { lever: "flash2 tile", focus: "prefill", env: { TPS: "50", PF: "2000" } });
  assert.equal(pf.status, "kept", "the same source measured for prefill is not a repeat, and wins");
  assert.deepEqual(Object.keys(pf.comparisons ?? {}), ["pf8k_tps"]);
  assert.equal(s.ledger.query({ kind: "variant" }).at(-1)!.focus, "prefill");
  const bad = await loomTry(s.deps, { lever: "x", focus: "attention", env: {} });
  assert.equal(bad.status, "refused");
  assert.match(bad.summary, /Unknown focus attention: use one of decode, prefill/);
});

test("profile and kernels: the focus picks the profile scenario, and the declared kernels are compared with the champion's build", async () => {
  const FIX = new URL("./fixtures/profile/", import.meta.url).pathname;
  // The fake compile writes a report whose VGPR count comes from the package (VG in its m.json).
  const compile = `python3 -c "import json,sys;v=json.load(open('{pkg}/m.json')).get('vg',88);r=json.load(open('${FIX}report.json'));r['entries']['rows'][1]['target_resources']['vector']['final']['register_count']=v;json.dump(r,open(sys.argv[1],'w'))" {report}`;
  const s = await setup({
    commands: {
      build: 'mkdir -p {pkg} && cp {src}/kernel.py {pkg}/ && echo "{\\"dec_tps\\": ${TPS:-50}, \\"pf8k_tps\\": 1800, \\"vg\\": ${VG:-88}}" > {pkg}/m.json',
      profile: `${FIX}fake_profile.sh {pkg} {scenario}`,
      compile,
      perfFocus: { prefill: "cat {pkg}/m.json" },
    },
  });
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "attn tiles", focus: "prefill", kernels: ["g_ink_attn_q4"], env: { TPS: "50", VG: "96" } });
  assert.match(r.summary, /kernels \(vs champion, static\):\n  g_ink_attn_q4: VGPR 96 \(\+8\)/);
  assert.match(r.summary, /profile pf8k: GPU busy 4400 ms of 4600 ms wall/, "a prefill trial profiles prefill");
});

test("fix mode allows a fix to be as much slower as the machine's calibrated floor, not just the configured one", async () => {
  const { fixSpeed } = await import("../lib/trial.ts");
  const cfg = resolveConfig({ workspace: ".", measure: { primary: ["dec_tps"] } }, { cwd: tmp() });
  const dec = { verdict: "noise" as const, pairs: 10, dropped: 0, reason: "", comparisons: { dec_tps: { base: 50, cand: 49.7, deltaPct: -0.65, ciLowPct: -1.61, ciHighPct: 0.32, resolvablePct: 0.97, pairs: 10, verdict: "noise" as const } } };
  assert.equal(fixSpeed(dec, cfg, 1).verdict, "unsure", "the lab machine's fix with the configured 1%");
  const r = fixSpeed(dec, cfg, (k) => Math.max(1, { dec_tps: 2.08 }[k] ?? 0));
  assert.equal(r.verdict, "ok");
  assert.match(r.reason, /dec_tps -0\.65% \[-1\.61%, \+0\.32%\] vs 2\.08%/);
});

test("perf cap: an undecided, promising exact change stops at perfMaxPairs (not extendTo) and is parked on the stack", async () => {
  const champ = [50, 50.6, 49.4, 50.3, 49.7, 50.5, 49.5, 50.2, 49.8, 50.1];
  const deltas = [1.0, -0.3, 0.9, -0.2, 0.8, -0.1, 0.7, -0.3, 0.9, 0.0]; // about +0.7% with noise: undecided, favouring it
  const run = async (perfMaxPairs?: number) => {
    const s0 = await setup();
    await loomTry(s0.deps, { lever: "baseline", env: { TPS: "50" } });
    const sc = scripted(s0, { champ, trial: champ.map((c, i) => c + deltas[i]) });
    const measure = { ...s0.cfg.measure, outlierPct: 0, extendTo: 20, ...(perfMaxPairs ? { perfMaxPairs } : {}) };
    const deps = { ...s0.deps, cfg: { ...s0.cfg, measure, commands: { ...s0.cfg.commands, perf: sc.cmd } } };
    s0.edit(1);
    const r = await loomTry(deps, { lever: "small exact", exact: true, env: { TPS: "50.1" } });
    return { r, trialRuns: sc.count("trial") };
  };
  const capped = await run();
  assert.equal(capped.trialRuns, 10, "perfMaxPairs 10 (default): no extension to 20");
  assert.equal(capped.r.status, "stacked", capped.r.summary);
  const uncapped = await run(20);
  assert.ok(uncapped.trialRuns > 10, `with perfMaxPairs 20 the same data is extended (${uncapped.trialRuns} runs)`);
});

test("promising zone: an undecided trial whose estimate favours it is extended; a hopeless one is not", async () => {
  const { promising } = await import("../lib/trial.ts");
  const cfg = resolveConfig({ workspace: ".", noiseFloorPct: 0.5, measure: { primary: ["dec_tps"] } }, { cwd: tmp() });
  const dec = (lo: number, hi: number) => ({ verdict: "inconclusive" as const, pairs: 10, dropped: 0, reason: "", comparisons: { dec_tps: { base: 50, cand: 50.4, deltaPct: (lo + hi) / 2, ciLowPct: lo, ciHighPct: hi, resolvablePct: (hi - lo) / 2, pairs: 10, verdict: "inconclusive" as const } } });
  assert.equal(promising(dec(-0.09, 1.78), cfg, {}), true, "Neon's t5: +0.84% [-0.09, +1.78]");
  assert.equal(promising(dec(-1.6, 0.2), cfg, {}), false, "an estimate against it");
  assert.equal(promising(dec(-0.9, 1.5), cfg, {}), false, "its worst case is more than a floor below zero");
});

test("loom_try records several stacked idea ids, and refuses ids that are not the agent's ideas", async () => {
  const { recordNote } = await import("../lib/compaction.ts");
  const s = await setup({ commands: { build: 'mkdir -p {pkg} && cp {src}/kernel.py {pkg}/ && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json' } });
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  const a = recordNote(s.ledger, { kind: "idea", text: "pad strides", target: "g_moe" });
  const b = recordNote(s.ledger, { kind: "idea", text: "hoist scale", target: "g_moe" });
  s.edit(1);
  await loomTry(s.deps, { lever: "two small ones", idea: [a.id, b.id], env: { TPS: "55" } });
  assert.deepEqual(s.ledger.query({ kind: "variant" }).at(-1)!.ideas, [a.id, b.id]);
  const bad = await loomTry(s.deps, { lever: "x", idea: [a.id, "n999"], env: {} });
  assert.match(bad.summary, /n999 is not one of your recorded ideas/);
});

test("a guard that cannot run even for the champion: could not measure (submit it again as is), says what perf measured, and is not a rejection", async () => {
  const s = await setup({
    commands: { build: 'mkdir -p {pkg} && cp {src}/kernel.py {pkg}/ && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json' },
  });
  s.cfg.measure.guards = [{ name: "long64k", command: "echo 'FileNotFoundError: doc_64000.txt' >&2; exit 1", marginPct: 2, pairs: 2 }];
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "stacked exact wins", env: { TPS: "55" } });
  assert.equal(r.status, "unmeasured");
  assert.match(r.summary, /^Could not measure \(guard long64k could not run: guard command produced no metrics: .*doc_64000.*\): a harness problem, not a verdict on the change/s);
  assert.match(r.summary, /measured before that:\n  dec_tps: 50\.00 -> 55\.00 \(\+10\.00%/);
  assert.match(s.ledger.query({ kind: "variant" }).at(-1)!.verdict!, /^could not measure: /);
  assert.ok(!s.ledger.levers().some((l) => l.lever === "stacked exact wins"), "no lever outcome: nothing was learned about the change");
  s.cfg.measure.guards = [];
  const again = await loomTry(s.deps, { lever: "stacked exact wins", env: { TPS: "55" } });
  assert.equal(again.status, "kept", "the same source is not a repeat of a failed trial");
});

test("a guard whose workload runs none of the changed kernels is skipped; one that runs them is measured", async () => {
  const FIX = new URL("./fixtures/profile/", import.meta.url).pathname;
  // The package's program: one kernel whose body comes from $K (the change), and a prefill-only kernel.
  const build = `mkdir -p {pkg}/program && { echo 'kernel.def export("g_ink_moe_gu_nvfp4") @g_ink_moe_gu_nvfp4(%n: index) {'; echo "  %a = \${K:-x}"; echo '}'; echo 'kernel.def export("g_gemm_q8_0_k2304") @g_gemm_q8_0_k2304(%n: index) {'; echo '  %b = y'; echo '}'; } > {pkg}/program/llm.loom && echo "{\\"dec_tps\\": \${TPS:-50}}" > {pkg}/m.log`;
  // The fake metrics are in a .log file, which the kernel-change analysis ignores (as it ignores real server logs),
  // so the packages differ only in the kernel.
  const s = await setup({ commands: { build, perf: "cat {pkg}/m.log", profile: `${FIX}fake_profile.sh {pkg} {scenario}` } });
  // Guard A runs the prefill workload (only g_gemm_*), guard B the decode one (g_ink_moe_gu_*).
  s.cfg.measure.guards = [
    { name: "prefill8k", command: "cat {pkg}/m.log", marginPct: 2, pairs: 2, profileScenario: "pf8k" },
    { name: "decode", command: "cat {pkg}/m.log", marginPct: 2, pairs: 2, profileScenario: "dec" },
  ];
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "moe gu change", env: { TPS: "55", K: "z" } });
  assert.equal(r.status, "kept", r.summary);
  assert.match(r.summary, /guard prefill8k: SKIPPED: none of the changed kernels \(g_ink_moe_gu_nvfp4\) run in its workload \(pf8k\)/);
  assert.match(r.summary, /guard decode \(margin 2%, 2 pairs\): OK/);
});

function warmSetup(s: Awaited<ReturnType<typeof setup>>, probe: Partial<Probe> = {}) {
  const log = path.join(s.ws, "..", `warm-${path.basename(s.ws)}.log`);
  const script = new URL("./fixtures/warm-perf.mjs", import.meta.url).pathname;
  const cfg = { ...s.cfg, measure: { ...s.cfg.measure, warm: true }, commands: { ...s.cfg.commands, perf: `node ${script} {pkg} ${log}` } };
  return { deps: { ...s.deps, cfg, probe: { ...s.deps.probe, ...probe } }, lines: () => fs.readFileSync(log, "utf-8").trim().split("\n") };
}

test("warm A/B: both servers start once, every run measures its own arm's server, and both are stopped", async () => {
  const s = await setup();
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  const w = warmSetup(s);
  s.edit(1);
  const r = await loomTry(w.deps, { lever: "win", env: { TPS: "53" } });
  assert.equal(r.status, "kept");
  const lines = w.lines();
  assert.equal(lines.filter((l) => l.startsWith("serve ")).length, 2);
  assert.equal(lines.filter((l) => l.startsWith("stop ")).length, 2, "both servers stopped after the stage");
  const runs = lines.filter((l) => /^(warm|cold) /.test(l));
  assert.equal(runs.length, 6, "3 pairs");
  for (const l of runs) {
    const [mode, pkg, served] = l.split(" ");
    assert.equal(mode, "warm");
    assert.equal(served, pkg, "each run measured the server holding its own package");
  }
  assert.match(r.stages.find((x) => x.name === "perf")!.detail!, /warm: both servers resident/);
});

test("warm A/B without memory for a second server measures cold, and leaves nothing running", async () => {
  const s = await setup();
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  // 100 GiB free, and each running server takes 70: after the first, 30 - 70 is below the headroom.
  const log = path.join(s.ws, "..", `warm-${path.basename(s.ws)}.log`);
  const running = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf-8").split("\n").reduce((n, l) => n + (l.startsWith("serve ") ? 1 : l.startsWith("stop ") ? -1 : 0), 0) : 0);
  const w = warmSetup(s, { memAvailableBytes: () => (100 - 70 * running()) * 2 ** 30 });
  s.edit(1);
  const r = await loomTry(w.deps, { lever: "win", env: { TPS: "53" } });
  assert.equal(r.status, "kept");
  const lines = w.lines();
  assert.deepEqual(lines.filter((l) => /^(serve|stop) /.test(l)).map((l) => l.split(" ")[0]), ["serve", "stop"]);
  assert.ok(lines.filter((l) => /^(warm|cold) /.test(l)).every((l) => l.startsWith("cold ")));
  assert.match(r.stages.find((x) => x.name === "perf")!.detail!, /measured cold: not enough memory for two servers: the first took 70\.0 GiB/);
});

test("a box trial: built here, shipped with its weight links pointing at the box's paths, measured there, and labeled with the box", async () => {
  const s = await setup({ commands: { build: 'mkdir -p {pkg} && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json && ln -sfn {workspace}/kernel.py {pkg}/w.gguf' } });
  const remote = tmp("box-");
  const raw = { boxes: [{ name: "b1", host: "user@box", sshBin: new URL("./fixtures/fake-ssh.sh", import.meta.url).pathname, sshArgs: ["-J", "me@jump"], pathMap: { [s.ws]: remote } }] };
  // box-exec reads the workspace's config file (protected, so written before the baseline approves it).
  fs.writeFileSync(path.join(s.ws, "loom-distro.json"), JSON.stringify(raw));
  await s.git.excludePatterns(["loom-distro.json"]);
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  const full = resolveConfig({ ...raw, workspace: s.ws, noiseFloorPct: 1, commands: s.cfg.commands }, { cwd: s.ws });
  const cfg = boxConfig(full, full.boxes[0]);
  s.edit(1);
  const r = await loomTry({ ...s.deps, cfg, probe: boxProbe, box: "b1" }, { lever: "win", env: { TPS: "53" } });
  assert.equal(r.status, "kept", r.summary);
  const st = readState(s.cfg.stateDir);
  assert.ok(st.champion!.pkg!.startsWith(s.cfg.stateDir), "the package was built here");
  const measured = s.perfLog().slice(1);
  assert.ok(measured.length >= 6 && measured.every((p) => p.startsWith(remote)), "every run measured the box's copies");
  const shipped = mapPaths(st.champion!.pkg!, { [s.ws]: remote });
  assert.equal(fs.readlinkSync(path.join(shipped, "w.gguf")), path.join(remote, "kernel.py"));
  assert.equal(st.champion!.measuredOn, "b1");
  assert.equal(s.ledger.query({ kind: "variant" }).at(-1)!.conditions!.box, "b1");
  assert.equal(st.boxes?.b1, undefined, "the box's running state is cleared");
  assert.deepEqual(st.pkgsInUse, {});
});

test("a win over a champion that another runner replaced meanwhile is not kept: it would drop the new champion's change", async () => {
  const s = await setup();
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  // What the other runner keeps while this trial measures: a different kernel.py.
  s.edit(9);
  const other = await s.git.snapshot("refs/test/other", "t9");
  s.edit(1);
  let perfs = 0;
  const run: Runner = async (cmd, args, o) => {
    const r = await defaultRunner(cmd, args, o);
    if (args.join(" ").includes("m.json") && ++perfs === 2) {
      updateState(s.cfg.stateDir, (st) => {
        st.champion = { ...st.champion!, label: "t9", commit: other };
      });
    }
    return r;
  };
  const r = await loomTry({ ...s.deps, run }, { lever: "win", env: { TPS: "53" } });
  assert.equal(r.status, "rejected");
  assert.match(r.cause!, /^superseded: measured better than t1 \(dec_tps \+6\.00%\), but t9 was kept while it ran/);
  assert.equal(readState(s.cfg.stateDir).champion!.label, "t9");
});

test("supersededRequeue: a superseded win is rebased onto the new champion and queued at the front (GDN_FOLD lost 3 races); off: nothing queued", async () => {
  const { queued, takeNext, enqueue } = await import("../lib/queue.ts");
  for (const on of [true, false]) {
    const s = await setup();
    s.cfg.trial = { ...s.cfg.trial, supersededRequeue: { enabled: on, max: 3 } };
    await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
    const base1 = readState(s.cfg.stateDir).champion!.commit!;
    // The other runner's keep: a different file, so this trial's change applies on top of it.
    fs.writeFileSync(path.join(s.ws, "other.py"), "y = 9\n");
    const other = await s.git.snapshot("refs/test/other", "t9");
    fs.rmSync(path.join(s.ws, "other.py"));
    s.edit(1);
    let perfs = 0;
    const run: Runner = async (cmd, args, o) => {
      const r = await defaultRunner(cmd, args, o);
      if (args.join(" ").includes("m.json") && ++perfs === 2) {
        updateState(s.cfg.stateDir, (st) => {
          st.champion = { ...st.champion!, label: "t9", commit: other };
        });
      }
      return r;
    };
    const r = await loomTry({ ...s.deps, run }, { lever: "fold", env: { TPS: "53" } });
    assert.match(r.cause!, /^superseded: measured better than t1/);
    const q = queued(s.cfg.stateDir);
    if (!on) {
      assert.equal(q.length, 0);
      continue;
    }
    assert.equal(q.length, 1);
    assert.equal(q[0].front, "superseded t2");
    assert.match(q[0].input.rerun ?? "", /^superseded t2: re-measured on t9/);
    assert.equal(q[0].input.supersededRuns, 1);
    assert.deepEqual(q[0].frozen.base, { label: "t9", commit: other });
    const show = (f: string) => defaultRunner("git", ["show", `${q[0].frozen.commit}:${f}`], { cwd: s.ws }).then((x) => x.stdout);
    assert.equal(await show("other.py"), "y = 9\n", "the new champion's change");
    assert.equal(await show("kernel.py"), fs.readFileSync(path.join(s.ws, "kernel.py"), "utf-8"), "and its own");
    assert.match(r.summary, /superseded win: re-queued at the front as t3: its change rebased onto t9 \(superseded 1 of at most 3\)/);
    assert.deepEqual(q[0].frozen.flying, [], "built from the champion plus its own change: nothing in flight to drop");
    assert.equal(q[0].frozen.of, "t2");
    // When it runs, the rebase keeps its own change even with the superseded trial listed as in flight and not kept
    // (qwen35 t99 dropped t92's change and measured t91 against itself).
    const { rebaseOntoChampion } = await import("../lib/trial.ts");
    const t2 = s.ledger.query({ kind: "variant", label: "t2" }).at(-1)!;
    assert.match(t2.verdict!, /^superseded/);
    const withT2 = { ...q[0].frozen, flying: [{ trial: "t2", commit: (await defaultRunner("git", ["rev-parse", "refs/loom-distro/trials/t2"], { cwd: s.ws })).stdout.trim(), base: base1 }] };
    const champNow = readState(s.cfg.stateDir).champion!;
    const rb = await rebaseOntoChampion(s.git, s.ledger, withT2, champNow);
    assert.ok("frozen" in rb && rb.frozen.commit === q[0].frozen.commit, `its own change stays: ${JSON.stringify(rb).slice(0, 200)}`);
    const noOf = await rebaseOntoChampion(s.git, s.ledger, { ...withT2, of: undefined }, champNow);
    assert.ok("frozen" in noOf && noOf.frozen.commit !== q[0].frozen.commit, "without the exemption the old rebase dropped it");
    // Front first: an older plain trial waits behind it.
    enqueue(s.cfg.stateDir, { frozen: { ...q[0].frozen, trial: "t1" }, input: q[0].input });
    assert.equal(takeNext(s.cfg.stateDir)?.frozen.trial, "t3");
  }
});

test("boxRetry: a box trial cut short by ssh (t110: Connection closed by 192.0.2.30 port 22) is unmeasured and re-queued at the front, at most max times; off or a model server's reset: failed as before", async () => {
  const { sshDropped } = await import("../lib/boxretry.ts");
  assert.ok(sshDropped("perf produced no metrics: box rig2: cannot create /home/user/lab/x/pkgs/b6: Connection closed by 192.0.2.30 port 22"));
  for (const m of ["ssh: connect to host 192.0.2.10 port 22: Connection timed out", "kex_exchange_identification: read: Connection reset by peer", "client_loop: send disconnect: Broken pipe"]) assert.ok(sshDropped(m), m);
  for (const m of ["requests.exceptions.ConnectionError: ('Connection aborted.', ConnectionResetError(104, 'Connection reset by peer'))", "server exited with code 139", undefined]) assert.ok(!sshDropped(m), String(m));
  const { queued } = await import("../lib/queue.ts");
  for (const mode of ["on", "off", "max"] as const) {
    const s = await setup({
      commands: {
        build: 'mkdir -p {pkg} && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json && if [ -n "$DROP" ]; then touch {pkg}/drop; fi',
        perf: 'if [ -e {pkg}/drop ]; then echo "box b1: cannot create {pkg}: Connection closed by 192.0.2.30 port 22" >&2; exit 255; fi; cat {pkg}/m.json',
      },
    });
    const cfg = { ...s.cfg, trial: { ...s.cfg.trial, ...(mode !== "off" ? { boxRetry: { enabled: true, max: 2 } } : {}) } };
    await loomTry({ ...s.deps, cfg }, { lever: "baseline", env: { TPS: "50" } });
    s.edit(1);
    const r = await loomTry({ ...s.deps, cfg, box: "b1" }, { lever: "dflash gating", env: { TPS: "53", DROP: "1" }, ...(mode === "max" ? { boxRetries: 2 } : {}) } as any);
    const q = queued(s.cfg.stateDir);
    if (mode === "off") {
      assert.equal(r.status, "failed", r.summary);
      assert.equal(q.length, 0);
      continue;
    }
    assert.equal(r.status, "unmeasured", r.summary);
    const row = s.ledger.query({ kind: "variant" }).at(-1)!;
    assert.match(row.verdict!, /Connection closed by 192\.0\.2\.30 port 22/);
    assert.equal(s.ledger.levers().filter((l) => l.lever === "dflash gating").length, 0, "no lever verdict: nothing was learned about the change");
    if (mode === "max") {
      assert.equal(q.length, 0);
      assert.match(r.summary, /not re-queued: the box dropped it 2 times already \(trial\.boxRetry\.max 2\)/);
      continue;
    }
    assert.equal(q.length, 1);
    assert.equal(q[0].front, "box retry t2");
    assert.equal(q[0].frozen.trial, "t3");
    assert.equal(q[0].input.boxRetries, 1);
    assert.match(q[0].input.rerun ?? "", /^box retry t2: b1 dropped the ssh connection/);
    const snap = (t: string) => defaultRunner("git", ["rev-parse", `refs/loom-distro/trials/${t}`], { cwd: s.ws }).then((x) => x.stdout.trim());
    assert.equal(await snap("t3"), await snap("t2"), "the same frozen source");
    assert.equal(q[0].frozen.commit, await snap("t2"));
    assert.match(r.summary, /box b1 dropped the ssh connection, not a verdict on the change\. Re-queued at the front as t3 \(retry 1 of at most 2\); the b1 runner takes nothing until the box answers ssh again: do not submit it again yourself\./);
    const { readEvents } = await import("../lib/events.ts");
    assert.match(readEvents(s.cfg.stateDir).filter((e) => e.type === "infra").at(-1)!.text, /^t2 dflash gating: box b1 dropped the ssh connection/);
  }
});

test("a trial's verdict opens with exactness and engagement, before the throughput numbers", async () => {
  const s = await setup({ commands: { build: 'mkdir -p {pkg} && echo "{\\"dec_tps\\": ${TPS:-50}, \\"code_acc\\": ${ACC:-0.56}}" > {pkg}/m.json' } });
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50", ACC: "0.56" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "fp32 accumulate", env: { TPS: "50.1", ACC: "0.43" }, predict: [{ probe: "dec_tps", expect: "up" }] });
  const lines = r.summary.split("\n");
  assert.match(lines[1], /^ {2}not bit-identical: code_acc 0\.56->0\.43/);
  assert.match(lines[2], /^ {2}(did not engage|mechanism confirmed): dec_tps 50 -> 50\.1/);
  assert.match(s.ledger.query({ kind: "variant" }).at(-1)!.probe!, /^not bit-identical/);
});

test("a guard the champion runs and the candidate breaks: the candidate failed", async () => {
  const s = await setup({ commands: { build: 'mkdir -p {pkg} && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json && if [ -n "$BREAK" ]; then touch {pkg}/broken; fi' } });
  const guards = [{ name: "long64k", command: "test ! -e {pkg}/broken && cat {pkg}/m.json", marginPct: 2, pairs: 2 }];
  const deps = { ...s.deps, cfg: { ...s.cfg, measure: { ...s.cfg.measure, guards } } };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(deps, { lever: "win, breaks long context", env: { TPS: "53", BREAK: "1" } });
  assert.equal(r.status, "failed");
  assert.match(r.cause!, /guard long64k: the candidate failed where the champion ran/);
});

test("perf: the champion's own run failing is could not measure; the candidate's is a failure", async () => {
  const s = await setup();
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  const champPkg = readState(s.cfg.stateDir).champion!.pkg!;
  const deps = { ...s.deps, cfg: { ...s.cfg, commands: { ...s.cfg.commands, perf: `test {pkg} != ${champPkg} && cat {pkg}/m.json` } } };
  s.edit(1);
  assert.equal((await loomTry(deps, { lever: "x", env: { TPS: "53" } })).status, "unmeasured");
  const deps2 = { ...s.deps, cfg: { ...s.cfg, commands: { ...s.cfg.commands, perf: `test {pkg} = ${champPkg} && cat {pkg}/m.json` } } };
  s.edit(2);
  assert.equal((await loomTry(deps2, { lever: "y", env: { TPS: "54" } })).status, "failed");
});

/* ---- the stack (lib/stack.ts) ---- */

// dec_tps = 50 + the sum of the *.tps files in the tree; with both a.tps and b.tps present, 2 less (an interaction).
const TPS_BUILD = `mkdir -p {pkg} && T=$(cat {src}/*.tps 2>/dev/null | awk '{s+=$1} END {print 50+s}') && if [ -n "$CLASH" ] && [ -e {src}/a.tps ] && [ -e {src}/b.tps ]; then T=$(echo "$T - 2" | bc); fi && echo "{\\"dec_tps\\": $T}" > {pkg}/m.json`;

async function stackWorld(clash = false) {
  const s = await setup({ commands: { build: clash ? `CLASH=1; ${TPS_BUILD}` : TPS_BUILD } });
  await loomTry(s.deps, { lever: "baseline" });
  const small = async (name: string, inc: string, exact = true) => {
    fs.writeFileSync(path.join(s.ws, `${name}.tps`), `${inc}\n`);
    const r = await loomTry(s.deps, { lever: `small ${name}`, exact });
    fs.rmSync(path.join(s.ws, `${name}.tps`));
    return r;
  };
  return { s, small };
}

test("an exact change measured positive but under the floor is parked on the stack, not thrown away; a change not declared exact is noise", async () => {
  const { s, small } = await stackWorld();
  const r = await small("a", "0.2");
  assert.equal(r.status, "stacked", r.summary);
  assert.match(r.summary, /stack: no metric resolved a win \(best dec_tps \+0\.40% .*\); parked on the stack/);
  assert.match(r.summary, /stack: parked as s1; stack: 1 parked exact change\(s\); dec_tps: \+0\.40% of the \+2\.00% that queues a stack trial/);
  assert.equal((await small("b", "0.2", false)).status, "rejected");
  assert.equal(parked(s.cfg.stateDir).length, 1);
});

test("once the parked estimates reach twice the MDE, the harness queues the stack as one trial; kept, its members leave the stack", async () => {
  const { s, small } = await stackWorld();
  await small("a", "0.2");
  await small("b", "0.4");
  const third = await small("c", "0.45");
  assert.match(third.summary, /the stack is now worth a trial: t5 measures s1, s2, s3 together/);
  const it = takeNext(s.cfg.stateDir)!;
  assert.deepEqual(it.input.stack, ["s1", "s2", "s3"]);
  const r = await runFrozen(s.deps, it.input, it.frozen);
  assert.equal(r.status, "kept", r.summary);
  assert.match(r.summary, /dec_tps: 50\.00 -> 51\.05/, "decided by its own measurement");
  assert.deepEqual(parked(s.cfg.stateDir), []);
  for (const f of ["a.tps", "b.tps", "c.tps"]) assert.ok(execFileSync("git", ["show", `HEAD:${f}`], { cwd: s.ws, encoding: "utf-8" }), `the champion has ${f}`);
});

test("a stack that loses says so, its members stay parked, and the same set is not queued again against the same champion", async () => {
  const { s, small } = await stackWorld(true);
  await small("a", "0.2");
  await small("b", "0.4");
  await small("c", "0.45");
  const it = takeNext(s.cfg.stateDir)!;
  const r = await runFrozen(s.deps, it.input, it.frozen);
  assert.notEqual(r.status, "kept");
  assert.match(r.summary, /the stack did not win against t1: its 3 members stay parked \(not retried one by one\)/);
  assert.equal(parked(s.cfg.stateDir).length, 3);
  assert.equal(await maybeQueueStack({ cfg: s.cfg, git: s.git }), undefined, "the lost set is not queued again");
  // Found unfair later (t79: measured with the champion's knobs undone): its loss no longer counts.
  finish(s.cfg.stateDir, it.frozen.trial, r); // the runner's bookkeeping: the stack trial is no longer in flight
  voidStackResult(s.cfg.stateDir, it.frozen.trial, "measured with the champion's knobs undone");
  assert.deepEqual((await maybeQueueStack({ cfg: s.cfg, git: s.git }))?.ids, ["s1", "s2", "s3"], "a voided loss does not block the set");
  // Taken off the stack (t83's s10, re-run alone): no longer parked.
  unpark(s.cfg.stateDir, ["s2"], "re-run alone");
  assert.deepEqual(parked(s.cfg.stateDir).map((e) => e.id), ["s1", "s3"]);
});

test("while a large lever is open, an exact change forecast under the MDE is parked at submission instead of refused", async () => {
  const s = await setup();
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  addItem(s.cfg.stateDir, "Lever: dec_acc: coupled", { detail: "big [lever-goal acceptance:dec_acc: coupled]" });
  s.edit(1);
  const predict = [{ probe: "dec_tps", expect: "up" as const, pct: 0.3 }];
  const r = await loomTry(s.deps, { lever: "tiny exact", env: { TPS: "50.1" }, exact: true, predict });
  assert.equal(r.status, "stacked");
  assert.match(r.summary, /^Parked on the stack as s1 instead of measured alone: its forecast \(\+0\.30% dec_tps\)/);
  assert.equal(parked(s.cfg.stateDir)[0].from, "forecast");
  const no = await loomTry(s.deps, { lever: "tiny, not exact", env: { TPS: "50.2" }, predict });
  assert.equal(no.status, "refused");
});

test("the same source measured again against the same champion pools its earlier pairs instead of being a repeat", async () => {
  const s = await setup();
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const first = await loomTry(s.deps, { lever: "tiny", env: { TPS: "50.2" } });
  assert.equal(first.status, "rejected");
  const again = await loomTry(s.deps, { lever: "tiny", env: { TPS: "50.2" } });
  assert.notEqual(again.status, "repeat");
  assert.match(again.summary, /pooled 3 pairs from t2, the same source measured against t1/);
  assert.match(again.summary, /n=6\)/, "earlier pairs plus a fresh first look");
  // Pairs from another box or another SDK are never pooled: each box judges its own pairs on its own floors.
  const { poolableRow } = await import("../lib/trial.ts");
  const hash = s.ledger.query({ kind: "variant" }).find((e) => e.label === "t3")!.conditions!.hash as string;
  assert.ok(poolableRow(s.ledger, hash, "t1"), "the same source is poolable for a resubmission");
  assert.equal(poolableRow(s.ledger, hash, "t1", { box: "rig2" }), undefined, "not from a local row onto a box");
  assert.ok(poolableRow(s.ledger, hash, "t1", { box: undefined }), "local onto local");
  s.ledger.amend("t3", { sdk: "0.2.0" }, "test: measured on another SDK");
  assert.equal(poolableRow(s.ledger, hash, "t1", { box: undefined, sdk: "0.3.0" }), undefined, "not across SDKs");
  assert.ok(poolableRow(s.ledger, hash, "t1", { box: undefined, sdk: "0.2.0" }));
});

test("a change declared exact (as every stack is) that moves acceptance is not kept, however fast", async () => {
  const s = await setup({ commands: { build: 'mkdir -p {pkg} && echo "{\\"dec_tps\\": ${TPS:-50}, \\"code_acc\\": ${ACC:-0.56}}" > {pkg}/m.json' } });
  // As in the Inkling config, acceptance is measured but not a decision metric.
  const deps = { ...s.deps, cfg: { ...s.cfg, measure: { ...s.cfg.measure, ignore: ["code_acc"] } } };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50", ACC: "0.56" } });
  s.edit(1);
  const r = await loomTry(deps, { lever: "fast, not exact", env: { TPS: "55", ACC: "0.43" }, exact: true });
  assert.equal(r.status, "rejected");
  assert.match(r.cause!, /^not bit-identical, so not kept: code_acc 0\.56->0\.43/);
  assert.equal(readState(s.cfg.stateDir).champion!.label, "t1");
});

/* ---- the kernel proxy (lib/kernelproxy.ts) ---- */

test("kernel proxy: eligibility, metrics from a profile, and the floor of a kernel set", async () => {
  const { proxyKernels, proxyMetrics, proxyFloor } = await import("../lib/kernelproxy.ts");
  const mk = (body: string) => {
    const p = tmp("pkg-");
    fs.mkdirSync(path.join(p, "program"));
    fs.writeFileSync(path.join(p, "program", "llm.loom"), `kernel.def export("g_a") @g_a(%n: index) {\n  ${body}\n}\nkernel.def export("g_b") @g_b(%n: index) {\n  %b = y\n}\n`);
    return p;
  };
  const champ = mk("%a = x");
  const cand = mk("%a = z");
  const on = resolveConfig({ commands: { profile: "p {pkg} {scenario}" }, measure: { kernelProxy: { enabled: true } } }, { cwd: "/" });
  assert.deepEqual(proxyKernels(on, { exact: true, kernels: ["g_a"] }, champ, cand), ["g_a"]);
  assert.equal(proxyKernels(on, { exact: false, kernels: ["g_a"] }, champ, cand), undefined, "only exact changes");
  assert.equal(proxyKernels(on, { exact: true, kernels: ["g_b"] }, champ, cand), undefined, "a changed kernel it did not declare");
  assert.equal(proxyKernels({ ...on, measure: { ...on.measure, kernelProxy: { enabled: false, e2ePairs: 4 } } }, { exact: true, kernels: ["g_a"] }, champ, cand), undefined, "off by default");
  const out = "  session=1 dispatch g_a_r4  count=40 total=2.0 ms avg=1 us\n  session=1 dispatch g_b  count=40 total=8.0 ms avg=1 us\n" + JSON.stringify({ scenario: "dec", requests: 1, prompt_tokens: 9, completion_tokens: 10, steps: 10, wall_ms: 30 });
  const m = proxyMetrics(out, ["g_a"]);
  assert.deepEqual(m, { ok: true, metrics: { "g_a.kernel_ms": 0.2, kernel_ms: 0.2 } });
  assert.match((proxyMetrics(out, ["g_c"]) as any).detail, /g_c was not dispatched/);
  assert.equal(proxyFloor({ "g_a.kernel_ms": 0.8, "g_b.kernel_ms": 1.5 }, ["g_a", "g_b"]), 1.5);
  assert.equal(proxyFloor({ "g_a.kernel_ms": 0.8 }, ["g_a", "g_b"]), undefined, "uncalibrated: no proxy");
});

async function proxyWorld() {
  // The package: kernel g_a's body from $K; its device time from $KT (ms per 10 steps); dec_tps from $TPS.
  const build = `mkdir -p {pkg}/program && printf 'kernel.def export("g_a") @g_a(%%n: index) {\\n  %%a = %s\\n}\\n' "\${K:-x}" > {pkg}/program/llm.loom && echo "{\\"dec_tps\\": \${TPS:-50}}" > {pkg}/m.log && printf "  session=1 dispatch g_a  count=40 total=\${KT:-10} ms avg=1 us\\n{\\"scenario\\": \\"dec\\", \\"requests\\": 1, \\"prompt_tokens\\": 9, \\"completion_tokens\\": 10, \\"steps\\": 10, \\"wall_ms\\": 40}\\n" > {pkg}/stats.log`;
  const s = await setup({ commands: { build, perf: "cat {pkg}/m.log", profile: "cat {pkg}/stats.log # {scenario}" } });
  const cfg = { ...s.cfg, measure: { ...s.cfg.measure, kernelProxy: { enabled: true, e2ePairs: 3 } } };
  const deps = { ...s.deps, cfg };
  await loomTry(deps, { lever: "baseline", env: { K: "x", KT: "10", TPS: "50" } });
  // The proxy's calibration: g_a resolves 1% on this machine.
  const { writeCalibration, deviceKey } = await import("../lib/calibrate.ts");
  const { sdkVersion } = await import("../lib/conditions.ts");
  writeCalibration(s.cfg.stateDir, { device: deviceKey(sdkVersion(s.cfg.venv)), at: "x", pairs: 10, metrics: { "g_a.kernel_ms": { sdLog: 0.01, meanPct: 0, halfWidthPct: { "10": 1.0 } } } } as any);
  return { s, deps };
}

test("kernel proxy: an exact kernel-local change 5% faster on its kernel and not worse end to end is kept on the proxy", async () => {
  const { s, deps } = await proxyWorld();
  s.edit(1);
  const r = await loomTry(deps, { lever: "faster g_a", env: { K: "y", KT: "9.5", TPS: "50" }, exact: true, kernels: ["g_a"] });
  assert.equal(r.status, "kept", r.summary);
  assert.match(r.summary, /kernel_ms: 1\.00 -> 0\.95 \(-5\.00%/);
  assert.match(r.stages.find((x) => x.name === "perf")!.detail!, /^3 proxy pairs on g_a \(floor 1\.00%\), 3 end-to-end pairs as a guard/);
});

test("kernel proxy: a kernel win that costs end to end is not kept", async () => {
  const { s, deps } = await proxyWorld();
  s.edit(1);
  const r = await loomTry(deps, { lever: "faster g_a, slower step", env: { K: "y", KT: "9.5", TPS: "47" }, exact: true, kernels: ["g_a"] });
  assert.notEqual(r.status, "kept");
  assert.match(r.cause!, /^worse: kernel time \(g_a\) .*end to end slower/);
});

import { focusGuards, focusMeasureCfg } from "../lib/trial.ts";

// A long-context-only change: short decode/prefill from perf (m.json), long decode only from the long focus (long.json).
async function longWorld(focusPrimary?: Record<string, string[]>) {
  const build = 'mkdir -p {pkg} && echo "{\\"dec_tps\\": ${TPS:-50}, \\"pf8k_tps\\": ${PF:-1800}}" > {pkg}/m.json && echo "{\\"dec32k_tps\\": ${L32:-38}, \\"dec64k_tps\\": ${L64:-30}}" > {pkg}/long.json';
  const s0 = await setup({ commands: { build, perfFocus: { long: "cat {pkg}/long.json" } as any } });
  const cfg = { ...s0.cfg, measure: { ...s0.cfg.measure, primary: ["dec_tps", "pf8k_tps"], ...(focusPrimary ? { focusPrimary } : {}) } };
  const deps = { ...s0.deps, cfg };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50", PF: "1800", L32: "38", L64: "30" } });
  return { ...s0, deps };
}

test("focusPrimary: a long-context-only win is kept on its own metrics, with the short primary metrics as a non-inferiority guard", async () => {
  const s = await longWorld({ long: ["dec32k_tps", "dec64k_tps"] });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "long-context kv layout", focus: "long", env: { TPS: "50", PF: "1800", L32: "40.5", L64: "32.4" } });
  assert.equal(r.status, "kept", r.summary);
  assert.deepEqual(Object.keys(r.comparisons ?? {}).sort(), ["dec32k_tps", "dec64k_tps"]);
  assert.match(r.summary, /guard primary \(margin 1%, 3 pairs\): OK: dec_tps \+0\.00% .*pf8k_tps \+0\.00%/);
  assert.equal(readState(s.cfg.stateDir).champion?.label, "t2");
  // The same long win at the cost of short decode is rejected by the guard, not hidden by the long metrics.
  s.edit(2);
  const bad = await loomTry(s.deps, { lever: "long win, short loss", focus: "long", env: { TPS: "47", PF: "1800", L32: "43", L64: "35" } });
  assert.equal(bad.status, "rejected");
  assert.match(bad.cause!, /^guard primary regressed: dec_tps -6\.\d\d%/);
});

test("a focus whose benchmark reports no primary metric stops as unmeasured, naming the fix (it used to end as noise)", async () => {
  const s = await longWorld();
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "long-context kv layout", focus: "long", env: { TPS: "50", PF: "1800", L32: "40.5", L64: "32.4" } });
  assert.equal(r.status, "unmeasured");
  assert.match(r.cause!, /none of the primary metrics \(dec_tps, pf8k_tps\) was measured; this benchmark reports dec32k_tps, dec64k_tps: name this focus's own primary metrics in measure\.focusPrimary/);
});

test("focusPrimary changes nothing for other foci or without a focus; its guard covers only the default primaries it does not name", async () => {
  const s = await longWorld({ long: ["dec32k_tps", "dec64k_tps"] });
  assert.equal(focusMeasureCfg(s.deps.cfg, undefined), s.deps.cfg);
  assert.equal(focusMeasureCfg(s.deps.cfg, "decode"), s.deps.cfg);
  assert.deepEqual(focusMeasureCfg(s.deps.cfg, "long").measure.primary, ["dec32k_tps", "dec64k_tps"]);
  assert.deepEqual(focusGuards(s.deps.cfg, undefined), []);
  const g = focusGuards({ ...s.deps.cfg, measure: { ...s.deps.cfg.measure, focusPrimary: { long: ["dec32k_tps", "pf8k_tps"] } } }, "long", { dec_tps: 1.7 });
  assert.deepEqual(g, [{ name: "primary", command: s.deps.cfg.commands.perf, marginPct: 1.7, pairs: 3, metrics: ["dec_tps"] }], "the calibrated floor sets the margin");
  // A short-decode win without a focus is still decided on measure.primary.
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "short win", env: { TPS: "54", PF: "1800", L32: "38", L64: "30" } });
  assert.equal(r.status, "kept", r.summary);
  assert.doesNotMatch(r.summary, /guard primary/);
});

test("profile.timeline: a kept trial's automatic profile runs in timeline mode and its verdicts ride on the result", async () => {
  const FIX = new URL("./fixtures/profile/", import.meta.url).pathname;
  const s0 = await setup({ commands: { profile: `${FIX}fake_profile_timeline.sh {pkg} {scenario}` } });
  const deps = { ...s0.deps, cfg: { ...s0.cfg, profile: { ...s0.cfg.profile, timeline: { reader: "{workspace}/prof/tools/irpf_trace.py" } } } };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });
  s0.edit(1);
  const r = await loomTry(deps, { lever: "wider tile", env: { TPS: "54" } });
  assert.equal(r.status, "kept", r.summary);
  assert.match(r.summary, /profile:\n[\s\S]*timeline \(after the warm-up marker\): GPU busy 97\.6% of 1420\.0 ms[\s\S]*g_ink_moe_gu_nvfp4 \(\d+\.\d% of kernel time\): 1408 calls/);
  assert.doesNotMatch(r.summary, /Perfetto trace/, "no trace path in the short message");
  const pkg = readState(s0.cfg.stateDir).champion!.pkg!;
  const args = fs.readFileSync(path.join(pkg, "args.txt"), "utf-8");
  assert.match(args, /^.*\ndec\n--timeline\n.*\.dec-timeline\.irpf\n--irpf-reader\n.*prof\/tools\/irpf_trace\.py$/m);
});

test("research feedback: a trial citing an open technique (idea: T1) updates it and the library's ranking; unknown or closed ids are refused", async () => {
  const { readTechniques, writeTechniques } = await import("../lib/techniques.ts");
  const s0 = await setup();
  const deps = { ...s0.deps, cfg: { ...s0.cfg, researchRounds: { ...s0.cfg.researchRounds, enabled: true } } };
  const tech = (id: string, status = "open") => ({ id, kind: "mechanism", title: `technique ${id}`, mechanism: "m", source: "s", applies: "a", bound: "b", test: "t", rung: 1, gainPct: 5, p: 0.3, status, trials: [], added: "x", updated: "x" });
  writeTechniques(s0.cfg.stateDir, [tech("T1"), tech("T2"), tech("T3", "closed")] as any);
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });
  s0.edit(1);
  const won = await loomTry(deps, { lever: "T1 shortlist", idea: "T1", env: { TPS: "54" } });
  assert.equal(won.status, "kept", won.summary);
  assert.match(won.summary, /research: T1 kept in t2 \(\+8\.\d\d%\)/);
  s0.edit(2);
  const lost = await loomTry(deps, { lever: "T2 reuse", idea: "T2", env: { TPS: "45" } });
  assert.equal(lost.status, "rejected");
  assert.match(lost.summary, /research: T2 closed by t3/);
  const list = readTechniques(s0.cfg.stateDir);
  assert.deepEqual(list.map((x) => x.status), ["kept", "closed", "closed"]);
  const lib = fs.readFileSync(path.join(s0.cfg.workspace, "KNOWLEDGE.md"), "utf-8");
  assert.match(lib, /### Kept\n- T1 technique T1: kept in t2, \+8\.\d\d%[\s\S]*### Closed doors \(never re-proposed\)\n- T2 technique T2: closed by t3: worse: dec_tps -/);
  const refused = await loomTry(deps, { lever: "closed one", idea: "T3", env: {} });
  assert.equal(refused.status, "refused");
  assert.match(refused.summary, /T3 is not one of your recorded ideas or an open research technique/);
});

test("a trial's env merges onto the champion's: naming one knob keeps the champion's others; null removes one on purpose (AUDIT P1: t64-t66, t79)", async () => {
  const s = await setup();
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "54" } });
  assert.deepEqual(readState(s.cfg.stateDir).champion?.env, { TPS: "54" }, "the champion records the env its package was built with");
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "new knob", env: { OTHER: "1" } });
  // Built with the champion's TPS=54 (not the template default 50): the package is the champion's, byte for byte.
  assert.match(r.summary, /byte-identical to the champion's/);
  const row = s.ledger.query({ kind: "variant" }).find((e) => e.label === "t2")!;
  assert.deepEqual(row.env, { TPS: "54", OTHER: "1" });
  assert.deepEqual(row.envDiff, { vs: "t1", set: { OTHER: "1" }, removed: [] });
  s.edit(2);
  const r3 = await loomTry(s.deps, { lever: "drop the knob", env: { TPS: null } as any });
  assert.equal(r3.status, "rejected", "an explicit null removes the champion's knob: back to the default 50");
  const row3 = s.ledger.query({ kind: "variant" }).find((e) => e.label === "t3")!;
  assert.deepEqual(row3.envDiff?.removed, ["TPS"]);
  assert.equal(row3.env?.TPS, undefined);
});

test("with boxes, guard runs wait for the CPU lock like perf runs (a box runner's local build must not overlap a timed guard run; AUDIT P7)", async () => {
  const s0 = await setup();
  const lock = path.join(s0.cfg.stateDir, "cpu.lock");
  // The guard's first run takes the CPU lock (as a box runner's build would, held by a live pid); later runs must wait.
  const take = `[ -e ${lock}.once ] || { echo '{"pid": ${process.pid}, "who": "box build", "since": "x"}' > ${lock}; touch ${lock}.once; }`;
  let waits = 0;
  const deps = {
    ...s0.deps,
    sleep: async (ms: number) => {
      if (ms === 2000 && fs.existsSync(lock)) {
        waits++;
        fs.rmSync(lock);
      }
    },
    cfg: { ...s0.cfg, boxes: [{ ...(s0.cfg.boxes[0] ?? {}), name: "b1", host: "u@h", enabled: true } as any], measure: { ...s0.cfg.measure, guards: [{ name: "g", command: `${take}; cat {pkg}/m.json`, marginPct: 2, pairs: 2 }] } },
  };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });
  s0.edit(1);
  await loomTry(deps, { lever: "faster", env: { TPS: "54" } });
  assert.ok(fs.existsSync(`${lock}.once`), "the guard ran");
  assert.equal(waits, 1, "the guard run after the lock was taken waited for it");
});

test("stack env: the current champion's knobs plus each member's own change; a member equal to the champion is no clash (AUDIT P2, t79)", () => {
  const champ = { A: "1", TAU: "2.8" };
  const r = stackEnv(champ, [
    { id: "s1", diff: { set: { B: "1", TAU: "2.8" }, removed: [] } }, // TAU equals the champion's: no clash
    { id: "s2", diff: { set: { C: "1" }, removed: [] } },
    { id: "s3", diff: { set: { B: "2" }, removed: [] } }, // B differs from s1's: waits
    { id: "s4", diff: { set: {}, removed: ["A"] } },
  ]);
  assert.deepEqual(r.env, { TAU: "2.8", B: "1", C: "1" });
  assert.deepEqual(r.usable, ["s1", "s2", "s4"]);
  assert.deepEqual(r.clashing, ["s3"]);
});

test("stack estimates on different metrics never add up; each metric's group has its own trigger and carries its focus (AUDIT P2)", async () => {
  const s = await setup();
  const cfg = { ...s.cfg, measure: { ...s.cfg.measure, focusPrimary: { long: ["dec64k_tps"] } } };
  const base = { label: "t1", commit: "c" };
  park(cfg.stateDir, { lever: "a", commit: "x", base, env: {}, ideas: [], estimatePct: 1.2, metric: "dec_tps", from: "measured" });
  park(cfg.stateDir, { lever: "b", commit: "y", base, env: {}, ideas: [], estimatePct: 1.2, metric: "pf8k_tps", from: "measured" });
  park(cfg.stateDir, { lever: "c", commit: "z", base, env: {}, ideas: [], estimatePct: 0.5, metric: "dec64k_tps", from: "measured" });
  const sum = stackSummary(cfg);
  assert.equal(sum.groups.length, 3);
  for (const g of sum.groups) assert.equal(g.entries.length, 1, "one entry per metric: nothing summed across metrics");
  assert.equal(sum.groups.find((g) => g.metric === "dec64k_tps")!.focus, "long", "a long-context member is judged under focus long");
  assert.equal(await maybeQueueStack({ cfg, git: s.git }), undefined, "2.4% across two metrics is not a stack");
});

test("measure.varySeed nonExact: a non-exact trial's pairs each run at their own seed (both arms alike); an exact trial keeps the command's seed (AUDIT P9)", async () => {
  const seeds = path.join(tmp(), "seeds.log");
  const s0 = await setup({ commands: { perf: `echo "\${LOOM_PERF_SEED:-none}" >> ${seeds}; cat {pkg}/m.json` } });
  const deps = { ...s0.deps, cfg: { ...s0.cfg, measure: { ...s0.cfg.measure, varySeed: "nonExact" as const, seedBase: 42 } } };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });
  fs.rmSync(seeds, { force: true });
  s0.edit(1);
  await loomTry(deps, { lever: "threshold", env: { TPS: "54" } });
  const got = fs.readFileSync(seeds, "utf-8").trim().split("\n");
  assert.ok(got.length >= 4, got.join(","));
  assert.deepEqual(got.slice(0, 4), ["42", "42", "43", "43"], "pair i at seed 42+i, both arms of a pair alike");
  fs.rmSync(seeds, { force: true });
  s0.edit(2);
  await loomTry(deps, { lever: "exact kernel", env: { TPS: "58" }, exact: true });
  assert.ok(fs.readFileSync(seeds, "utf-8").trim().split("\n").every((x) => x === "none"), "an exact trial: no seed override");
});

test("stack dedupe: a hand stack containing parked changes is not parked again; a newer version supersedes its parked one", async () => {
  const s = await setup();
  // Real git: c2 holds c1's change plus more; c1 does not hold c2's.
  const c0 = (await defaultRunner("git", ["rev-parse", "HEAD"], { cwd: s.ws })).stdout.trim();
  fs.writeFileSync(path.join(s.ws, "a.py"), "a = 1\n");
  await s.git.commitAll("a");
  const c1 = (await defaultRunner("git", ["rev-parse", "HEAD"], { cwd: s.ws })).stdout.trim();
  fs.writeFileSync(path.join(s.ws, "b.py"), "b = 1\n");
  await s.git.commitAll("b");
  const c2 = (await defaultRunner("git", ["rev-parse", "HEAD"], { cwd: s.ws })).stdout.trim();
  assert.equal(await s.git.contains(c2, c0, c1), true);
  assert.equal(await s.git.contains(c1, c0, c2), false);
  // Membership by a table: X contains Y when holds[X] includes Y.
  const holds: Record<string, string[]> = { big: ["m1", "m2"], v2: ["old"], m1: [], m2: [], old: [] };
  const git = { contains: async (onto: string, _from: string, to: string) => onto === to || (holds[onto] ?? []).includes(to) };
  const base = { label: "t1", commit: "c0" };
  const entry = (commit: string, set: Record<string, string> = {}) => ({ trial: `t-${commit}`, lever: commit, commit, base, env: {}, envDiff: { set, removed: [] }, ideas: [], estimatePct: 0.3, metric: "dec_tps", from: "measured" as const });
  const sd = s.cfg.stateDir;
  for (const c of ["m1", "m2", "old"]) park(sd, entry(c));
  assert.deepEqual(await stackRelation(git, s.ledger, sd, entry("big")), { kind: "combination", ids: ["s1", "s2"] });
  assert.deepEqual(await stackRelation(git, s.ledger, sd, entry("v2")), { kind: "supersedes", ids: ["s3"] });
  assert.deepEqual(await stackRelation(git, s.ledger, sd, entry("new")), { kind: "new", ids: [] });
  // Knobs count too: a parked change setting K=1 is not inside one that does not set it.
  park(sd, entry("knob", { K: "1" }));
  holds.v3 = ["knob"];
  assert.deepEqual(await stackRelation(git, s.ledger, sd, entry("v3")), { kind: "new", ids: [] });
  assert.deepEqual(await stackRelation(git, s.ledger, sd, entry("v3", { K: "1" })), { kind: "supersedes", ids: ["s4"] });
});

test("fastTrack: a clear win stops perf at the first look, and is recorded on the row, the champion and as an event", async () => {
  const s = await setup();
  const cfg = { ...s.cfg, fastTrack: { enabled: true, minLowerPct: 1, floorMult: 3 } };
  const deps = { ...s.deps, cfg };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(deps, { lever: "clear", env: { TPS: "56" } });
  assert.equal(r.status, "kept");
  const row = s.ledger.query({ kind: "variant", label: "t2" }).at(-1)!;
  assert.equal(row.fastTrack?.metric, "dec_tps");
  assert.equal(row.fastTrack?.pairs, 3, "stopped at the first look");
  assert.equal(row.verdict, "better", "the verdict text is unchanged");
  assert.equal(readState(cfg.stateDir).champion?.fastTrack?.metric, "dec_tps");
  const { readEvents } = await import("../lib/events.ts");
  assert.ok(readEvents(cfg.stateDir).some((e) => e.type === "fast-track" && e.text.startsWith("t2 clear")));
});

test("a guard with when: acceptance runs when the drafter or sampler changed (paths, knobs) and is skipped otherwise", async () => {
  const s = await setup();
  const guards = [{ name: "heldout", command: s.cfg.commands.perf!, marginPct: 2, pairs: 2, when: "acceptance" as const, blind: true, metrics: ["dec_tps"], acceptancePaths: ["kit/draft/**"], acceptanceKnobs: "^DSPARK_" }];
  const cfg = { ...s.cfg, measure: { ...s.cfg.measure, guards } };
  const deps = { ...s.deps, cfg };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const kernel = await loomTry(deps, { lever: "kernel win", env: { TPS: "54" } });
  assert.equal(kernel.status, "kept");
  assert.doesNotMatch(kernel.summary, /guard heldout/, "no acceptance move, no drafter change: not run");
  s.edit(2);
  const knob = await loomTry(deps, { lever: "drafter knob", env: { TPS: "58", DSPARK_X: "1" } });
  assert.equal(knob.status, "kept");
  assert.match(knob.summary, /guard heldout .*blind: dec_tps PASS/);
  fs.mkdirSync(path.join(s.ws, "kit", "draft"), { recursive: true });
  fs.writeFileSync(path.join(s.ws, "kit", "draft", "gen.py"), "x = 1\n");
  const draft = await loomTry(deps, { lever: "drafter code", env: { TPS: "62", DSPARK_X: "1" } });
  assert.equal(draft.status, "kept");
  assert.match(draft.summary, /guard heldout .*blind: dec_tps PASS/);
});

test("loom_try credits: recorded on the row, in the champion commit as 'Technique from', merged into CREDITS.md; a mention without credits is a note", async () => {
  const s = await setup();
  fs.writeFileSync(path.join(s.ws, "CREDITS.md"), "# Credits\n\nCurated by hand.\n");
  await defaultRunner("git", ["add", "CREDITS.md"], { cwd: s.ws });
  await defaultRunner("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "credits"], { cwd: s.ws });
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "paged kv", env: { TPS: "54" }, hypothesis: "Paged KV blocks as in ExLlama.", credits: [{ url: "https://github.com/turboderp/exllamav2", author: "turboderp", ref: "exllamav2" }] });
  assert.equal(r.status, "kept");
  assert.equal(s.ledger.query({ kind: "variant", label: "t2" }).at(-1)!.credits?.[0].ref, "exllamav2");
  const msg = (await defaultRunner("git", ["log", "-1", "--format=%B"], { cwd: s.ws })).stdout;
  assert.match(msg, /Technique from turboderp \(exllamav2\), https:\/\/github\.com\/turboderp\/exllamav2/);
  const credits = fs.readFileSync(path.join(s.ws, "CREDITS.md"), "utf-8");
  assert.ok(credits.startsWith("# Credits\n\nCurated by hand.\n"));
  assert.match(credits, /- t2: Paged KV blocks as in ExLlama\./);
  s.edit(2);
  const n = await loomTry(s.deps, { lever: "radix cache", env: { TPS: "58" }, hypothesis: "Radix prefix cache like SGLang." });
  assert.match(n.summary, /attribution: this trial mentions SGLang but has no credits/);
  assert.equal(n.status, "kept", "a note, never a refusal");
});

test("a harness re-run (input.rerun) of a decided change is not refused as its near-duplicate", async () => {
  const { nearDuplicate } = await import("../lib/creativity.ts");
  const s = await setup();
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  const lines = Array.from({ length: 40 }, (_, i) => `acc[${i}] = fmaf(w[${i}], x[${i}], acc[${i}]);`).join("\n");
  fs.writeFileSync(path.join(s.ws, "kernel.py"), `${lines}\n`);
  const first = await loomTry(s.deps, { lever: "slower", env: { TPS: "40" } });
  assert.equal(first.status, "rejected");
  fs.writeFileSync(path.join(s.ws, "kernel.py"), `${lines}\n# same change\n`);
  const twin = await loomTry(s.deps, { lever: "slower again", env: { TPS: "40" } });
  assert.match(twin.summary, /near-duplicate/);
  const rerun = await loomTry(s.deps, { lever: "slower again", env: { TPS: "40" }, rerun: "rule change" });
  assert.doesNotMatch(rerun.summary, /near-duplicate/);
  void nearDuplicate;
});

test("a gate failure reads with the gate's own verdict and reason first, without the box's ssh banner (t105)", async () => {
  const gate = `echo 'SELF_CONSISTENCY_T1 FAIL identical=52/100'; echo '{"verdict": "FAIL", "reason": "T=1 d0!=d3 (52/100)"}'; echo 'The use of this system is restricted to authorized persons only.  All others will be prosecuted to the full extent of the law.' >&2; exit 1`;
  const s = await setup({ commands: { gate } });
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "prefill stack", env: { TPS: "56" } });
  assert.equal(r.status, "rejected");
  assert.match(r.summary, /gate FAIL: T=1 d0!=d3 \(52\/100\)/);
  assert.doesNotMatch(r.summary, /authorized persons/);
});
