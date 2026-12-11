// loom_submit's transports (lib/transport*.ts): local, safeRun and boxjob run one StepRequest each and return a
// StepResult, recording a box-runs.jsonl row with the step's phases. Box transports run against stand-ins: a fake ssh
// that runs the remote command here, and fake safe-run bg/wait. No box, no GPU, no network.
//
//   node --test test/transport.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../lib/config.ts";
import { readBoxRuns } from "../lib/boxruns.ts";
import { readEvents } from "../lib/events.ts";
import { getTransport, loadTransports } from "../lib/transport.ts";
import { tmp } from "./helpers.ts";

const SSH = new URL("./fixtures/fake-ssh.sh", import.meta.url).pathname;

function localWs(extra: Record<string, unknown> = {}) {
  const ws = tmp("tr-local-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ws, ...extra }));
  return { ws, cfg: loadConfig(ws) };
}

const req = (o: Record<string, unknown>) => ({ box: "local", tag: "t1-bench-1", stage: "bench", who: "lane", cmd: "true", ...o }) as any;

test("local: runs the command here under the local GPU lock, with its phases, a box-runs row and its exit code", async () => {
  await loadTransports();
  const { ws, cfg } = localWs();
  const out: string[] = [];
  const r = await getTransport("local").run(cfg, req({ cmd: 'echo "LOOM_PHASE measure-start 1765400000"; echo LOOM_PAIR {}; exit 1', lever: "tile" }), { out: (s) => out.push(s) });
  assert.equal(r.rc, 1);
  assert.match(r.tail, /LOOM_PAIR \{\}[\s\S]*t1-bench-1: failed \(exit 1\)/);
  assert.match(out.join(""), /LOOM_PAIR/, "progress streams as it happens");
  assert.deepEqual(Object.keys(r.phases).sort(), ["acquired", "measure-start", "queued", "released"]);
  const row = readBoxRuns(cfg.stateDir).at(-1)!;
  assert.deepEqual([row.box, row.stage, row.exit, row.lever], ["local", "bench", 1, "tile"]);
  assert.match(fs.readFileSync(path.join(cfg.stateDir, "gpu-locks.log"), "utf-8"), /"gpu":"local"/, "a bench holds the local GPU lock");
  assert.ok(fs.existsSync(path.join(cfg.stateDir, "submit-steps", "t1-bench-1", "step.log")));
  // A CPU step (stage, check, build) takes no GPU lock; a halt (exit 99) raises an incident.
  const before = fs.readFileSync(path.join(cfg.stateDir, "gpu-locks.log"), "utf-8");
  const b = await getTransport("local").run(cfg, req({ tag: "t1-build", stage: "build", cmd: `echo built > ${ws}/b.txt` }));
  assert.equal(b.rc, 0);
  assert.deepEqual(b.phases, {});
  assert.equal(fs.readFileSync(path.join(cfg.stateDir, "gpu-locks.log"), "utf-8"), before);
  const h = await getTransport("local").run(cfg, req({ tag: "t1-gate", stage: "gate", cmd: "exit 99" }));
  assert.equal(h.rc, 99);
  assert.equal(readEvents(cfg.stateDir).at(-1)!.type, "incident");
});

test("safeRun: a step goes through box-run's path (preflight, device lock, detached run) and comes back as a StepResult with its result files", async () => {
  await loadTransports();
  const ws = tmp("tr-sr-");
  const remote = tmp("tr-srbox-");
  const bin = path.join(remote, "bin");
  const locks = path.join(remote, "locks");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(locks, "jobs"), { recursive: true });
  fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/bash\nfor last; do :; done\nexec bash -c "$last"\n`);
  fs.writeFileSync(path.join(bin, "bg"), `#!/bin/bash\ntag=$1; shift; while [ "$1" != "--" ]; do shift; done; shift\nJ=${locks}/jobs; ( "$@" > $J/$tag.out 2>&1; rc=$?; cat $J/$tag.out > $J/$tag.log; echo $rc > $J/$tag.rc ) &\necho "$! $J/$tag.log"\n`);
  // The first wait of a run says "still running" (124): the transport waits again, it is not a lost connection.
  fs.writeFileSync(path.join(bin, "wait"), `#!/bin/bash\nJ=${locks}/jobs; [ -e $J/$1.waited ] || { touch $J/$1.waited; exit 124; }; for i in $(seq 1 20); do [ -e $J/$1.rc ] && { cat $J/$1.log; exit $(cat $J/$1.rc); }; sleep 0.1; done; exit 124\n`);
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", boxes: [{ name: "box1", host: "u@box", sshBin: "bash", sshArgs: [path.join(bin, "ssh")], devices: ["d0", "d1"], safeRun: { bg: `bash ${path.join(bin, "bg")}`, wait: `bash ${path.join(bin, "wait")}`, locks } }] }));
  const cfg = loadConfig(ws);
  fs.writeFileSync(path.join(remote, "bench.sh"), `echo 'LOOM_PAIR {"order":"AB","champion":{"m_tps":1},"candidate":{"m_tps":2}}'\necho '{"x": 1}' > ${remote}/res.json\n`);
  const r = await getTransport("safeRun").run(cfg, { box: "box1", device: "d1", tag: "t2-bench", stage: "bench", who: "lane", cmd: `bash ${remote}/bench.sh`, results: [`${remote}/res.json`] });
  assert.equal(r.rc, 0, r.tail);
  assert.match(r.tail, /preflight: ok[\s\S]*LOOM_PAIR[\s\S]*t2-bench: done/);
  assert.doesNotMatch(r.tail, /ssh to box1 failed/, "still running is not a dropped connection");
  assert.equal(JSON.parse(fs.readFileSync(r.files[`${remote}/res.json`], "utf-8")).x, 1);
  const row = readBoxRuns(cfg.stateDir).at(-1)!;
  assert.deepEqual([row.box, row.devices, row.stage], ["box1", ["d1"], "bench"]);
  assert.ok(r.phases.acquired && r.phases.released);
  // A missing script is refused by the preflight (exit 3) before any lock.
  const m = await getTransport("safeRun").run(cfg, { box: "box1", tag: "t2-x", stage: "bench", who: "lane", cmd: `bash ${remote}/nope.sh` });
  assert.equal(m.rc, 3);
});

test("boxjob: scripts checked on the box first, then the box held (its device's GPU lock), run through box-exec, released and recorded", async () => {
  await loadTransports();
  const ws = tmp("tr-bj-");
  const remote = tmp("tr-bjbox-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ws, gpuLocks: { enabled: true }, boxes: [{ name: "box2", host: "u@box", sshBin: SSH, pathMap: { [ws]: remote }, devices: ["g0", "g1"] }] }));
  const cfg = loadConfig(ws);
  const missing = await getTransport("boxjob").run(cfg, { box: "box2", tag: "t3-b", stage: "build", who: "lane", cmd: `bash ${ws}/build.sh` });
  assert.equal(missing.rc, 3);
  assert.match(missing.tail, /preflight: missing .*build\.sh/);
  assert.equal(fs.existsSync(path.join(cfg.stateDir, "gpu-locks.log")), false, "nothing held");
  fs.writeFileSync(path.join(remote, "build.sh"), `echo "LOOM_PHASE built 1765400000"; pwd > where\n`);
  const r = await getTransport("boxjob").run(cfg, { box: "box2", device: "g1", tag: "t3-b2", stage: "build", who: "lane", cmd: `bash ${ws}/build.sh` });
  assert.equal(r.rc, 0, r.tail);
  assert.equal(fs.readFileSync(path.join(remote, "where"), "utf-8").trim(), remote, "it ran there, with the box's paths");
  assert.ok(r.phases.built && r.phases.acquired && r.phases.released);
  const acq = fs.readFileSync(path.join(cfg.stateDir, "gpu-locks.log"), "utf-8").trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.event === "acquire");
  assert.deepEqual(acq.map((l) => [l.gpu, l.devices?.join("+")]), [["box2", "g1"]]);
  const row = readBoxRuns(cfg.stateDir).at(-1)!;
  assert.deepEqual([row.box, row.devices, row.stage, row.exit], ["box2", ["g1"], "build", 0]);
  fs.writeFileSync(path.join(remote, "halt.sh"), "exit 99\n");
  const h = await getTransport("boxjob").run(cfg, { box: "box2", tag: "t3-h", stage: "bench", who: "lane", cmd: `bash ${ws}/halt.sh` });
  assert.equal(h.rc, 99);
  assert.match(readEvents(cfg.stateDir).at(-1)!.text, /t3-h halted box2/);
});

test("a long log's tail keeps the contract lines of its dropped head", async () => {
  const { tailOf } = await import("../lib/transport.ts");
  const log = ["LOOM_PHASE a 1", 'LOOM_PAIR {"champion":{"x":1},"candidate":{"x":2}}', "noise ".repeat(5000), "LOOM_GATE {}", "end"].join("\n");
  const t = tailOf(log, 100);
  assert.ok(t.startsWith('LOOM_PHASE a 1\nLOOM_PAIR {"champion"'));
  assert.ok(t.endsWith("LOOM_GATE {}\nend"));
  assert.ok(t.length < 300);
});
