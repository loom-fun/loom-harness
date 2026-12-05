// Second measurement boxes (lib/box.ts): path mapping, packages staged for the box, wrapped commands, the CPU lock.
// No network: the end-to-end box trial is in trial.test.ts, with a local stand-in for ssh.
//
//   node --test test/box.test.ts

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { boxConfig, cpuLock, cpuLockHolder, mapPaths, pkgsIn, stagePkg, treesIn, unmappedLocalPaths, workspaceInputs } from "../lib/box.ts";
import { resolveConfig } from "../lib/config.ts";
import { enqueue, recoverStale, running, takeNext } from "../lib/queue.ts";
import { tmp } from "./helpers.ts";

test("paths are mapped longest prefix first, in one pass", () => {
  const map = { "/home/me/loom": "/srv/loom", "/home/me/loom/models": "/data/models", "/srv": "/never" };
  assert.equal(mapPaths("a /home/me/loom/models/x.gguf b /home/me/loom/work c", map), "a /data/models/x.gguf b /srv/loom/work c");
});

test("a staged package points its symlinks and JSON at the box's paths and copies the rest", () => {
  const src = tmp("pkg-");
  fs.mkdirSync(path.join(src, "parameter"));
  fs.symlinkSync("/home/me/models/w.gguf", path.join(src, "parameter", "w.gguf"));
  fs.writeFileSync(path.join(src, "llm_config.json"), JSON.stringify({ gguf: "/home/me/models/w.gguf" }));
  fs.writeFileSync(path.join(src, "weights.loom"), Buffer.from([0, 1, 2]));
  const dest = path.join(tmp("stage-"), "p");
  stagePkg(src, dest, { "/home/me/models": "/box/models" });
  assert.equal(fs.readlinkSync(path.join(dest, "parameter", "w.gguf")), "/box/models/w.gguf");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dest, "llm_config.json"), "utf-8")).gguf, "/box/models/w.gguf");
  assert.deepEqual([...fs.readFileSync(path.join(dest, "weights.loom"))], [0, 1, 2]);
});

test("a box configuration runs the GPU commands through box-exec, with the box's variables, and leaves the build here", () => {
  const ws = tmp("ws-");
  const cfg = resolveConfig(
    {
      workspace: ws,
      commands: { build: "make {pkg}", perf: "{python} perf.py {pkg} --note 'it''s'", perfFocus: { decode: "{python} perf.py {pkg} --part decode" } },
      measure: { guards: [{ name: "long", command: "{python} perf.py {pkg} --context 32000" }] },
      boxes: [{ name: "b1", host: "u@h", vars: { python: "/box/venv/bin/python" } }],
    },
    { cwd: ws },
  );
  const b = boxConfig(cfg, cfg.boxes[0]);
  assert.equal(b.commands.build, "make {pkg}");
  assert.match(b.commands.perf!, /box-exec\.mjs' '.*' 'b1' '\/box\/venv\/bin\/python perf\.py \{pkg\} --note '\\''it'\\'''\\''s'\\'''$/);
  assert.match(b.commands.perfFocus!.decode, /box-exec\.mjs.*--part decode'$/);
  assert.match(b.measure.guards[0].command, /box-exec\.mjs.*--context 32000'$/);
  assert.deepEqual(cfg.boxes[0].remote, ["perf", "perfFocus", "gate", "profile", "scenarios", "guards"]);
});

test("the packages a command names (or names a file in), from the harness's package store only", () => {
  const sd = tmp("state-");
  fs.mkdirSync(path.join(sd, "pkgs", "0123456789"), { recursive: true });
  fs.mkdirSync(path.join(sd, "pkgs", "abcdefabcd"), { recursive: true });
  const cmd = `x ${sd}/pkgs/0123456789 --log ${sd}/pkgs/0123456789.perf.log y ${sd}/pkgs/abcdefabcd/model.json /other/pkgs/1111111111`;
  assert.deepEqual(pkgsIn(cmd, sd).map((p) => path.basename(p)), ["0123456789", "abcdefabcd"]);
});

test("the CPU lock waits for the local runner to stop measuring, and a dead holder's lock is taken over", async () => {
  const sd = tmp("state-");
  let measuring = true;
  let polls = 0;
  const release = await cpuLock(sd, "b1 t2 build", () => !measuring, async () => {
    if (++polls === 3) measuring = false;
  }, 60_000, 1);
  assert.equal(polls, 3);
  assert.equal(cpuLockHolder(sd)?.who, "b1 t2 build");
  release();
  assert.equal(cpuLockHolder(sd), undefined);
  fs.writeFileSync(path.join(sd, "cpu.lock"), JSON.stringify({ pid: 2 ** 22 + 12345, who: "dead", since: "x" }));
  const r2 = await cpuLock(sd, "b1 t3 build", () => true, async () => {}, 1000, 1);
  assert.equal(cpuLockHolder(sd)?.who, "b1 t3 build");
  r2();
});

test("stopping box-exec stops the command on the box (its connection closes)", async () => {
  const ws = tmp("ws-");
  const remote = tmp("box-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ boxes: [{ name: "b1", host: "u@box", sshBin: new URL("./fixtures/fake-ssh.sh", import.meta.url).pathname, pathMap: { [ws]: remote } }] }));
  const pidFile = path.join(remote, "pid");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("../scripts/box-exec.mjs", import.meta.url).pathname, ws, "b1", `echo $$ > ${pidFile}; exec sleep 300`], { stdio: "ignore" });
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 600 && !ok(); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(ok());
  };
  await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf-8").trim() !== "");
  const pid = Number(fs.readFileSync(pidFile, "utf-8"));
  const exited = new Promise((r) => child.on("exit", r));
  child.kill("SIGTERM");
  await exited;
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  await until(() => !alive());
});

test("crash recovery fails a dead runner's trial and leaves a live runner's alone", () => {
  const sd = tmp("state-");
  const item = (t: string) => ({ frozen: { trial: t, hash: t, commit: "c", env: {}, submittedAt: "x" }, input: { lever: "l" } }) as any;
  enqueue(sd, item("t1"));
  enqueue(sd, item("t2"));
  takeNext(sd, process.ppid); // the other runner: alive
  takeNext(sd, 2 ** 22 + 4321); // a runner that died
  assert.deepEqual(recoverStale(sd), ["t2"]);
  assert.deepEqual(running(sd).map((i) => i.frozen.trial), ["t1"]);
});

test("the trial trees a command names ({src}, the champion's tree), existing ones only", () => {
  const st = tmp("st-");
  fs.mkdirSync(path.join(st, "trees", "t64", "kit"), { recursive: true });
  fs.mkdirSync(path.join(st, "trees", "t64-champion"), { recursive: true });
  const cmd = `python gate.py pkg --kit ${st}/trees/t64/kit && python gate2.py --kit ${st}/trees/t64-champion/kit ${st}/trees/t65/kit`;
  assert.deepEqual(treesIn(cmd, st), [path.join(st, "trees", "t64"), path.join(st, "trees", "t64-champion")]);
  assert.deepEqual(treesIn("python perf.py pkg", st), []);
});

test("box-exec ships the trial's source tree before a gate that reads {src}/kit, and removes ended trials' trees there", () => {
  const ws = tmp("ws-");
  const remote = tmp("box-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ boxes: [{ name: "b1", host: "u@box", sshBin: new URL("./fixtures/fake-ssh.sh", import.meta.url).pathname, pathMap: { [ws]: remote } }] }));
  const tree = path.join(ws, ".loom-distro", "trees", "t64");
  fs.mkdirSync(path.join(tree, "kit", "draft"), { recursive: true });
  fs.writeFileSync(path.join(tree, "kit", "draft", "gen_p01_readback_ir.py"), "print('ir')\n");
  fs.mkdirSync(path.join(remote, ".loom-distro", "trees", "t1"), { recursive: true }); // a tree left from an ended trial
  const exec = (cmd: string) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("../scripts/box-exec.mjs", import.meta.url).pathname, ws, "b1", cmd], { encoding: "utf-8" });
  const gate = exec(`test -f ${tree}/kit/draft/gen_p01_readback_ir.py && echo kit-there`);
  assert.equal(gate.status, 0, gate.stderr);
  assert.match(gate.stdout, /kit-there/);
  assert.ok(fs.existsSync(path.join(remote, ".loom-distro", "trees", "t64", "kit", "draft", "gen_p01_readback_ir.py")));
  assert.ok(!fs.existsSync(path.join(remote, ".loom-distro", "trees", "t1")), "the ended trial's tree is removed there");
  // The trial ends here (its tree is removed): the runner's --prune-trees removes it there too.
  fs.rmSync(tree, { recursive: true });
  const prune = exec("--prune-trees");
  assert.equal(prune.status, 0, prune.stderr);
  assert.ok(!fs.existsSync(path.join(remote, ".loom-distro", "trees", "t64")));
});

test("box preflight: runs on the box on the champion ({src}, {pkg}, {out} there); a failure raises infra and is not ok", async () => {
  const { runBoxPreflight } = await import("../lib/boxpreflight.ts");
  const { defaultRunner } = await import("../lib/exec.ts");
  const { Git } = await import("../lib/git.ts");
  const { updateState } = await import("../lib/state.ts");
  const ws = tmp("ws-");
  const remote = tmp("box-");
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  fs.mkdirSync(path.join(ws, "kit", "draft"), { recursive: true });
  fs.writeFileSync(path.join(ws, "kit", "draft", "gen_p01_readback_ir.py"), "x = 1\n");
  const git = new Git(defaultRunner, ws);
  await git.excludeLocally(".loom-distro");
  await defaultRunner("git", ["add", "-A"], { cwd: ws });
  await defaultRunner("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "champion"], { cwd: ws });
  const commit = (await defaultRunner("git", ["rev-parse", "HEAD"], { cwd: ws })).stdout.trim();
  const box = (preflight: string) => {
    fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ trial: { foreignServers: "" }, commands: { boxPreflight: preflight }, boxes: [{ name: "b1", host: "u@box", sshBin: new URL("./fixtures/fake-ssh.sh", import.meta.url).pathname, pathMap: { [ws]: remote } }] }));
    const local = resolveConfig(JSON.parse(fs.readFileSync(path.join(ws, "loom-distro.json"), "utf-8")), { cwd: ws });
    return boxConfig({ ...local, workspace: ws }, local.boxes[0]);
  };
  // No champion yet: nothing to check against.
  assert.deepEqual(await runBoxPreflight(box("true"), "b1", git, defaultRunner), { ok: true, skipped: "no champion yet" });
  const pkg = path.join(ws, ".loom-distro", "pkgs", "0123456789");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "model.json"), "{}");
  updateState(path.join(ws, ".loom-distro"), (s) => {
    s.champion = { label: "t58", hash: "h", commit, pkg, metrics: {} } as any;
  });
  // A P01-style build there: needs the champion's kit file and its package, writes into the scratch directory.
  const ok = await runBoxPreflight(box("test -f {src}/kit/draft/gen_p01_readback_ir.py && test -f {pkg}/model.json && touch {out}/built"), "b1", git, defaultRunner);
  assert.equal(ok.ok, true, ok.detail);
  assert.ok(fs.existsSync(path.join(remote, ".loom-distro", "box", "b1", "preflight", "built")), "ran on the box, in its scratch directory");
  assert.ok(!fs.existsSync(path.join(ws, ".loom-distro", "trees", "b1-preflight")), "the exported tree is removed here");
  // Like t65: the build's tool is missing on the box.
  const bad = await runBoxPreflight(box("echo 'loom-kb not found: set LOOM_KB_ROOT' >&2; exit 1"), "b1", git, defaultRunner);
  assert.equal(bad.ok, false);
  assert.match(bad.detail!, /loom-kb not found/);
  assert.match(fs.readFileSync(path.join(ws, ".loom-distro", "events.jsonl"), "utf-8"), /"type":"infra","text":"box b1 preflight failed on the champion t58 .*loom-kb not found/);
});

test("a box command that would still name a path of this machine is found (t93: box vars lacked venv)", () => {
  const home = "/home/me";
  const raw = (vars: Record<string, string>) => ({
    venv: "/home/me/loom/.venv03",
    python: "/home/me/loom/.tools/bin/python",
    commands: { build: "b", perf: "{python} {harness}/perf.py {pkg}", scenarios: "LOOM_VENV={venv} {python} s.py {pkg}" },
    boxes: [{ name: "rig2", host: "u@h", pathMap: { "/home/me/Projects": "/r/Projects" }, vars }],
  });
  const c1 = resolveConfig(raw({ python: "/r/venv03/bin/python3" }), { cwd: "/home/me/Projects/ws" });
  assert.deepEqual(unmappedLocalPaths(c1, c1.boxes[0], home), [{ command: "scenarios", path: "/home/me/loom/.venv03" }]);
  const c2 = resolveConfig(raw({ python: "/r/venv03/bin/python3", venv: "/r/venv03" }), { cwd: "/home/me/Projects/ws" });
  assert.deepEqual(unmappedLocalPaths(c2, c2.boxes[0], home), []);
});

test("box-exec ships the workspace files a command reads (t95: bench/golden_dev.json is gitignored), again when they change", () => {
  const ws = tmp("ws-");
  const remote = tmp("box-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ boxes: [{ name: "b1", host: "u@box", sshBin: new URL("./fixtures/fake-ssh.sh", import.meta.url).pathname, pathMap: { [ws]: remote } }] }));
  fs.mkdirSync(path.join(ws, "bench"), { recursive: true });
  fs.writeFileSync(path.join(ws, "bench", "golden_dev.json"), '{"v": 1}');
  const golden = path.join(ws, "bench", "golden_dev.json");
  const sd = path.join(ws, ".loom-distro");
  assert.deepEqual(workspaceInputs(`python gate.py pkg ${golden} --out ${ws}/bench/out.json ${sd}/pkgs/x`, ws, sd), [golden], "existing inputs only; not outputs, not harness state");
  const exec = (cmd: string) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("../scripts/box-exec.mjs", import.meta.url).pathname, ws, "b1", cmd], { encoding: "utf-8" });
  const r = exec(`cat ${golden}`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), '{"v": 1}');
  assert.equal(fs.readFileSync(path.join(remote, "bench", "golden_dev.json"), "utf-8"), '{"v": 1}');
  fs.writeFileSync(golden, '{"v": 2}');
  assert.equal(exec(`cat ${golden}`).stdout.trim(), '{"v": 2}', "a changed input is shipped again");
});

test("box preflight verifies the workspace inputs the box's commands read, and repairs one that differs there", async () => {
  const { runBoxPreflight } = await import("../lib/boxpreflight.ts");
  const { defaultRunner } = await import("../lib/exec.ts");
  const { Git } = await import("../lib/git.ts");
  const { updateState } = await import("../lib/state.ts");
  const ws = tmp("ws-");
  const remote = tmp("box-");
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  fs.writeFileSync(path.join(ws, "README"), "x\n");
  const git = new Git(defaultRunner, ws);
  await git.excludeLocally(".loom-distro");
  await defaultRunner("git", ["add", "-A"], { cwd: ws });
  await defaultRunner("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "c"], { cwd: ws });
  const commit = (await defaultRunner("git", ["rev-parse", "HEAD"], { cwd: ws })).stdout.trim();
  fs.mkdirSync(path.join(ws, "bench"), { recursive: true });
  fs.writeFileSync(path.join(ws, "bench", "golden_dev.json"), '{"golden": 1}');
  const raw = { trial: { foreignServers: "" }, commands: { boxPreflight: "true", gate: "python3 gate.py {pkg} {workspace}/bench/golden_dev.json" }, boxes: [{ name: "b1", host: "u@box", sshBin: new URL("./fixtures/fake-ssh.sh", import.meta.url).pathname, pathMap: { [ws]: remote } }] };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
  const local = resolveConfig(raw, { cwd: ws });
  const cfg = boxConfig({ ...local, workspace: ws }, local.boxes[0]);
  const pkg = path.join(ws, ".loom-distro", "pkgs", "0123456789");
  fs.mkdirSync(pkg, { recursive: true });
  updateState(path.join(ws, ".loom-distro"), (s) => {
    s.champion = { label: "t68", hash: "h", commit, pkg, metrics: {} } as any;
  });
  const first = await runBoxPreflight(cfg, "b1", git, defaultRunner);
  assert.equal(first.ok, true, first.detail);
  assert.match(first.detail!, /inputs verified on b1: 1 file\(s\) \(bench\/golden_dev\.json\)/);
  assert.equal(fs.readFileSync(path.join(remote, "bench", "golden_dev.json"), "utf-8"), '{"golden": 1}');
  // Changed on the box behind the marker's back: found and shipped again.
  fs.writeFileSync(path.join(remote, "bench", "golden_dev.json"), "stale");
  const again = await runBoxPreflight(cfg, "b1", git, defaultRunner);
  assert.equal(again.ok, true, again.detail);
  assert.equal(fs.readFileSync(path.join(remote, "bench", "golden_dev.json"), "utf-8"), '{"golden": 1}');
});

test("a shipped .json input gets the box's paths (cfg.json names the GGUF by absolute path; rig2's preflight broke unmapped)", () => {
  const ws = tmp("ws-");
  const remote = tmp("box-");
  const models = tmp("models-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ boxes: [{ name: "b1", host: "u@box", sshBin: new URL("./fixtures/fake-ssh.sh", import.meta.url).pathname, pathMap: { [ws]: remote, [models]: "/box/models" } }] }));
  fs.writeFileSync(path.join(ws, "cfg.json"), JSON.stringify({ gguf: `${models}/m.gguf` }));
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("../scripts/box-exec.mjs", import.meta.url).pathname, ws, "b1", `cat ${ws}/cfg.json`], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(remote, "cfg.json"), "utf-8")).gguf, "/box/models/m.gguf");
  assert.equal(JSON.parse(fs.readFileSync(path.join(ws, "cfg.json"), "utf-8")).gguf, `${models}/m.gguf`, "the local file is untouched");
});

test("box-setup: creates the workspace subtree on the box and names model files missing there, with the copy to run", async () => {
  const { boxSetup, modelFiles } = await import("../lib/boxsetup.ts");
  const { defaultRunner } = await import("../lib/exec.ts");
  const ws = tmp("ws-");
  const remote = tmp("box-");
  const models = tmp("models-");
  fs.writeFileSync(path.join(models, "q.gguf"), "w");
  fs.writeFileSync(path.join(ws, "cfg.json"), JSON.stringify({ gguf: `${models}/q.gguf`, drafter: { path: `${models}/q.gguf` } }));
  assert.deepEqual(modelFiles(JSON.parse(fs.readFileSync(path.join(ws, "cfg.json"), "utf-8"))), [`${models}/q.gguf`]);
  const raw = { boxes: [{ name: "b1", host: "u@box", sshBin: new URL("./fixtures/fake-ssh.sh", import.meta.url).pathname, pathMap: { [ws]: path.join(remote, "work", "qwen35"), [models]: path.join(remote, "models") } }] };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
  const cfg = resolveConfig(raw, { cwd: ws });
  const a = await boxSetup(cfg, "b1", defaultRunner);
  assert.equal(a.ok, false);
  assert.ok(fs.existsSync(path.join(remote, "work", "qwen35")), "the subtree exists there");
  assert.match(a.lines.join("\n"), /model MISSING on b1: .*models\/q\.gguf\n    download it on b1 itself \(it reaches huggingface\.co; never through this machine: data cap\): ssh u@box 'mkdir -p .*hf download REPO q\.gguf --local-dir \.'/);
  assert.doesNotMatch(a.lines.join("\n"), new RegExp(`rsync -aP '${models}`), "never from this machine");
  // A second box that has it: copied box to box.
  const remote2 = tmp("box2-");
  fs.mkdirSync(path.join(remote2, "models"), { recursive: true });
  fs.copyFileSync(path.join(models, "q.gguf"), path.join(remote2, "models", "q.gguf"));
  const two = resolveConfig({ boxes: [...raw.boxes, { name: "b2", host: "u@box2", sshBin: raw.boxes[0].sshBin, pathMap: { [ws]: path.join(remote2, "work", "qwen35"), [models]: path.join(remote2, "models") } }] }, { cwd: ws });
  const c = await boxSetup(two, "b1", defaultRunner);
  assert.match(c.lines.join("\n"), /model MISSING on b1: .*\n    copy it from b2 \(box to box, on the lab LAN\): ssh u@box mkdir -p .* && ssh u@box2 rsync -aP .*box2-.*\/models\/q\.gguf' u@box:'/);
  fs.mkdirSync(path.join(remote, "models"), { recursive: true });
  fs.copyFileSync(path.join(models, "q.gguf"), path.join(remote, "models", "q.gguf"));
  const b = await boxSetup(cfg, "b1", defaultRunner);
  assert.equal(b.ok, true, b.lines.join("\n"));
  assert.match(b.lines.join("\n"), /model present on b1/);
});

test("transfer.delta: a new package goes as a delta against the packages on the box, a new tree against the last tree shipped; transfer.log records the bytes", async () => {
  const { randomBytes } = await import("node:crypto");
  const ws = tmp("ws-");
  const remote = tmp("box-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ transfer: { delta: true, log: true }, boxes: [{ name: "b1", host: "u@box", sshBin: new URL("./fixtures/fake-ssh.sh", import.meta.url).pathname, pathMap: { [ws]: remote } }] }));
  const sd = path.join(ws, ".loom-distro");
  const tok = randomBytes(1_000_000).toString("hex"); // the tokenizer: 2 MB, the same in every package
  const progA = randomBytes(1_000_000);
  const progB = Buffer.from(progA).fill(7, 500_000, 510_000); // one kernel changed
  for (const [h, prog] of [["aaaaaaaaaa", progA], ["bbbbbbbbbb", progB]] as const) {
    fs.mkdirSync(path.join(sd, "pkgs", h, "program"), { recursive: true });
    fs.writeFileSync(path.join(sd, "pkgs", h, "tokenizer.json"), JSON.stringify({ tok }));
    fs.writeFileSync(path.join(sd, "pkgs", h, "program", "llm.loom"), prog);
  }
  const exec = (cmd: string) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("../scripts/box-exec.mjs", import.meta.url).pathname, ws, "b1", cmd], { encoding: "utf-8" });
  for (const h of ["aaaaaaaaaa", "bbbbbbbbbb"]) {
    const r = exec(`cmp ${sd}/pkgs/${h}/program/llm.loom ${sd}/pkgs/${h}/program/llm.loom && echo ok`);
    assert.equal(r.status, 0, r.stderr);
    for (const f of ["tokenizer.json", "program/llm.loom"]) assert.ok(fs.readFileSync(path.join(remote, ".loom-distro", "pkgs", h, f)).equals(fs.readFileSync(path.join(sd, "pkgs", h, f))), `${h}/${f} arrives whole`);
  }
  // Trees: t1, then (t1 ended, so removed there) t2 with one file changed: sent against trees/.basis.
  const big = randomBytes(500_000).toString("hex");
  for (const [t, extra] of [["t1", ""], ["t2", "# changed\n"]]) {
    fs.mkdirSync(path.join(sd, "trees", t, "kit"), { recursive: true });
    fs.writeFileSync(path.join(sd, "trees", t, "kit", "big.py"), `X = "${big}"\n${extra}`);
  }
  assert.equal(exec(`test -f ${sd}/trees/t1/kit/big.py`).status, 0);
  fs.rmSync(path.join(sd, "trees", "t1"), { recursive: true });
  const r2 = exec(`test -f ${sd}/trees/t2/kit/big.py && echo ok`);
  assert.equal(r2.status, 0, r2.stderr);
  assert.ok(!fs.existsSync(path.join(remote, ".loom-distro", "trees", "t1")), "the ended trial's tree is removed there");
  assert.ok(fs.readFileSync(path.join(remote, ".loom-distro", "trees", "t2", "kit", "big.py")).equals(fs.readFileSync(path.join(sd, "trees", "t2", "kit", "big.py"))));
  assert.ok(fs.existsSync(path.join(remote, ".loom-distro", "trees", ".basis", "kit", "big.py")), "the basis is kept there");
  const rows = fs.readFileSync(path.join(sd, "box", "b1", "traffic.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  const sent = (what: string) => rows.find((r) => r.what === what)?.sent;
  assert.ok(sent("pkg aaaaaaaaaa") > 2_900_000, `the first package goes whole: ${sent("pkg aaaaaaaaaa")}`);
  assert.ok(sent("pkg bbbbbbbbbb") < 150_000, `the second as a delta: ${sent("pkg bbbbbbbbbb")}`);
  assert.ok(sent("tree t1") > 900_000, `the first tree whole: ${sent("tree t1")}`);
  assert.ok(sent("tree t2") < 50_000, `the next as a delta: ${sent("tree t2")}`);
});
