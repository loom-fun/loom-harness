// Status text, revert, budget reminders and finish, with real git and bash.
//
//   node --test test/status.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { Ledger } from "../lib/ledger.ts";
import { type HarnessState, writeState } from "../lib/state.ts";
import { budgetReminder, formatStatus, loomFinish, revert } from "../lib/status.ts";
import { tmp } from "./helpers.ts";

const ledger = () => new Ledger(path.join(tmp(), "l.jsonl"));

test("status shows champion, target progress, budget and levers in under 1.5 KB", () => {
  const l = ledger();
  l.append({ kind: "lever", lever: "slc", outcome: "rejected", reason: "page-table controlled" });
  l.append({ kind: "lever", lever: "tile", outcome: "open" });
  for (let i = 0; i < 6; i++) l.append({ kind: "variant", label: `t${i}`, metrics: { dec_tps: 48 + i }, verdict: "noise" });
  const state: HarnessState = {
    champion: { label: "t9", hash: "h", metrics: { dec_tps: 48.6, pf8k_tps: 1642 }, ts: "x" },
    targets: { dec_tps: 56, pf8k_tps: 2000 },
    budget: { startedAt: new Date(Date.now() - 60 * 60000).toISOString(), totalMin: 180 },
    busy: "t10 far-merge",
  };
  const s = formatStatus({ state, ledger: l, dirtyFiles: ["kit/a.py"] });
  assert.match(s, /champion t9: dec_tps=48\.60/);
  assert.match(s, /dec_tps 87% of 56/);
  assert.match(s, /budget: 1\d\d min left of 180/);
  assert.match(s, /running: t10 far-merge/);
  assert.match(s, /slc: rejected - page-table controlled/);
  assert.match(s, /1 open \(tile\)/);
  assert.ok(s.length < 1500, `length ${s.length}`);
});

test("status with nothing yet says the next try is the baseline", () => {
  assert.match(formatStatus({ state: {}, ledger: ledger() }), /champion: none/);
});

test("an exhausted budget says to revert and finish", () => {
  const state: HarnessState = { budget: { startedAt: new Date(Date.now() - 200 * 60000).toISOString(), totalMin: 180 } };
  assert.match(formatStatus({ state, ledger: ledger() }), /EXHAUSTED/);
});

test("budget reminders fire once each at 50%, 80% and 100%", () => {
  const start = new Date("2026-11-22T00:00:00Z").getTime();
  const state: HarnessState = { budget: { startedAt: new Date(start).toISOString(), totalMin: 100 } };
  const sent = new Set<number>();
  assert.equal(budgetReminder(state, sent, start + 30 * 60000), undefined);
  assert.match(budgetReminder(state, sent, start + 55 * 60000)!, /50% used/);
  assert.equal(budgetReminder(state, sent, start + 56 * 60000), undefined);
  assert.match(budgetReminder(state, sent, start + 85 * 60000)!, /80% used/);
  assert.match(budgetReminder(state, sent, start + 101 * 60000)!, /Budget exhausted/);
  assert.equal(budgetReminder(state, sent, start + 120 * 60000), undefined);
});

test("a late first look at an exhausted budget gives the exhausted message, not the 50% one", () => {
  const start = Date.now() - 500 * 60000;
  const state: HarnessState = { budget: { startedAt: new Date(start).toISOString(), totalMin: 100 } };
  assert.match(budgetReminder(state, new Set())!, /exhausted/);
});

async function repo() {
  const dir = tmp("git-");
  await defaultRunner("git", ["init", "-q"], { cwd: dir });
  await defaultRunner("git", ["config", "user.email", "t@t"], { cwd: dir });
  await defaultRunner("git", ["config", "user.name", "t"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "k.py"), "a = 1\n");
  const git = new Git(defaultRunner, dir);
  const commit = await git.commitAll("champion");
  return { dir, git, commit };
}

test("revert restores the champion and saves what was there first", async () => {
  const { dir, git, commit } = await repo();
  fs.writeFileSync(path.join(dir, "k.py"), "a = 999\n");
  const msg = await revert(git, { champion: { label: "t1", hash: "h", commit, metrics: {}, ts: "" } }, undefined, () => 1);
  assert.equal(fs.readFileSync(path.join(dir, "k.py"), "utf-8"), "a = 1\n");
  const ref = msg.match(/refs\/loom-distro\/trials\/[\w-]+/)![0];
  const saved = await defaultRunner("git", ["show", `${ref}:k.py`], { cwd: dir });
  assert.equal(saved.stdout, "a = 999\n");
});

test("revert refuses without a champion and rejects nonsense targets", async () => {
  const { git } = await repo();
  await assert.rejects(revert(git, {}, undefined), /no champion/);
  await assert.rejects(revert(git, {}, "main; rm -rf /"), /champion' or a trial id/);
});

test("revert can restore a rejected trial's snapshot", async () => {
  const { dir, git, commit } = await repo();
  fs.writeFileSync(path.join(dir, "k.py"), "a = 7\n");
  await git.snapshot("refs/loom-distro/trials/t4", "t4");
  fs.writeFileSync(path.join(dir, "k.py"), "a = 8\n");
  await revert(git, { champion: { label: "t1", hash: "h", commit, metrics: {}, ts: "" } }, "t4");
  assert.equal(fs.readFileSync(path.join(dir, "k.py"), "utf-8"), "a = 7\n");
});

test("finish runs the configured stages in order and stops at the first failure", async () => {
  const ws = tmp("ws-");
  const log = path.join(ws, "order.log");
  const cfg = resolveConfig({ workspace: ws, commands: { finish: { gates: `echo gates >> ${log}`, audit: `echo audit >> ${log}; echo 'AUDIT FAIL: 2 failing' >&2; exit 1`, report: `echo report >> ${log}` } } }, { cwd: ws });
  writeState(cfg.stateDir, { champion: { label: "t5", hash: "h", pkg: "/p", metrics: {}, ts: "" } });
  const l = new Ledger(cfg.ledgerPath);
  const r = await loomFinish(cfg, defaultRunner, l);
  assert.equal(r.ok, false);
  assert.match(r.summary, /stopped at audit: .*AUDIT FAIL/);
  assert.deepEqual(fs.readFileSync(log, "utf-8").trim().split("\n"), ["gates", "audit"]);
  assert.equal(l.query({ kind: "task" })[0].verdict, "FAIL at audit");
});

test("finish passes when every stage passes, and with no champion it says to try first", async () => {
  const ws = tmp("ws-");
  const cfg = resolveConfig({ workspace: ws, commands: { finish: { gates: "true", verify: "true" } } }, { cwd: ws });
  const l = new Ledger(cfg.ledgerPath);
  assert.match((await loomFinish(cfg, defaultRunner, l)).summary, /No champion/);
  writeState(cfg.stateDir, { champion: { label: "t1", hash: "h", pkg: "/p", metrics: {}, ts: "" } });
  const r = await loomFinish(cfg, defaultRunner, l);
  assert.equal(r.ok, true);
  assert.match(r.summary, /Finish PASS on champion t1/);
});

test("async finish: finish-run.mjs finishes the frozen champion, holds its package meanwhile, and exits with the verdict", async () => {
  const { spawnSync } = await import("node:child_process");
  const ws = tmp("ws-");
  const seen = path.join(ws, "seen.json");
  const pkg = path.join(ws, ".loom-distro", "pkgs", "aaaaaaaaaa");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ commands: { finish: { gates: `echo gates {label} {pkg} > ${seen}.stage; cp ${path.join(ws, ".loom-distro", "state.json")} ${seen}`, audit: "true" } } }));
  // A newer champion was kept after loom_finish was called: the job still finishes the frozen one.
  writeState(path.join(ws, ".loom-distro"), { champion: { label: "t9", hash: "h", pkg: "/newer", metrics: {}, ts: "" } });
  const script = new URL("../scripts/finish-run.mjs", import.meta.url).pathname;
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", script, ws, "t5", pkg], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(fs.readFileSync(`${seen}.stage`, "utf-8"), /^gates t5 .*aaaaaaaaaa$/m, "the frozen champion, not the live one");
  assert.match(r.stdout, /Finish PASS on champion t5: gates \d+s, audit \d+s\s*$/);
  assert.deepEqual(JSON.parse(fs.readFileSync(seen, "utf-8")).pkgsInUse, { finish: ["aaaaaaaaaa"] }, "held while the stages run");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ws, ".loom-distro", "state.json"), "utf-8")).pkgsInUse ?? {}, {}, "released after");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ commands: { finish: { gates: "echo 'GATES FAIL: spec' >&2; exit 1" } } }));
  const bad = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", script, ws, "t5", pkg], { encoding: "utf-8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /Finish stopped at gates: .*GATES FAIL: spec/);
  // autoRelease's finish (--supersede) for a champion that changed: not run, no ledger row, exit 0.
  const rows = new Ledger(path.join(ws, ".loom-distro", "experiments.jsonl")).query({ kind: "task" }).length;
  const sup = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", script, ws, "t5", pkg, "--supersede"], { encoding: "utf-8" });
  assert.equal(sup.status, 0, sup.stdout + sup.stderr);
  assert.match(sup.stdout, /finish of t5 superseded while waiting: the champion is now t9; not run/);
  assert.equal(new Ledger(path.join(ws, ".loom-distro", "experiments.jsonl")).query({ kind: "task" }).length, rows);
});

test("async finish: loom_finish returns at once with the job started; a second call while it runs does not start another", async () => {
  const { JobStore } = await import("../lib/jobs.ts");
  const ws = tmp("ws-");
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  const pkg = path.join(ws, ".loom-distro", "pkgs", "bbbbbbbbbb");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ commands: { finish: { gates: "sleep 2; echo gated" } } }));
  writeState(path.join(ws, ".loom-distro"), { champion: { label: "t7", hash: "h", pkg, metrics: {}, ts: "" } });
  const tools: Record<string, any> = {};
  const handlers: Record<string, Function[]> = {};
  const pi: any = { on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool: (t: any) => (tools[t.name] = t), registerCommand() {}, registerShortcut() {}, sendMessage() {}, sendUserMessage() {}, appendEntry() {} };
  (await import("../extensions/loom-bench.ts")).default(pi);
  for (const f of handlers.session_start ?? []) await f({}, { cwd: ws, hasUI: false });
  try {
    const t0 = Date.now();
    const r = await tools.loom_finish.execute("id", {});
    assert.ok(Date.now() - t0 < 1500, "returns before the 2 s stage ends");
    assert.match(r.content[0].text, /^Finish started on champion t7 as background job loom-finish .*you are told the result when it ends/);
    const again = await tools.loom_finish.execute("id", {});
    assert.match(again.content[0].text, /^Finish is already running \(job loom-finish/);
    const store = new JobStore(path.join(ws, ".loom-distro", "jobs"));
    for (let i = 0; i < 100 && store.status("loom-finish")?.state === "running"; i++) await new Promise((res) => setTimeout(res, 100));
    assert.equal(store.status("loom-finish")?.state, "done");
    assert.match(store.tail("loom-finish", 3000), /Finish PASS on champion t7: gates/);
  } finally {
    for (const f of handlers.session_shutdown ?? []) await f({}, {});
  }
});

test("finish checks the protected files after every stage: an unblessed change fails the stage (never undone); an install that was blessed passes", async () => {
  const { bless, fingerprint } = await import("../lib/protect.ts");
  const ws = tmp("ws-");
  fs.mkdirSync(path.join(ws, "bench"));
  fs.writeFileSync(path.join(ws, "bench", "golden.json"), '{"blessed": true}\n');
  fs.writeFileSync(path.join(ws, "bench", "agent_golden.json"), '{"blessed": "agent"}\n');
  const protect = ["bench/golden*.json", "bench/agent_golden.json"];
  // Like t68's gates-full, which wrote its re-recorded references into the workspace's bench/.
  const cfg = resolveConfig({ workspace: ws, protect, commands: { finish: { "gates-full": `echo '{"rerecorded": 1}' > ${ws}/bench/golden.json; echo new > ${ws}/bench/golden_extra.json`, report: "true" } } }, { cwd: ws });
  writeState(cfg.stateDir, { champion: { label: "t68", hash: "h", pkg: "/p", metrics: {}, ts: "" } });
  bless(ws, cfg.stateDir, protect);
  const r = await loomFinish(cfg, defaultRunner, new Ledger(cfg.ledgerPath));
  assert.equal(r.ok, false);
  assert.match(r.summary, /stopped at gates-full: protected file\(s\) bench\/golden\.json, bench\/golden_extra\.json changed during this stage and do not match the blessed version \(left as they are/);
  assert.equal(fs.readFileSync(path.join(ws, "bench", "golden.json"), "utf-8"), '{"rerecorded": 1}\n', "never undone");
  // Someone installs new goldens and blesses them while a stage runs: that passes, and the install stays.
  fs.rmSync(path.join(ws, "bench", "golden_extra.json"));
  const install = resolveConfig({ workspace: ws, protect, commands: { finish: { "gates-full": `echo '{"new": 2}' > ${ws}/bench/golden.json && node --disable-warning=ExperimentalWarning --input-type=module -e 'const { bless } = await import(${JSON.stringify(new URL("../lib/protect.ts", import.meta.url).pathname)}); bless(${JSON.stringify(ws)}, ${JSON.stringify(cfg.stateDir)}, ${JSON.stringify(protect)});'` } } }, { cwd: ws });
  const ok = await loomFinish(install, defaultRunner, new Ledger(cfg.ledgerPath));
  assert.equal(ok.ok, true, ok.summary);
  assert.equal(fs.readFileSync(path.join(ws, "bench", "golden.json"), "utf-8"), '{"new": 2}\n');
  const before = fingerprint(ws, protect);
  // A stage that writes into a scratch directory passes and leaves the protected files as they were.
  const scratch = resolveConfig({ workspace: ws, protect, commands: { finish: { "gates-full": `mkdir -p ${ws}/bench/finish/t68 && echo '{"rerecorded": 1}' > ${ws}/bench/finish/t68/golden.json` } } }, { cwd: ws });
  assert.equal((await loomFinish(scratch, defaultRunner, new Ledger(cfg.ledgerPath))).ok, true);
  assert.deepEqual(fingerprint(ws, protect), before);
});

test("finish: {src} is the champion commit's source (its kit), exported for the stages and removed after", async () => {
  const ws = tmp("ws-");
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  fs.mkdirSync(path.join(ws, "kit"));
  fs.writeFileSync(path.join(ws, "kit", "chat_probe.py"), "# champion's renderer\n");
  const git = new Git(defaultRunner, ws);
  const commit = await git.commitAll("champion t68");
  fs.writeFileSync(path.join(ws, "kit", "chat_probe.py"), "# a later, uncommitted edit\n");
  const seen = path.join(ws, "..", `seen-${path.basename(ws)}`);
  const cfg = resolveConfig({ workspace: ws, commands: { finish: { "gates-full": `LOOM_KIT={src}/kit sh -c 'cat $LOOM_KIT/chat_probe.py > ${seen}; echo $LOOM_KIT >> ${seen}'` } } }, { cwd: ws });
  writeState(cfg.stateDir, { champion: { label: "t68", hash: "h", commit, pkg: "/p", metrics: {}, ts: "" } });
  const r = await loomFinish(cfg, defaultRunner, new Ledger(cfg.ledgerPath));
  assert.equal(r.ok, true, r.summary);
  const [content, dir] = fs.readFileSync(seen, "utf-8").split("\n");
  assert.equal(content, "# champion's renderer", "the champion's committed kit, not the working tree");
  assert.match(dir, /\.loom-distro\/trees\/finish-t68\/kit$/);
  assert.ok(!fs.existsSync(path.join(cfg.stateDir, "trees", "finish-t68")), "removed after the finish");
  writeState(cfg.stateDir, { champion: { label: "t69", hash: "h", pkg: "/p", metrics: {}, ts: "" } });
  assert.match((await loomFinish(cfg, defaultRunner, new Ledger(cfg.ledgerPath))).summary, /needs the champion's source \(\{src\}\), but champion t69 has no commit/);
});

test("finish: {finishdir} is a fresh directory per run with a DONE file at the end (never rewritten while someone copies from it)", async () => {
  const ws = tmp("ws-");
  const cfg = resolveConfig({ workspace: ws, commands: { finish: { "gates-full": "echo rec > {finishdir}/golden.json && echo '{\"verdict\": \"PASS\"}' > {finishdir}/gates.json", "card-evidence": "cat {finishdir}/gates.json" } } }, { cwd: ws });
  writeState(cfg.stateDir, { champion: { label: "t68", hash: "h", pkg: "/x/d9f77b3f01", metrics: {}, ts: "" } });
  let t = 1_700_000_000_000;
  const r1 = await loomFinish(cfg, defaultRunner, new Ledger(cfg.ledgerPath), () => t);
  t += 60_000;
  const r2 = await loomFinish(cfg, defaultRunner, new Ledger(cfg.ledgerPath), () => t);
  assert.equal(r1.ok && r2.ok, true);
  const dirs = fs.readdirSync(path.join(ws, "bench", "finish")).sort();
  assert.equal(dirs.length, 2, "one directory per run");
  assert.ok(dirs.every((d) => /^t68-[0-9a-z]+$/.test(d)));
  for (const d of dirs) {
    assert.equal(fs.readFileSync(path.join(ws, "bench", "finish", d, "golden.json"), "utf-8"), "rec\n");
    const done = JSON.parse(fs.readFileSync(path.join(ws, "bench", "finish", d, "DONE"), "utf-8"));
    assert.deepEqual([done.verdict, done.champion, done.pkg, done.stages.map((s: any) => s.name)], ["PASS", "t68", "d9f77b3f01", ["gates-full", "card-evidence"]]);
  }
  // A failed run also ends with DONE, naming the failure.
  const bad = resolveConfig({ workspace: ws, commands: { finish: { "gates-full": "echo partial > {finishdir}/golden.json; exit 1" } } }, { cwd: ws });
  t += 60_000;
  await loomFinish(bad, defaultRunner, new Ledger(cfg.ledgerPath), () => t);
  const last = fs.readdirSync(path.join(ws, "bench", "finish")).sort().at(-1)!;
  assert.match(fs.readFileSync(path.join(ws, "bench", "finish", last, "DONE"), "utf-8"), /"verdict": "FAIL at gates-full"/);
});

test("finish --resume: the stages that passed on this package's last run are reused (in its directory); a fixed failing stage runs alone", async () => {
  const ws = tmp("ws-");
  const count = path.join(ws, "..", `gates-count-${path.basename(ws)}`);
  const venv = path.join(ws, "..", `venv-${path.basename(ws)}`);
  fs.mkdirSync(venv, { recursive: true });
  fs.writeFileSync(path.join(venv, "loom-install.json"), JSON.stringify({ hrx_loom: "0.3.0", source: "pypi", wheel_sha256: "ab", hrx_system_sha: "e2" }));
  const mk = (evidence: string) => resolveConfig({ workspace: ws, venv, commands: { finish: { "gates-full": `echo x >> ${count} && echo '{"verdict":"PASS"}' > {finishdir}/gates.json`, "card-evidence": evidence } } }, { cwd: ws });
  writeState(path.join(ws, ".loom-distro"), { champion: { label: "t68", hash: "h", pkg: "/x/d9f77b3f01", metrics: {}, ts: "" } });
  let t = 1_700_000_000_000;
  const l = new Ledger(path.join(ws, ".loom-distro", "experiments.jsonl"));
  const first = await loomFinish(mk("echo 'not a file of the Hugging Face cache' >&2; exit 1"), defaultRunner, l, () => t);
  assert.match(first.summary, /stopped at card-evidence/);
  t += 600_000;
  const second = await loomFinish(mk("test -f {finishdir}/gates.json"), defaultRunner, l, () => t, undefined, { resume: true });
  assert.equal(second.ok, true, second.summary);
  assert.equal(fs.readFileSync(count, "utf-8"), "x\n", "the gates ran once");
  assert.match(second.stages[0].detail!, /^reused: passed on this package in t68-/);
  assert.equal(fs.readdirSync(path.join(ws, "bench", "finish")).length, 1, "the same run directory");
  // The SDK each stage ran on is recorded where the card step reads it (a resumed finish keeps the gates' entry).
  const dir = path.join(ws, "bench", "finish", fs.readdirSync(path.join(ws, "bench", "finish"))[0]);
  const rec = JSON.parse(fs.readFileSync(path.join(dir, "stages-sdk.json"), "utf-8"));
  assert.deepEqual(rec["gates-full"], { hrx_loom: "0.3.0", source: "pypi", wheel_sha256: "ab", hrx_system_sha: "e2" });
  assert.ok("card-evidence" in rec);
  assert.equal(l.query({ kind: "task" }).at(-1)!.verdict, "PASS");
  // Another package: nothing to reuse, everything runs.
  writeState(path.join(ws, ".loom-distro"), { champion: { label: "t68", hash: "h", pkg: "/x/a04c325ddd", metrics: {}, ts: "" } });
  t += 600_000;
  await loomFinish(mk("true"), defaultRunner, l, () => t, undefined, { resume: true });
  assert.equal(fs.readFileSync(count, "utf-8"), "x\nx\n");
});

test("loom_status: an unchanged harness state within 60 s returns the same snapshot, said to be unchanged; any change rebuilds it", async () => {
  const ws = tmp("ws-");
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({}));
  writeState(path.join(ws, ".loom-distro"), { champion: { label: "t7", hash: "h", metrics: {}, ts: "" } });
  const tools: Record<string, any> = {};
  const handlers: Record<string, Function[]> = {};
  const pi: any = { on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool: (t: any) => (tools[t.name] = t), registerCommand() {}, registerShortcut() {}, sendMessage() {}, sendUserMessage() {}, appendEntry() {} };
  (await import("../extensions/loom-bench.ts")).default(pi);
  for (const f of handlers.session_start ?? []) await f({}, { cwd: ws, hasUI: false });
  try {
    const a = (await tools.loom_status.execute("id", {})).content[0].text;
    const b = (await tools.loom_status.execute("id", {})).content[0].text;
    assert.match(b, /\(unchanged since \d\d:\d\d:\d\d UTC: nothing changed since\)$/);
    assert.ok(b.startsWith(a));
    const { emitEvent } = await import("../lib/events.ts");
    const { resolveConfig } = await import("../lib/config.ts");
    emitEvent(resolveConfig({}, { cwd: ws }), "result", "t8 x: rejected (worse)");
    const c = (await tools.loom_status.execute("id", {})).content[0].text;
    assert.doesNotMatch(c, /unchanged since/, "a new event rebuilds it");
  } finally {
    for (const f of handlers.session_shutdown ?? []) await f({}, {});
  }
});

test("a failed finish stage keeps the head of its output (the cause) as well as the tail", async () => {
  const { headTailText } = await import("../lib/exec.ts");
  const out = `Traceback: render_card.py: ValueError: perf row of programs e6bb54d1 is unlabelled\n${"x".repeat(3000)}\nwrote pub/README.md\n`;
  const t = headTailText(out, 700, 500);
  assert.match(t, /^Traceback: render_card\.py: ValueError/);
  assert.match(t, /wrote pub\/README\.md\n$/);
  assert.match(t, /\[\.\.\. \d+ chars omitted\]/);
  assert.equal(headTailText("short", 700, 500), "short");
});

test("finish --resume reuses the gates of another build of the champion with the same programs (t62: the finish ran on the dirty package before its clean swap); not with other programs", async () => {
  const ws = tmp("ws-");
  const log = path.join(ws, "ran.log");
  const cfg = resolveConfig({ workspace: ws, commands: { finish: { gates: `echo gates >> ${log}`, card: `echo card >> ${log}; test -f {finishdir}/marker` } } }, { cwd: ws });
  const l = new Ledger(cfg.ledgerPath);
  const dirty = path.join(cfg.stateDir, "pkgs", "2e4bcd8d0d");
  const clean = path.join(cfg.stateDir, "pkgs", "76411ac03b");
  for (const d of [dirty, clean]) fs.mkdirSync(d, { recursive: true });
  // The earlier run: gates passed on the dirty build, the card step failed.
  const fd = path.join(ws, cfg.finish.dir, "t62-a");
  fs.mkdirSync(fd, { recursive: true });
  fs.writeFileSync(path.join(fd, "marker"), "");
  fs.writeFileSync(path.join(fd, "DONE"), JSON.stringify({ verdict: "FAIL at card", pkg: "2e4bcd8d0d", stages: [{ name: "gates", ok: true, seconds: 600 }, { name: "card", ok: false, seconds: 3 }] }));
  writeState(cfg.stateDir, { champion: { label: "t62", hash: "h", pkg: clean, metrics: {}, ts: "" } } as any);
  const same = await loomFinish(cfg, defaultRunner, l, Date.now, undefined, { resume: true, programsOf: () => "b01da23e" });
  assert.equal(same.ok, true, same.summary);
  assert.equal(fs.readFileSync(log, "utf-8"), "card\n", "only the card step ran");
  assert.match(same.stages[0].detail ?? "", /reused: passed on this package in t62-a/);
  fs.rmSync(log);
  // Resume wrote into the run it resumed (t62-a is now a PASS on the clean build): put the dirty build's run back.
  fs.writeFileSync(path.join(fd, "DONE"), JSON.stringify({ verdict: "FAIL at card", pkg: "2e4bcd8d0d", stages: [{ name: "gates", ok: true, seconds: 600 }, { name: "card", ok: false, seconds: 3 }] }));
  const other = await loomFinish(cfg, defaultRunner, l, Date.now, undefined, { resume: true, programsOf: (d) => (d === clean ? "AAA" : "BBB") });
  assert.ok(fs.existsSync(log), other.summary);
  assert.equal(fs.readFileSync(log, "utf-8"), "gates\ncard\n", "other programs: the gates run again");
  assert.equal(other.ok, false);
});

test("a failed finish's ledger text keeps the tail of the error (the cause), not only its head", async () => {
  const ws = tmp("ws-");
  const long = "x".repeat(2000);
  const cfg = resolveConfig({ workspace: ws, commands: { finish: { card: `echo ${long}; echo 'llm_config.json: built with generator choices set in the environment: decode.spec.gdn_fold' >&2; exit 1` } } }, { cwd: ws });
  writeState(cfg.stateDir, { champion: { label: "t62", hash: "h", pkg: "/p", metrics: {}, ts: "" } } as any);
  const l = new Ledger(cfg.ledgerPath);
  await loomFinish(cfg, defaultRunner, l);
  assert.match(l.query({ kind: "task" }).at(-1)!.text ?? "", /generator choices set in the environment: decode\.spec\.gdn_fold/);
});
