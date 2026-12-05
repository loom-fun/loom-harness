// Detached box async trials (lib/boxasync.ts + scripts/box-worker.py + lib/gpulock.ts):
// fake-box end-to-end tests covering detached setsid execution, credential stripping, orphan server reap,
// exclusive box + laptop locks, hard stop time (stopAt), and reconnect ingestion with async audit markers.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/boxasync.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { cancelBatch, ingestBatch, launchBatch, pollBatch, stageBatch } from "../lib/boxasync.ts";
import { resolveConfig } from "../lib/config.ts";
import { readEvents } from "../lib/events.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { gpuStatus, release as releaseGpu, tryAcquire } from "../lib/gpulock.ts";
import { Ledger } from "../lib/ledger.ts";
import { queued } from "../lib/queue.ts";
import { submitTrial } from "../lib/submit.ts";
import { loomTry } from "../lib/trial.ts";
import { tmp } from "./helpers.ts";

const FAKE_SSH = new URL("./fixtures/fake-ssh-remote.sh", import.meta.url).pathname;
const quiet = { procs: async () => [], busy: () => [0], tempC: () => 45, exists: () => false, memAvailableBytes: () => 100 * 2 ** 30 };
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitFor = async (f: () => Promise<boolean> | boolean, ms = 15_000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await f()) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return await f();
};

async function fakeBoxWorld(extra: Record<string, any> = {}) {
  const ws = tmp("async-ws-");
  const remoteRoot = tmp("async-box-");
  const srvPidFile = path.join(remoteRoot, "orphan.pid");
  const envLeakFile = path.join(remoteRoot, "env_check.txt");
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  await defaultRunner("git", ["config", "user.email", "t@t"], { cwd: ws });
  await defaultRunner("git", ["config", "user.name", "t"], { cwd: ws });
  fs.writeFileSync(path.join(ws, "kernel.py"), "v = 0\n");

  const BUILD = 'mkdir -p {pkg} && cp {src}/kernel.py {pkg}/kernel.py && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json';
  const PERF = `bash -c 'setsid sleep 300 >/dev/null 2>&1 & echo $! >> ${srvPidFile}; echo "HF=$HF_TOKEN KEY=$API_KEY" > ${envLeakFile}; cat {pkg}/m.json'`;
  const raw = {
    workspace: ".",
    gpuLocks: { enabled: true },
    thermal: { maxStartC: 90, timeoutS: 30 },
    trial: { async: "always", maxInFlight: 5 },
    measure: {
      looks: [3],
      guards: [{ name: "g1", command: "cat {pkg}/m.json", marginPct: 2, pairs: 2 }],
      ...(extra.measure ?? {}),
    },
    commands: {
      build: BUILD,
      perf: PERF,
      ...(extra.commands ?? {}),
    },
    boxes: [
      {
        name: "fakebox",
        host: "u@fakebox",
        sshBin: FAKE_SSH,
        sshArgs: [],
        pathMap: { [ws]: remoteRoot },
        vars: { python: "python3" },
        enabled: true,
      },
    ],
  };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
  const cfg = resolveConfig(raw, { cwd: ws });
  const git = new Git(defaultRunner, ws, cfg.source);
  await git.commitAll("init");
  await git.excludeLocally(".loom-distro");
  fs.appendFileSync(path.join(ws, ".git", "info", "exclude"), "loom-distro.json\n");
  const ledger = new Ledger(cfg.ledgerPath);
  // Establish baseline champion t1 (TPS=50).
  const baseDeps = { cfg, run: defaultRunner, ledger, git, probe: quiet, sleep: async () => {} };
  const baseRes = await loomTry(baseDeps, { lever: "baseline", env: { TPS: "50" } });
  assert.equal(baseRes.status, "baseline", baseRes.summary);
  // Clear pid file from baseline run so we only assert on box-worker spawned servers.
  fs.rmSync(srvPidFile, { force: true });
  return { ws, remoteRoot, srvPidFile, envLeakFile, cfg, git, ledger };
}

test("end-to-end detached box async trials: stage, launch, reap orphan servers, strip creds, ingest with async audit markers", async () => {
  const w = await fakeBoxWorld();
  const prevHf = process.env.HF_TOKEN;
  const prevKey = process.env.API_KEY;
  process.env.HF_TOKEN = "secret-hf-should-not-leak";
  process.env.API_KEY = "secret-key-should-not-leak";
  try {
    const submit = (lever: string, env: Record<string, string>) =>
      submitTrial({ cfg: w.cfg, ledger: w.ledger, git: w.git, probe: quiet, startRunner: () => {} }, { lever, env });

    // Queue 2 trials: t2 (better: 60 vs 50 = +20%) and t3 (worse: 40 vs 50 = -20%).
    fs.writeFileSync(path.join(w.ws, "kernel.py"), "v = 2\n");
    assert.equal((await submit("win +20%", { TPS: "60" })).kind, "queued");
    fs.writeFileSync(path.join(w.ws, "other.py"), "o = 3\n");
    assert.equal((await submit("lose -20%", { TPS: "40" })).kind, "queued");

    const items = queued(w.cfg.stateDir);
    assert.equal(items.length, 2);

    const staged = await stageBatch({
      cfg: w.cfg,
      boxName: "fakebox",
      items,
      git: w.git,
      run: defaultRunner,
      maxMinutes: 10,
      pairs: 3,
    });
    assert.equal(staged.manifest.trials.length, 2);
    assert.equal(staged.skipped.length, 0);

    const rec = await launchBatch({
      cfg: w.cfg,
      boxName: "fakebox",
      stageDir: staged.stageDir,
      remoteDir: staged.remoteDir,
      manifest: staged.manifest,
      run: defaultRunner,
      localCopy: true,
    });
    assert.ok(rec.workerPid > 0);
    assert.ok(rec.lockId, "acquired exclusive detached laptop GPU lock");

    // While running, a second laptop lock acquire must be refused (exclusive!).
    const second = tryAcquire(w.cfg.stateDir, "fakebox", { who: "other", purpose: "test", priority: "trial", timing: true }, { share: false });
    assert.equal(second.ok, false, "box must stay exclusive while detached batch owns it");

    // Wait for the detached box worker to finish both trials cleanly.
    const finished = await waitFor(async () => {
      const p = await pollBatch({ cfg: w.cfg, batchId: rec.batchId, run: defaultRunner });
      return !!p.done;
    }, 20_000);
    assert.equal(finished, true, "detached box worker wrote batch.done.json");

    // Verify credentials were stripped from box worker environment!
    const envCheck = fs.readFileSync(w.envLeakFile, "utf-8").trim();
    assert.equal(envCheck, "HF= KEY=", `credentials must never reach box worker: ${envCheck}`);

    // Verify EVERY orphan setsid server started by perf commands was reaped!
    const srvPids = fs.readFileSync(w.srvPidFile, "utf-8").trim().split("\n").map(Number).filter(Boolean);
    assert.ok(srvPids.length >= 6, `expected >= 6 spawned servers, saw ${srvPids.length}`);
    for (const pid of srvPids) {
      assert.equal(alive(pid), false, `orphan server pid ${pid} must be reaped by box-worker`);
    }

    // Reconnect & ingest raw results -> normal decide() verdicts marked async with batchId & box (tweak a)!
    const ing = await ingestBatch({ cfg: w.cfg, batchId: rec.batchId, ledger: w.ledger, run: defaultRunner, localCopy: true });
    assert.equal(ing.verdicts.length, 2);
    const v2 = ing.verdicts.find((v) => v.trial === "t2")!;
    const v3 = ing.verdicts.find((v) => v.trial === "t3")!;
    assert.equal(v2.status, "better", JSON.stringify(v2));
    assert.equal(v3.status, "worse", JSON.stringify(v3));
    assert.equal(v2.async, true);
    assert.equal(v2.batchId, rec.batchId);
    assert.equal(v2.box, "fakebox");

    // Verify ledger & events carry async audit markers (tweak a).
    const rows = w.ledger.query({ kind: "variant" }).filter((r) => r.label === "t2" || r.label === "t3");
    assert.equal(rows.length, 2);
    for (const r of rows) {
      assert.equal(r.conditions?.async, true);
      assert.equal(r.conditions?.batchId, rec.batchId);
      assert.equal(r.conditions?.box, "fakebox");
      assert.match(r.verdict ?? "", new RegExp(`\\[async:${rec.batchId}@fakebox\\]`));
    }
    const evs = readEvents(w.cfg.stateDir).filter((e) => e.type === "async-result");
    assert.equal(evs.length, 2);
    assert.equal(evs[0].data?.async, true);
    assert.equal(evs[0].data?.batchId, rec.batchId);
    assert.equal(evs[0].data?.box, "fakebox");

    // Laptop detached GPU lock must be released after ingest!
    assert.equal(gpuStatus(w.cfg.stateDir, "fakebox").holders.length, 0, "detached lock released after ingest");
  } finally {
    if (prevHf === undefined) delete process.env.HF_TOKEN;
    else process.env.HF_TOKEN = prevHf;
    if (prevKey === undefined) delete process.env.API_KEY;
    else process.env.API_KEY = prevKey;
  }
});

test("exclusive locks: detached laptop lock survives dead launcher PID until released; box flock refuses concurrent worker (exit 11)", async () => {
  const d = tmp("excl-");
  const future = new Date(Date.now() + 3600_000).toISOString();
  // Acquire detached lock with a nonexistent PID 999999 -> must NOT be reaped by clearDead!
  const got = tryAcquire(d, "rig2", {
    who: "async-b1",
    purpose: "detached batch",
    priority: "trial",
    timing: true,
    pid: 999999,
    detached: true,
    expiresAt: future,
  }, { share: false });
  assert.equal(got.ok, true);
  assert.equal(gpuStatus(d, "rig2").holders.length, 1, "detached lock survives nonexistent local pid");
  const blocked = tryAcquire(d, "rig2", { who: "live", purpose: "t", priority: "trial", timing: true }, { share: false });
  assert.equal(blocked.ok, false);
  releaseGpu(d, "rig2", got.id);
  assert.equal(gpuStatus(d, "rig2").holders.length, 0);

  // Box-side flock exclusivity: two box-worker.py processes pointing to the same lockFile.
  const workerPy = new URL("../scripts/box-worker.py", import.meta.url).pathname;
  const lockFile = path.join(d, "gpu.lock");
  const b1 = path.join(d, "b1");
  const b2 = path.join(d, "b2");
  fs.mkdirSync(b1, { recursive: true });
  fs.mkdirSync(b2, { recursive: true });
  const m1 = { batchId: "b1", box: "fakebox", cwd: d, lockFile, stopAt: future, maxStartC: 0, trials: [{ trial: "t1", lever: "slow", pairs: 1, perfChampCmd: "sleep 3", perfTrialCmd: "sleep 3", guards: [], env: {} }] };
  const m2 = { batchId: "b2", box: "fakebox", cwd: d, lockFile, stopAt: future, maxStartC: 0, trials: [] };
  fs.writeFileSync(path.join(b1, "manifest.json"), JSON.stringify(m1));
  fs.writeFileSync(path.join(b2, "manifest.json"), JSON.stringify(m2));
  const p1 = (await import("node:child_process")).spawn("python3", [workerPy, b1], { stdio: "ignore", detached: true });
  try {
    assert.ok(await waitFor(() => fs.existsSync(path.join(b1, "worker.state.json")), 5000));
    const r2 = spawnSync("python3", [workerPy, b2], { encoding: "utf-8" });
    assert.equal(r2.status, 11, `second worker must refuse with exit 11 when locked, got ${r2.status}: ${r2.stderr}`);
  } finally {
    try { process.kill(p1.pid!, "SIGTERM"); } catch {}
  }
});

test("hard stop time (stopAt, tweak b): box-worker stops cleanly at deadline, kills active step & writes stoppedReason=deadline", async () => {
  const d = tmp("deadline-");
  const workerPy = new URL("../scripts/box-worker.py", import.meta.url).pathname;
  const pidFile = path.join(d, "slow.pid");
  const bdir = path.join(d, "batch");
  fs.mkdirSync(bdir, { recursive: true });
  const stopAt = new Date(Date.now() + 2500).toISOString();
  fs.writeFileSync(path.join(bdir, "manifest.json"), JSON.stringify({
    batchId: "b-dead",
    box: "fakebox",
    cwd: d,
    lockFile: path.join(d, "gpu.lock"),
    stopAt,
    maxStartC: 0,
    trials: [
      {
        trial: "t1",
        lever: "slow",
        pairs: 3,
        perfChampCmd: `setsid sleep 60 >/dev/null 2>&1 & echo $! > ${pidFile}; sleep 60`,
        perfTrialCmd: `echo '{"dec_tps": 50}'`,
        guards: [],
        env: {},
      },
      {
        trial: "t2",
        lever: "never-started",
        pairs: 1,
        perfChampCmd: `echo '{"dec_tps": 50}'`,
        perfTrialCmd: `echo '{"dec_tps": 60}'`,
        guards: [],
        env: {},
      },
    ],
  }));

  const t0 = Date.now();
  const r = spawnSync("python3", [workerPy, bdir], { encoding: "utf-8", timeout: 15_000 });
  const elapsedS = (Date.now() - t0) / 1000;
  assert.equal(r.status, 0, r.stderr);
  assert.ok(elapsedS < 9, `worker must stop near deadline (took ${elapsedS.toFixed(1)}s)`);
  const done = JSON.parse(fs.readFileSync(path.join(bdir, "batch.done.json"), "utf-8"));
  assert.equal(done.stoppedReason, "deadline");
  assert.ok(done.skipped.includes("t2"), "second trial skipped after deadline");
  const slowPid = Number(fs.readFileSync(pidFile, "utf-8").trim());
  assert.equal(alive(slowPid), false, "slow setsid child reaped at deadline");
});
