// Item 3: pre-lock CPU phase (build/no-op/lint/kernels/serve-check before GPU lock),
// submit-time no-op hash check, synchronous loom_check (lib/precheck.ts), and full file lists in rebase notes.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/precheck.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { Ledger } from "../lib/ledger.ts";
import { takeNext } from "../lib/queue.ts";
import { readState, updateState } from "../lib/state.ts";
import { submitTrial } from "../lib/submit.ts";
import { checkCandidate, freeze, loomTry, runFrozen, trialHash } from "../lib/trial.ts";
import { tmp } from "./helpers.ts";

const quiet = { procs: async () => [], busy: () => [0], tempC: () => 45, exists: () => false, memAvailableBytes: () => 100 * 2 ** 30 };
const BUILD = 'mkdir -p {pkg} && cp {src}/kernel.py {pkg}/kernel.py && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json';

async function workspace(extra: Record<string, any> = {}) {
  const ws = tmp("precheck-");
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  await defaultRunner("git", ["config", "user.email", "t@t"], { cwd: ws });
  await defaultRunner("git", ["config", "user.name", "t"], { cwd: ws });
  fs.writeFileSync(path.join(ws, "kernel.py"), "v = 0\n");
  const raw = {
    workspace: ".",
    ...extra,
    commands: { build: BUILD, perf: "cat {pkg}/m.json", ...(extra.commands ?? {}) },
  };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
  const cfg = resolveConfig(raw, { cwd: ws });
  const git = new Git(defaultRunner, ws, cfg.source);
  await git.commitAll("init");
  await git.excludeLocally(".loom-distro");
  fs.appendFileSync(path.join(ws, ".git", "info", "exclude"), "loom-distro.json\n");
  return { ws, cfg, git, ledger: new Ledger(cfg.ledgerPath) };
}

test("pre-lock CPU phase: beforeGpu is NEVER called when build, no-op, lint, kernels or serveCheck fails, and IS called after CPU stages pass", async () => {
  const w = await workspace({
    commands: {
      serveCheck: "bash -c 'grep -q BAD_VGPR {pkg}/kernel.py && { echo \"VGPR 243 > 240\" >&2; exit 1; } || true'",
    },
  });
  const deps = { cfg: w.cfg, run: defaultRunner, ledger: w.ledger, git: w.git, probe: quiet, sleep: async () => {} };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });

  // 1. Failing serveCheck must reject BEFORE calling beforeGpu (0 GPU lock held!).
  let gpuTakes = 0;
  let gpuReleases = 0;
  const beforeGpu = async () => {
    gpuTakes++;
    return () => { gpuReleases++; };
  };
  fs.writeFileSync(path.join(w.ws, "kernel.py"), "BAD_VGPR = 1\n");
  const in1 = { lever: "vgpr blowup", env: { TPS: "60" } };
  const f1 = await freeze(deps, in1, await trialHash(w.git, in1));
  const r1 = await runFrozen({ ...deps, beforeGpu }, in1, f1);
  assert.equal(r1.status, "rejected", r1.summary);
  assert.match(r1.cause ?? "", /^serve-check:.*VGPR 243 > 240/);
  assert.equal(gpuTakes, 0, "GPU lock must NOT be taken when serve-check fails");

  // 2. Passing CPU stages acquires GPU lock via beforeGpu AFTER serve-check and ALWAYS releases it.
  fs.writeFileSync(path.join(w.ws, "kernel.py"), "v = 2\n");
  const in2 = { lever: "good change", env: { TPS: "60" } };
  const f2 = await freeze(deps, in2, await trialHash(w.git, in2));
  const r2 = await runFrozen({ ...deps, beforeGpu }, in2, f2);
  assert.equal(r2.status, "kept", r2.summary);
  assert.equal(gpuTakes, 1, "GPU lock acquired once after CPU stages pass");
  assert.equal(gpuReleases, 1, "GPU lock cleanly released after trial");
});

test("pre-lock CPU phase: if champion changes while waiting for GPU lock in beforeGpu, lock is released and CPU phase re-rebases/rebuilds", async () => {
  const w = await workspace();
  const deps = { cfg: w.cfg, run: defaultRunner, ledger: w.ledger, git: w.git, probe: quiet, sleep: async () => {} };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });

  fs.writeFileSync(path.join(w.ws, "other.py"), "o = 1\n");
  const inp = { lever: "waits for gpu", env: { TPS: "60" } };
  const frozen = await freeze(deps, inp, await trialHash(w.git, inp));

  // Simulate another trial becoming champion on the FIRST beforeGpu wait.
  let takes = 0;
  let releases = 0;
  const beforeGpu = async () => {
    takes++;
    if (takes === 1) {
      fs.writeFileSync(path.join(w.ws, "kernel.py"), "v = 99\n");
      const newCommit = await w.git.commitAll("champion t99");
      updateState(w.cfg.stateDir, (s) => {
        s.champion = { ...s.champion!, label: "t99", commit: newCommit };
      });
    }
    return () => { releases++; };
  };
  const r = await runFrozen({ ...deps, beforeGpu }, inp, frozen);
  assert.equal(r.status, "kept", r.summary);
  assert.equal(takes, 2, "released lock after champion moved, rebuilt on CPU, then re-acquired");
  assert.equal(releases, 2, "both GPU lock acquisitions cleanly released");
});

test("submitTrial rejects a no-op (source files in scope and env identical to champion) synchronously before queueing", async () => {
  const w = await workspace({ trial: { async: "always", maxInFlight: 3 } });
  const deps = { cfg: w.cfg, run: defaultRunner, ledger: w.ledger, git: w.git, probe: quiet, sleep: async () => {} };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });

  // Edit an out-of-scope file (or nothing at all) with identical env -> submitTrial rejects immediately as no-op!
  const r = await submitTrial({ cfg: w.cfg, ledger: w.ledger, git: w.git, probe: quiet, startRunner: () => {} }, { lever: "nothing changed", env: { TPS: "50" } });
  assert.equal(r.kind, "repeat", "same exact hash hits repeat first");

  // With a different focus (not a repeat hash, but identical source & env) -> submit-time no-op refuses synchronously!
  const w2 = await workspace({
    trial: { async: "always", maxInFlight: 3 },
    commands: { perfFocus: { decode: "echo '{\"dec_tps\": 50}'" } },
  });
  const deps2 = { cfg: w2.cfg, run: defaultRunner, ledger: w2.ledger, git: w2.git, probe: quiet, sleep: async () => {} };
  await loomTry(deps2, { lever: "baseline", env: { TPS: "50" } });
  const r2 = await submitTrial({ cfg: w2.cfg, ledger: w2.ledger, git: w2.git, probe: quiet, startRunner: () => {} }, { lever: "focus no-op", focus: "decode", env: { TPS: "50" } });
  assert.equal(r2.kind, "refused", r2.text);
  assert.match(r2.text, /^No-op: source files in scope and env knobs are identical to champion t1/);
  assert.equal(takeNext(w2.cfg.stateDir), undefined, "nothing was queued");
});

test("checkCandidate (loom_check) runs build, no-op, lint, kernels and serveCheck synchronously without touching queue, ledger or GPU", async () => {
  const w = await workspace({
    commands: {
      serveCheck: "bash -c 'grep -q OVER_VGPR {pkg}/kernel.py && { echo \"serve-compile: 243 VGPR\" >&2; exit 1; } || true'",
    },
  });
  const deps = { cfg: w.cfg, run: defaultRunner, ledger: w.ledger, git: w.git, probe: quiet, sleep: async () => {} };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });
  const seqBefore = readState(w.cfg.stateDir).trialSeq;
  const rowsBefore = w.ledger.query({ kind: "variant" }).length;

  // 1. Identical tree -> fails synchronously at no-op.
  const cNoop = await checkCandidate(deps);
  assert.equal(cNoop.ok, false);
  assert.match(cNoop.summary, /FAIL at no-op/);

  // 2. VGPR blowup -> fails synchronously at serve-check.
  fs.writeFileSync(path.join(w.ws, "kernel.py"), "OVER_VGPR = 1\n");
  const cBad = await checkCandidate(deps);
  assert.equal(cBad.ok, false);
  assert.match(cBad.summary, /FAIL at serve-check/);
  assert.match(cBad.summary, /243 VGPR/);

  // 3. Clean edit -> passes synchronously.
  fs.writeFileSync(path.join(w.ws, "kernel.py"), "v = 3\n");
  const cOk = await checkCandidate(deps);
  assert.equal(cOk.ok, true, cOk.summary);
  assert.match(cOk.summary, /Pre-check PASS/);
  assert.equal(readState(w.cfg.stateDir).trialSeq, seqBefore, "trialSeq untouched");
  assert.equal(w.ledger.query({ kind: "variant" }).length, rowsBefore, "ledger untouched");
  assert.equal(takeNext(w.cfg.stateDir), undefined, "queue untouched");
});

test("rebaseOntoChampion reports full file list (not truncated to 4 files)", async () => {
  const w = await workspace({ trial: { async: "always", maxInFlight: 3 } });
  const deps = { cfg: w.cfg, run: defaultRunner, ledger: w.ledger, git: w.git, probe: quiet, sleep: async () => {} };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });
  const submit = (lever: string, env: Record<string, string>) => submitTrial({ cfg: w.cfg, ledger: w.ledger, git: w.git, probe: quiet, startRunner: () => {} }, { lever, env });

  for (let i = 1; i <= 6; i++) fs.writeFileSync(path.join(w.ws, `f${i}.py`), `v = ${i}\n`);
  assert.equal((await submit("six files", { TPS: "45" })).kind, "queued");
  fs.writeFileSync(path.join(w.ws, "mine.py"), "m = 1\n");
  assert.equal((await submit("mine", { TPS: "60" })).kind, "queued");

  const t2 = takeNext(w.cfg.stateDir)!;
  const r2 = await runFrozen(deps, t2.input, t2.frozen);
  assert.equal(r2.status, "rejected");

  const t3 = takeNext(w.cfg.stateDir)!;
  const r3 = await runFrozen(deps, t3.input, t3.frozen);
  assert.equal(r3.status, "kept", r3.summary);
  for (let i = 1; i <= 6; i++) assert.match(r3.summary, new RegExp(`f${i}\\.py`), `must include f${i}.py in full list`);
});
