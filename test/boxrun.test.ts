// job_start box: NAME on a box with its own runner (boxes[].safeRun; lib/boxrun.ts, scripts/box-run.mjs), end to end
// against a stand-in: a fake ssh that runs the remote command here, and fake bg/wait runners with the real ones'
// contract. Preflight, the queue lock, the run and its exit, a halt's fault report and DENY line. No box, no GPU.
//
//   node --test test/boxrun.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { describeExit, preflightScript, scriptsOf, startScript } from "../lib/boxrun.ts";
import { readEvents } from "../lib/events.ts";
import { tmp } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

/** A workspace with box "dualrig" whose ssh and runner are local stand-ins; the box's files live under `remote`. */
function world(denyOnFault = false, extra: { box?: Record<string, unknown>; top?: Record<string, unknown> } = {}) {
  const ws = tmp("brw-");
  const remote = tmp("brbox-");
  const bin = path.join(remote, "bin");
  const locks = path.join(remote, "locks");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(locks, "jobs"), { recursive: true });
  const w = (f: string, body: string) => {
    fs.writeFileSync(path.join(bin, f), body);
    fs.chmodSync(path.join(bin, f), 0o755);
  };
  // ssh [opts] HOST REMOTE: run REMOTE here.
  w("ssh", `#!/bin/bash\nfor last; do :; done\nexec bash -c "$last"\n`);
  // bg TAG [opts] -- CMD...: detached; END rc=N in the log like safe-run; a command that touches HALT exits 99.
  w("bg", `#!/bin/bash\ntag=$1; shift; while [ "$1" != "--" ]; do echo "opt $1" >> ${locks}/opts.log; shift; done; shift\nJ=${locks}/jobs; ( "$@" > $J/$tag.out 2>&1; rc=$?; [ -e ${locks}/HALT ] && rc=99; cat $J/$tag.out > $J/$tag.log; echo "END rc=$rc" >> $J/$tag.log; echo $rc > $J/$tag.rc ) &\necho "$! $J/$tag.log"\n`);
  // wait TAG MAX: 124 while running, else the log and the run's exit code.
  w("wait", `#!/bin/bash\nJ=${locks}/jobs; for i in $(seq 1 20); do [ -e $J/$1.rc ] && { cat $J/$1.log; exit $(cat $J/$1.rc); }; sleep 0.1; done; exit 124\n`);
  fs.writeFileSync(
    path.join(ws, "loom-distro.json"),
    // Through bash: the test machine's /tmp is mounted noexec.
    JSON.stringify({ workspace: ".", jobs: { box: true }, ...extra.top, boxes: [{ name: "dualrig", host: "amd@box", sshBin: "bash", sshArgs: [path.join(bin, "ssh")], safeRun: { bg: `bash ${path.join(bin, "bg")}`, wait: `bash ${path.join(bin, "wait")}`, locks, denyOnFault, dryRunEnv: "DRY_RUN=1" }, ...extra.box }] }),
  );
  return { ws, remote, locks };
}

function run(ws: string, req: Record<string, unknown>) {
  const file = path.join(ws, "req.json");
  fs.writeFileSync(file, JSON.stringify({ tag: "t1", priority: "quality", who: "kernels/bench", ...req }));
  return spawnSync("node", ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/box-run.mjs`, ws, "dualrig", file], { encoding: "utf-8", env: { ...process.env, LOOM_DISTRO_TEST: "1" }, timeout: 60_000 });
}

test("the scripts a command runs are found for the preflight", () => {
  assert.deepEqual(scriptsOf("cd /x && DRY_RUN=1 bash runs/a/run_gate.sh --n 3 | tee log"), ["runs/a/run_gate.sh"]);
  assert.deepEqual(scriptsOf("python3 -B bench/bench_headline.py --runs 3; ./post.sh"), ["bench/bench_headline.py", "./post.sh"]);
  assert.deepEqual(scriptsOf("loom-serve --model x"), []);
  const sr = { bg: "~/q/bin/safe-run-bg", wait: "~/q/bin/safe-run-wait", locks: "~/q/locks" };
  assert.match(preflightScript(sr, ["a.sh"]), /^if \[ -e ~\/q\/locks\/HALT \].*bash -n 'a\.sh'/);
  assert.equal(startScript(sr, { tag: "t", cmd: "bash a.sh 'x y'", priority: "other", who: "w", device: "both", timeoutS: 2400 }), `~/q/bin/safe-run-bg 't' '-d' 'both' '-t' '2400' -- bash -c 'bash a.sh '\\''x y'\\'''`);
  assert.match(describeExit(99), /HALTED the box/);
});

test("a box run: preflight, the queue, the detached run, its output and exit code", () => {
  const { ws, remote, locks } = world();
  fs.writeFileSync(path.join(remote, "gate.sh"), "echo dec_tps=201.3\nexit 0\n");
  const r = run(ws, { cmd: `bash ${remote}/gate.sh`, device: "both", timeoutS: 600 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /preflight: ok/);
  assert.match(r.stdout, /started t1 on dualrig/);
  assert.match(r.stdout, /dec_tps=201\.3\nEND rc=0/);
  assert.match(r.stdout, /t1: done$/m);
  assert.deepEqual(fs.readFileSync(path.join(locks, "opts.log"), "utf-8").trim().split("\n"), ["opt -d", "opt both", "opt -t", "opt 600"]);
  assert.match(fs.readFileSync(path.join(ws, ".loom-distro", "gpu-locks.log"), "utf-8"), /dualrig/, "it went through the box's queue lock");
});

test("the preflight refuses a missing or broken script, and a halted box, before the queue", () => {
  const { ws, remote, locks } = world();
  const missing = run(ws, { cmd: `bash ${remote}/nope.sh` });
  assert.equal(missing.status, 3);
  assert.match(missing.stdout, /preflight: missing .*nope\.sh[\s\S]*refused by the preflight/);
  fs.writeFileSync(path.join(remote, "broken.sh"), "if then fi(\n");
  assert.equal(run(ws, { cmd: `bash ${remote}/broken.sh` }).status, 4);
  fs.writeFileSync(path.join(remote, "ok.sh"), "true\n");
  fs.writeFileSync(path.join(locks, "HALT"), "2026-12-05 19:35 dev=both amdgpu page fault\n");
  const halted = run(ws, { cmd: `bash ${remote}/ok.sh` });
  assert.equal(halted.status, 98);
  assert.match(halted.stdout, /the box is halted:\n2026-12-05 19:35 dev=both amdgpu page fault/);
  assert.equal(fs.existsSync(path.join(ws, ".loom-distro", "gpu-locks.log")), false, "never queued");
});

test("a run that halts the box leaves a fault report and an incident, and with denyOnFault its script in DENY", () => {
  const { ws, remote, locks } = world(true);
  fs.writeFileSync(path.join(remote, "fault.sh"), `echo "page fault" > ${locks}/HALT\nexit 1\n`);
  const r = run(ws, { cmd: `bash ${remote}/fault.sh` });
  assert.equal(r.status, 99);
  assert.match(r.stdout, /HALTED the box.*Fault report: .*t1\.fault\.md; .*fault\.sh added to DENY/);
  const report = fs.readFileSync(path.join(ws, ".loom-distro", "box-run", "t1.fault.md"), "utf-8");
  assert.match(report, /command: bash .*fault\.sh[\s\S]*== HALT\npage fault/);
  assert.match(fs.readFileSync(path.join(locks, "DENY"), "utf-8"), /^# .* denied by the harness: run t1 halted the box\n.*fault\\\.sh\n$/);
  const ev = readEvents(path.join(ws, ".loom-distro")).at(-1)!;
  assert.equal(ev.type, "incident");
  assert.match(ev.text, /t1 halted dualrig.*loom-pi gpu halt-clear dualrig/);
});

test("job_start box: on a safeRun box runs through box-run as an ordinary job: its log ends with the verdict", async () => {
  const { ws, remote } = world();
  fs.writeFileSync(path.join(remote, "bench.sh"), "echo pf16k=6043\n");
  const tools: Record<string, any> = {};
  const handlers: Record<string, Function[]> = {};
  const pi: any = { on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool: (t: any) => (tools[t.name] = t), registerCommand() {}, sendMessage() {}, events: { on() {}, emit() {} } };
  (await import("../extensions/jobs.ts")).default(pi);
  for (const f of handlers.session_start ?? []) await f({}, { cwd: ws });
  const r = await tools.job_start.execute("1", { name: "bench", cmd: `bash ${remote}/bench.sh`, box: "dualrig", device: "both", priority: "quality" }, undefined, undefined, { cwd: ws });
  assert.match(r.content[0].text, /started bench .* on box dualrig/);
  const req = JSON.parse(fs.readFileSync(fs.readdirSync(path.join(ws, ".loom-distro", "box-run")).map((f) => path.join(ws, ".loom-distro", "box-run", f)).find((f) => f.endsWith(".json"))!, "utf-8"));
  assert.deepEqual([req.priority, req.device, req.cmd], ["quality", "both", `bash ${remote}/bench.sh`]);
  const { JobStore } = await import("../lib/jobs.ts");
  const store = new JobStore(path.join(ws, ".loom-distro", "jobs"));
  for (let i = 0; i < 300 && store.status("bench")?.state === "running"; i++) await new Promise((res) => setTimeout(res, 100));
  assert.equal(store.status("bench")?.state, "done", store.tail("bench"));
  assert.match(store.tail("bench"), /pf16k=6043[\s\S]*: done\n?$/);
  for (const f of handlers.session_shutdown ?? []) await f({}, {});
});

test("loom-pi gpu halt-clear: nothing to do without a HALT; never clears when the box's health check fails", () => {
  const { ws, locks } = world();
  const clear = (reason?: string) => spawnSync(`${ROOT}/bin/loom-pi`, ["gpu", "halt-clear", "dualrig", ...(reason ? ["--reason", reason] : [])], { cwd: ws, encoding: "utf-8", env: { ...process.env, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` } });
  assert.match(clear().stderr, /--reason TEXT/);
  assert.match(clear("reviewed").stdout, /no HALT on dualrig/);
  fs.writeFileSync(path.join(locks, "HALT"), "amdgpu ring timeout\n");
  const r = clear("it's fine; $(touch pwned)");
  assert.match(r.stdout, /== HALT\namdgpu ring timeout[\s\S]*amd-smi does not answer: not clearing/);
  assert.ok(fs.existsSync(path.join(locks, "HALT")), "left in place");
  assert.ok(!fs.existsSync(path.join(ws, "pwned")) && !fs.existsSync("pwned"), "the reason is never run");
});

test("a dry run first (the box's variable, GPUs hidden, no queue): a failing one stops there; a passing one runs", () => {
  const { ws, remote } = world();
  fs.writeFileSync(path.join(remote, "gate.sh"), `if [ "$DRY_RUN" = 1 ]; then [ "$ROCR_VISIBLE_DEVICES" = -1 ] || exit 9; test -e ${remote}/deploy.json || { echo "MISSING: deploy.json"; exit 1; }; echo "DRY_RUN=1 PASS"; exit 0; fi\necho dec_tps=180\n`);
  const bad = run(ws, { cmd: `bash ${remote}/gate.sh`, dryRun: true });
  assert.equal(bad.status, 5);
  assert.match(bad.stdout, /MISSING: deploy\.json[\s\S]*dry run: failed[\s\S]*refused: its dry run failed/);
  assert.equal(fs.existsSync(path.join(ws, ".loom-distro", "gpu-locks.log")), false, "never queued");
  fs.writeFileSync(path.join(remote, "deploy.json"), "{}");
  const good = run(ws, { cmd: `bash ${remote}/gate.sh`, dryRun: true });
  assert.equal(good.status, 0, good.stdout);
  assert.match(good.stdout, /DRY_RUN=1 PASS\ndry run: ok[\s\S]*dec_tps=180/);
});

test("results: the run's result files close its output as a table, the legs side by side", () => {
  const { ws, remote } = world();
  const out = path.join(remote, "abba");
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(remote, "gate.sh"), `for leg in A1 B1; do v=100; [ $leg = B1 ] && v=103; echo "{\\"summary\\": {\\"dec_tps\\": {\\"median\\": $v}}}" > ${out}/$leg.json; done\n`);
  const r = run(ws, { cmd: `bash ${remote}/gate.sh`, results: [`${out}/*.json`], keys: "median" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /== results\n\[1\] .*A1\.json\n\[2\] .*B1\.json\nkey \| \[1\] \| \[2\] \| Δ% last vs \[1\]\nsummary\.dec_tps\.median \| 100 \| 103 \| 3\.00%/);
});

test("devices: a run takes only its device's lock (both or none: every device); an unknown device is refused before the queue", () => {
  const { ws, remote } = world(false, { box: { devices: ["r9700", "igpu"] } });
  fs.writeFileSync(path.join(remote, "ok.sh"), "true\n");
  const acquires = () => fs.readFileSync(path.join(ws, ".loom-distro", "gpu-locks.log"), "utf-8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.event === "acquire");
  assert.equal(run(ws, { cmd: `bash ${remote}/ok.sh`, device: "igpu" }).status, 0);
  assert.equal(run(ws, { cmd: `bash ${remote}/ok.sh`, device: "both" }).status, 0);
  assert.equal(run(ws, { cmd: `bash ${remote}/ok.sh` }).status, 0);
  assert.deepEqual(acquires().map((l) => [l.gpu, l.devices.join("+")]), [["dualrig", "igpu"], ["dualrig", "igpu+r9700"], ["dualrig", "igpu+r9700"]]);
  const bad = run(ws, { cmd: `bash ${remote}/ok.sh`, device: "egpu" });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /box dualrig has no device egpu: its devices are igpu, r9700 \(or both\)/);
  assert.equal(acquires().length, 3, "never queued");
});

test("queue fairness: a lane with boxRun.maxQueuedPerLane runs queued for the box is refused at once (exit 7)", async () => {
  const { tryAcquire } = await import("../lib/gpulock.ts");
  const { ws, remote } = world(false, { top: { boxRun: { maxQueuedPerLane: 2 } } });
  fs.writeFileSync(path.join(remote, "ok.sh"), "true\n");
  const sd = path.join(ws, ".loom-distro");
  const w = (who: string) => ({ who, purpose: "sweep", priority: "quality" as const, timing: true });
  assert.ok(tryAcquire(sd, "dualrig", w("ds-perf")).ok, "the box is busy");
  assert.ok(!tryAcquire(sd, "dualrig", w("kernels/bench")).ok);
  assert.ok(!tryAcquire(sd, "dualrig", w("kernels/bench")).ok);
  const r = run(ws, { cmd: `bash ${remote}/ok.sh` });
  assert.equal(r.status, 7, r.stdout + r.stderr);
  assert.match(r.stdout, /kernels\/bench already has 2 job\(s\) queued for dualrig[\s\S]*t1: refused: this lane already has/);
});

test("deep preflight: a missing cd target, interpreter or script a shell script runs, and bad arguments fail before the queue", () => {
  const { ws, remote } = world();
  const queued = () => fs.existsSync(path.join(ws, ".loom-distro", "gpu-locks.log"));
  const cd = run(ws, { cmd: `cd ${remote}/nodir && bash gate.sh` });
  assert.equal(cd.status, 3);
  assert.match(cd.stdout, /preflight: cd target missing: .*nodir/);
  const py = run(ws, { cmd: `${remote}/venv03-sqtt/bin/python3 ${remote}/x.py` });
  assert.equal(py.status, 3);
  assert.match(py.stdout, /preflight: missing or not executable: .*venv03-sqtt\/bin\/python3/);
  fs.writeFileSync(path.join(remote, "outer.sh"), `# ${remote}/commented.py is not checked\npython3 ${remote}/perf.py --n 3\n`);
  const nested = run(ws, { cmd: `bash ${remote}/outer.sh` });
  assert.equal(nested.status, 3);
  assert.match(nested.stdout, /preflight: .*outer\.sh runs .*\/perf\.py, which is missing/);
  assert.doesNotMatch(nested.stdout, /commented/);
  // argparse: an invalid choice fails here; the script never ran for real (its marker is absent).
  const marker = path.join(remote, "ran");
  fs.writeFileSync(path.join(remote, "bench.py"), `import argparse\np = argparse.ArgumentParser()\np.add_argument("mode", choices=["dec", "pf16k", "c4"])\na = p.parse_args()\nopen(${JSON.stringify(marker)}, "a").write(a.mode)\n`);
  const bad = run(ws, { cmd: `cd ${remote} && python3 bench.py code` });
  assert.equal(bad.status, 6, bad.stdout);
  assert.match(bad.stdout, /invalid choice: 'code' \(choose from .*dec.*pf16k.*c4.*\)[\s\S]*preflight: bench\.py rejects its arguments[\s\S]*cannot import\)/);
  assert.equal(queued(), false, "never queued");
  assert.equal(fs.existsSync(marker), false);
  // A good run passes every check and runs once; a script without argparse is never run by the check.
  fs.writeFileSync(path.join(remote, "plain.py"), `open(${JSON.stringify(marker)}, "a").write("p")\n`);
  const good = run(ws, { cmd: `cd ${remote} && python3 bench.py dec && python3 plain.py` });
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.equal(fs.readFileSync(marker, "utf-8"), "decp", "each ran exactly once, in the run");
});

test("deep preflight steps: cd carries to relative paths; dynamic paths and an unknown cd are skipped", async () => {
  const { preflightSteps } = await import("../lib/boxrun.ts");
  assert.deepEqual(preflightSteps("cd /x && DRY_RUN=1 timeout 600 ~/v/bin/python3 -B b.py --mode code > o.log"), [
    { kind: "cd", path: "/x" },
    { kind: "exe", path: "~/v/bin/python3" },
    { kind: "script", path: "b.py" },
  ]);
  assert.deepEqual(preflightSteps("source ~/venv/bin/activate; python3 /a/p.py 'x y' 3"), [
    { kind: "source", path: "~/venv/bin/activate" },
    { kind: "script", path: "/a/p.py" },
    { kind: "args", interp: "python3", path: "/a/p.py", argv: ["x y", "3"] },
  ]);
  assert.deepEqual(preflightSteps("cd $D && python3 x.py && bash /abs/y.sh $ARG; python3 -m pytest"), [{ kind: "cd" }, { kind: "script", path: "/abs/y.sh" }]);
});

test("the record: every run appends a row to box-runs.jsonl with its phases, lever, stage, wait and GPU seconds; its job meta gets the phases", () => {
  const { ws, remote } = world();
  fs.writeFileSync(path.join(remote, "gate.sh"), 'echo "LOOM_PHASE server-ready 1765400000"\necho "LOOM_PHASE measure-start 2025-12-10T21:00:00Z"\necho LOOM_PHASE measure-end\necho dec=1\n');
  const meta = path.join(ws, "job.meta");
  fs.writeFileSync(meta, JSON.stringify({ name: "g", cmd: "x", startedAt: new Date().toISOString() }));
  assert.equal(run(ws, { cmd: `bash ${remote}/gate.sh`, lever: "hc_fused_cdu_le16", stage: "gate", jobMeta: meta, results: ["/x/*.json"] }).status, 0);
  assert.equal(run(ws, { cmd: `bash ${remote}/missing.sh`, stage: "nonsense" }).status, 3);
  const rows = fs.readFileSync(path.join(ws, ".loom-distro", "box-runs.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(rows.length, 2);
  const [ok, pre] = rows;
  assert.deepEqual([ok.tag, ok.box, ok.lever, ok.stage, ok.exit, ok.verdict, ok.results], ["t1", "dualrig", "hc_fused_cdu_le16", "gate", 0, "done", ["/x/*.json"]]);
  assert.deepEqual(Object.keys(ok.phases).sort(), ["acquired", "measure-start", "queued", "released", "server-ready"]);
  assert.equal(ok.phases["server-ready"], new Date(1765400000 * 1000).toISOString());
  assert.deepEqual(ok.marked, ["measure-end"], "a marker without a time is listed, not timed");
  assert.ok(ok.waitS >= 0 && ok.gpuS >= 0);
  assert.deepEqual([pre.stage, pre.exit, pre.gpuS, pre.phases.acquired], ["other", 3, 0, undefined], "a preflight refusal is recorded, never acquired");
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(meta, "utf-8")).phases).sort(), ["acquired", "measure-start", "queued", "released", "server-ready"]);
});

test("box usage: busy %, wait/hold and empty-queue minutes per box over a window, across workspaces", async () => {
  const { boxUsage, formatBoxUsage } = await import("../lib/boxruns.ts");
  const t0 = Date.parse("2026-12-10T00:00:00Z");
  const at = (min: number) => new Date(t0 + min * 60_000).toISOString();
  const row = (box: string, q: number, a: number | undefined, r: number, exit = 0, ready?: number) => ({
    ts: at(r), tag: "x", box, who: "w", stage: "other" as const, priority: "trial", exit, verdict: "", waitS: a === undefined ? 0 : (a - q) * 60, gpuS: a === undefined ? 0 : (r - a) * 60,
    phases: { queued: at(q), ...(a !== undefined ? { acquired: at(a) } : {}), released: at(r), ...(ready !== undefined ? { "server-ready": at(ready) } : {}) },
  });
  // dualrig over 0..120 min: held 10-40 (one run waited 5 min from 5) and 30-60 on another device (overlap 30-40), queue
  // empty 0-5 and 60-120; a preflight refusal at 90 has no hold.
  const rows = [row("dualrig", 5, 10, 40, 0, 15), row("dualrig", 30, 30, 60, 1), row("dualrig", 90, undefined, 90, 3), row("rig3", 0, 0, 120)];
  const u = boxUsage(rows, t0, t0 + 120 * 60_000);
  const g = u.find((x) => x.box === "dualrig")!;
  assert.deepEqual([g.runs, g.failed, g.busyPct, g.waitH, g.holdH, g.emptyMin, g.bootH], [3, 2, 41.7, 0.08, 1, 65, 0.08]);
  assert.equal(u.find((x) => x.box === "rig3")!.busyPct, 100);
  assert.match(formatBoxUsage(u, 2).join("\n"), /dualrig: busy 41\.7%, 3 runs \(2 failed\), wait 0\.08 h \/ hold 1 h \(0\.1x\), empty queue 65 min, boot before ready 0\.08 h/);
});

test("look-ahead: while another timing run holds the box, the argument check and dry run wait for this run's turn; the job_start message says to prepare the next", async () => {
  const { tryAcquire, release } = await import("../lib/gpulock.ts");
  const { spawn } = await import("node:child_process");
  const { ws, remote } = world();
  const sd = path.join(ws, ".loom-distro");
  const marker = path.join(remote, "checked");
  // The argument check leaves a marker: it must not appear while the other run measures.
  fs.writeFileSync(path.join(remote, "bench.py"), `import argparse, sys\nopen(${JSON.stringify(marker)}, "a").write("x")\np = argparse.ArgumentParser()\np.add_argument("mode", choices=["dec"])\np.parse_args()\n`);
  const other = tryAcquire(sd, "dualrig", { who: "ds-perf", purpose: "abba", priority: "trial", timing: true });
  assert.ok(other.ok);
  const file = path.join(ws, "req.json");
  fs.writeFileSync(file, JSON.stringify({ tag: "t1", priority: "quality", who: "kernels/bench", cmd: `cd ${remote} && python3 bench.py code` }));
  const child = spawn("node", ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/box-run.mjs`, ws, "dualrig", file], { env: { ...process.env, LOOM_DISTRO_TEST: "1" } });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  const exited = new Promise<number>((res) => child.on("exit", (c) => res(c ?? -1)));
  // Sync point: box-run says it is queued behind the other run.
  for (let i = 0; i < 600 && !/queued for dualrig/.test(out); i++) await new Promise((r) => setTimeout(r, 50));
  assert.match(out, /dualrig is measuring: the argument check wait for this run's turn/);
  assert.equal(fs.existsSync(marker), false, "nothing ran on the box's CPU beside the timing run");
  release(sd, "dualrig", other.id);
  assert.equal(await exited, 6, out);
  assert.match(out, /invalid choice: 'code'[\s\S]*t1: refused by the preflight \(the script rejects its arguments/);
  assert.ok(fs.existsSync(marker), "it ran in its own turn");

  const tools: Record<string, any> = {};
  const handlers: Record<string, Function[]> = {};
  const pi: any = { on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool: (t: any) => (tools[t.name] = t), registerCommand() {}, sendMessage() {}, events: { on() {}, emit() {} } };
  (await import("../extensions/jobs.ts")).default(pi);
  for (const f of handlers.session_start ?? []) await f({}, { cwd: ws });
  fs.writeFileSync(path.join(remote, "ok.sh"), "true\n");
  const r = await tools.job_start.execute("1", { name: "nxt", cmd: `bash ${remote}/ok.sh`, box: "dualrig" }, undefined, undefined, { cwd: ws });
  assert.match(r.content[0].text, /Look ahead: while it runs, prepare your next candidate now .*never build on dualrig while it measures.*queue it with job_start box: dualrig right away.*at most 2 queued per lane/);
  for (const f of handlers.session_shutdown ?? []) await f({}, {});
});

test("screen: with boxRun.screen on, a screen whose best pair cannot reach the bar rejects (exit 8) without the full run; a passing one runs it; off, it is skipped", () => {
  const on = { top: { boxRun: { screen: { enabled: true, barPct: 0, slackPct: 1 } } } };
  const { ws, remote } = world(false, on);
  const full = path.join(remote, "full-ran");
  fs.writeFileSync(path.join(remote, "gates.sh"), `echo x >> ${full}\n`);
  fs.writeFileSync(path.join(remote, "bad.sh"), "echo 'LOOM_SCREEN dec_tps=-4.1 pf16k_tps=-2.5'\necho 'LOOM_SCREEN dec_tps=-3.0 pf16k_tps=-1.2'\n");
  const r = run(ws, { cmd: `bash ${remote}/gates.sh`, screen: { cmd: `bash ${remote}/bad.sh` }, lever: "w8a", stage: "gate" });
  assert.equal(r.status, 8, r.stdout + r.stderr);
  assert.match(r.stdout, /screen: reject \(2 pair\(s\); best bound pf16k_tps -0\.2% vs bar 0%\)[\s\S]*t1: rejected by the screen \(it only rejects; nothing was kept\); best bound/);
  assert.equal(fs.existsSync(full), false, "the full run never started");
  const row = JSON.parse(fs.readFileSync(path.join(ws, ".loom-distro", "box-runs.jsonl"), "utf-8").trim().split("\n").at(-1)!);
  assert.deepEqual([row.exit, row.screen], [8, { verdict: "reject", bestUpperPct: -0.2, barPct: 0, pairs: 2 }]);
  fs.writeFileSync(path.join(remote, "good.sh"), "echo 'LOOM_SCREEN dec_tps=-1.5 pf16k_tps=-0.4'\n");
  const g = run(ws, { cmd: `bash ${remote}/gates.sh`, screen: { cmd: `bash ${remote}/good.sh` } });
  assert.equal(g.status, 0, g.stdout);
  assert.match(g.stdout, /screen: pass/);
  assert.equal(fs.readFileSync(full, "utf-8"), "x\n");
  // A screen with a missing script fails the preflight, before the queue.
  assert.equal(run(ws, { cmd: `bash ${remote}/gates.sh`, screen: { cmd: `bash ${remote}/nope.sh` } }).status, 3);
  const off = world();
  fs.writeFileSync(path.join(off.remote, "gates.sh"), "true\n");
  const o = run(off.ws, { cmd: `bash ${off.remote}/gates.sh`, screen: { cmd: `bash ${remote}/bad.sh` } });
  assert.equal(o.status, 0);
  assert.match(o.stdout, /screen skipped: boxRun\.screen is off/);
});

test("screen rule and replay: reject only when no metric's best pair + slack reaches the bar; the replay counts changed verdicts and saved rounds", async () => {
  const { parseScreen, replay, screenVerdict } = await import("../lib/screen.ts");
  const rule = { barPct: 0, slackPct: 1 };
  assert.deepEqual(parseScreen("x\nLOOM_SCREEN a=+1.5 b=-2 junk\nLOOM_SCREEN a=0.5\n"), [{ a: 1.5, b: -2 }, { a: 0.5 }]);
  assert.equal(screenVerdict([{ a: -3 }, { a: -0.5 }], rule).verdict, "pass", "one pair within the slack");
  assert.equal(screenVerdict([{ a: -3, b: -1.1 }], rule).verdict, "reject");
  assert.equal(screenVerdict([], rule).verdict, "pass", "nothing to judge by");
  const round = (c: number, t: number, ms?: [number, number]) => ({ c: { dec_tps: c, ...(ms ? { step_ms: ms[0] } : {}) }, t: { dec_tps: t, ...(ms ? { step_ms: ms[1] } : {}) } });
  const rows = [
    { label: "t1", verdict: "worse: dec_tps -5%", rounds: [round(100, 95), round(100, 94), round(100, 95)] },
    { label: "t2", verdict: "better: dec_tps +3%", rounds: [round(100, 97.5), round(100, 98.5), round(100, 110)] },
    { label: "t3", verdict: "noise", rounds: [round(100, 95, [10, 9]), round(100, 95, [10, 9])] },
    { label: "t4", verdict: "worse", rounds: [round(100, 90)] },
  ];
  const rep = replay(rows, rule, 2);
  assert.equal(rep.rows, 3, "t4 has too few rounds");
  assert.equal(rep.rejects, 2);
  assert.deepEqual(rep.changed.map((c) => c.label), ["t2"], "a kept row screened out is a changed verdict");
  assert.equal(rep.roundsSaved, 1, "t1's third round; t3 passes on its latency metric");
});

test("background fill: after the box's queue has been empty idleMin, one item starts as a box-run behind every waiter; busy boxes and a lost claim start nothing", async () => {
  const { FillWatch, fillTick, nextFillItem } = await import("../lib/boxfill.ts");
  const { tryAcquire, release, gpuStatus } = await import("../lib/gpulock.ts");
  const { loadConfig } = await import("../lib/config.ts");
  const items = [{ name: "champ-remeasure", box: "dualrig", cmd: "bash champ.sh" }, { name: "prof-sweep", box: "dualrig", cmd: "bash prof.sh", device: "igpu" }];
  const { ws } = world(false, { top: { boxRun: { fill: { enabled: true, idleMin: 2, items } } } });
  const cfg = loadConfig(ws);
  const sd = cfg.stateDir;
  const watch = new FillWatch();
  const started: Array<[string, string]> = [];
  const start = (n: string, c: string) => started.push([n, c]);
  const t0 = Date.parse("2026-12-10T12:00:00Z");
  const busy = tryAcquire(sd, "dualrig", { who: "kernels", purpose: "gate", priority: "trial", timing: true });
  assert.deepEqual(fillTick(cfg, watch, start, () => false, t0), [], "held: not idle");
  release(sd, "dualrig", busy.id);
  assert.deepEqual(fillTick(cfg, watch, start, () => false, t0 + 60_000), [], "empty for 0 min");
  assert.deepEqual(fillTick(cfg, watch, start, () => false, t0 + 2 * 60_000), [], "empty for 1 min");
  assert.deepEqual(fillTick(cfg, watch, start, () => true, t0 + 4 * 60_000), [], "a fill job of ours is running");
  assert.deepEqual(fillTick(cfg, watch, start, () => false, t0 + 4 * 60_000), ["boxfill-champ-remeasure"]);
  const req = JSON.parse(fs.readFileSync(started[0][1].match(/'([^']+\.json)'$/)![1], "utf-8"));
  assert.deepEqual([req.priority, req.fill, req.stage, req.lever, req.cmd], ["other", true, "fill", "fill:champ-remeasure", "bash champ.sh"]);
  // Another workspace on the same lock root lost the claim; the next item is round robin.
  assert.deepEqual(fillTick(cfg, new FillWatch(), start, () => false, t0), []);
  assert.deepEqual(fillTick(cfg, new FillWatch(), start, () => false, t0 + 3 * 60_000), [], "claimed by the first");
  assert.equal(nextFillItem(sd, items, "dualrig")?.name, "prof-sweep");
  // A fill waiter goes behind every other waiter, even a later one of the same priority.
  assert.ok(tryAcquire(sd, "dualrig", { who: "x", purpose: "hold", priority: "trial", timing: true }).ok);
  tryAcquire(sd, "dualrig", { who: "fill", purpose: "f", priority: "other", timing: true, fill: true });
  tryAcquire(sd, "dualrig", { who: "late", purpose: "l", priority: "other", timing: true });
  assert.deepEqual(gpuStatus(sd, "dualrig").waiters.map((w) => w.who), ["late", "fill"]);
});

test("background fill claim: one workspace per box until it lapses (by the claim's own time)", async () => {
  const { claimFill } = await import("../lib/boxfill.ts");
  const sd = tmp("claim-");
  const t0 = Date.parse("2030-01-01T00:00:00Z");
  assert.equal(claimFill(sd, "dualrig", t0), true);
  assert.equal(claimFill(sd, "dualrig", t0 + 4 * 60_000), false);
  assert.equal(claimFill(sd, "dualrig", t0 + 6 * 60_000), true, "lapsed after 5 min");
});
