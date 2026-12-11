// Companions: configuration, exact commands, the harness state packet, never losing an answer,
// the background path end to end (a fake claude on PATH), and what the agent can and cannot set.
//
//   node --test test/companion.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import companionExt from "../extensions/companion.ts";
import { buildCommand, execute, formatDone, prepare, resolveCompanions, saveBrief, statePacket } from "../lib/companion.ts";
import { recordNote } from "../lib/compaction.ts";
import { resolveConfig } from "../lib/config.ts";
import { type Runner, defaultRunner } from "../lib/exec.ts";
import { Ledger } from "../lib/ledger.ts";
import { writeState } from "../lib/state.ts";
import { tmp } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const FIXTURES = new URL("./fixtures/bin", import.meta.url).pathname;

function world(companions: Record<string, any> = {}) {
  const ws = tmp("cmp-");
  fs.writeFileSync(path.join(ws, "k.py"), "def head_select(x):\n    return x\n");
  fs.writeFileSync(path.join(ws, "hw.md"), "40 CUs, 228 GB/s, 64 KiB LDS per WGP");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", piModel: "gw/model-x" }));
  const cfg = resolveConfig({ workspace: ws, piModel: "gw/model-x", companions }, { cwd: ws });
  const ledger = new Ledger(cfg.ledgerPath);
  return { ws, cfg, ledger };
}

test("built-in companions exist: pi on the config's piModel with read-only pi tools", () => {
  const c = resolveCompanions({ companions: {}, piModel: "gw/model-x" });
  assert.deepEqual([c.designer.kind, c.designer.model, c.designer.effort, c.designer.background], ["pi", "gw/model-x", "xhigh", true]);
  assert.equal(c.designer.timeoutS, 2400);
  assert.deepEqual(c.designer.tools, ["read", "grep", "find", "ls"]);
  for (const name of ["overseer", "ranker", "planner", "reviewer"] as const) {
    assert.deepEqual([c[name].kind, c[name].model, c[name].effort], ["pi", "gw/model-x", "high"], name);
    assert.deepEqual(c[name].tools, ["read", "grep", "find", "ls"], name);
  }
});

test("without piModel the built-ins still resolve, and running one asks for piModel", () => {
  const c = resolveCompanions({ companions: {} });
  assert.equal(c.designer.model, "");
  assert.throws(() => buildCommand(c.designer, "/w"), /companion designer: no model; set piModel/);
});

test("config and runtime overrides win field by field, and bad settings are errors", () => {
  const c = resolveCompanions({ companions: { designer: { effort: "max", timeoutS: 5000 } } }, { designer: { model: "fable" }, scout: { kind: "pi", model: "gw/deepseek", effort: "high" } });
  assert.deepEqual([c.designer.model, c.designer.effort, c.designer.timeoutS], ["fable", "max", 5000]);
  assert.equal(c.scout.kind, "pi");
  assert.throws(() => resolveCompanions({ companions: { x: { kind: "claude" } } }), /model is required/);
  assert.throws(() => resolveCompanions({ companions: { x: { kind: "claude", model: "opus", effort: "--bad" } } }), /effort must be one of/);
  assert.throws(() => resolveCompanions({ companions: { "bad name": { kind: "claude", model: "opus" } } }), /must match/);
  assert.throws(() => resolveCompanions({ companions: { x: { kind: "command" } } }), /needs a command array/);
});

test("the pi command for built-in designer uses print mode, read-only tools, optional skills, no MCP, and the brief on stdin; claude still works when configured", () => {
  const skillsDir = tmp("skills-");
  const c = resolveCompanions({ companions: {}, piModel: "gw/model-x" }).designer;
  const { cmd, args, env } = buildCommand(c, "/w", { skillsDir });
  assert.equal(cmd, "pi");
  for (const a of ["--print", "--no-session", "-ne", "-ns", "--no-mcp"]) assert.ok(args.includes(a), a);
  assert.equal(args[args.indexOf("--skill") + 1], skillsDir);
  assert.equal(args[args.indexOf("--model") + 1], "gw/model-x");
  assert.equal(args[args.indexOf("--thinking") + 1], "xhigh");
  assert.equal(args[args.indexOf("--tools") + 1], "read,grep,find,ls");
  assert.equal(env!.PI_SUBAGENT_DEPTH, "1");
  assert.ok(args.includes("--append-system-prompt"));
  assert.ok(!args.some((a) => a.includes("Question")), "no brief on the command line");
  // Legacy claude override still produces the claude -p invocation and maps pi tool names back.
  const cl = resolveCompanions({ companions: { designer: { kind: "claude", model: "opus" } } }).designer;
  const clSpec = buildCommand(cl, "/w");
  assert.equal(clSpec.cmd, "claude");
  assert.deepEqual(clSpec.args.slice(0, 9), ["-p", "--model", "opus", "--effort", "xhigh", "--no-session-persistence", "--tools", "Read,Grep,Glob", "--output-format"]);
});

test("a companion with no tools gets none (claude --tools \"\", pi -nt); legacy Claude tool names normalize for pi", () => {
  const c = resolveCompanions({ companions: { plain: { kind: "claude", model: "haiku", tools: [] } } }).plain;
  const { args } = buildCommand(c, "/w");
  assert.equal(args[args.indexOf("--tools") + 1], "");
  const p = resolveCompanions({ companions: { plain: { kind: "pi", model: "gw/model-x", tools: [] } } }).plain;
  const pa = buildCommand(p, "/w", { noContext: true }).args;
  assert.ok(pa.includes("-nt") && pa.includes("-nc") && !pa.includes("--tools"));
  const leg = resolveCompanions({ companions: { leg: { kind: "pi", model: "gw/model-x", tools: ["Read", "Grep", "Glob"] } } }).leg;
  assert.equal(buildCommand(leg, "/w").args[buildCommand(leg, "/w").args.indexOf("--tools") + 1], "read,grep,find");
});

test("a pi companion runs print-mode, no extensions, no session, read-only tools, and cannot recurse", () => {
  const c = resolveCompanions({ companions: { scout: { kind: "pi", model: "gw/deepseek", effort: "high" } } }).scout;
  const { cmd, args, env } = buildCommand(c, "/w");
  assert.equal(cmd, "pi");
  for (const a of ["--print", "--no-session", "-ne"]) assert.ok(args.includes(a), a);
  assert.equal(args[args.indexOf("--tools") + 1], "read,grep,find,ls");
  assert.equal(args[args.indexOf("--thinking") + 1], "high");
  assert.equal(env!.PI_SUBAGENT_DEPTH, "1");
});

test("a command companion substitutes model and effort", () => {
  const c = resolveCompanions({ companions: { x: { kind: "command", model: "m1", effort: "high", command: ["gemini", "--model", "{model}", "--think", "{effort}"] } } }).x;
  assert.deepEqual(buildCommand(c, "/w"), { cmd: "gemini", args: ["--model", "m1", "--think", "high"] });
});

test("the state packet comes from the ledger: champion, targets, levers, findings, experiments", () => {
  const { cfg, ledger } = world();
  writeState(cfg.stateDir, { champion: { label: "t7", hash: "h", metrics: { dec_tps: 48.6 }, ts: "x" }, targets: { dec_tps: 56 } });
  recordNote(ledger, { kind: "finding", text: "head_select is 64 serial passes on one CU", evidence: "gen_llm.py:4296" });
  recordNote(ledger, { kind: "lever", lever: "far-k16", outcome: "rejected", text: "VGPR 243 > 216" });
  ledger.append({ kind: "variant", label: "t6", metrics: { dec_tps: 47.9 }, verdict: "noise" });
  const p = statePacket(cfg, ledger);
  for (const must of ["Current state of the optimization", "champion: t7 dec_tps=48.60", "87% of 56", "far-k16: rejected - VGPR 243", "head_select is 64 serial passes", "t6"]) assert.ok(p.includes(must), `missing ${must}`);
  assert.ok(!p.includes("Directives"), "no user-message section in a companion packet");
});

test("the brief = state packet + context files + the question and named files; nothing the agent typed is a number", async () => {
  const { cfg, ledger } = world({ designer: { context: ["hw.md"] } });
  writeState(cfg.stateDir, { champion: { label: "t1", hash: "h", metrics: { dec_tps: 40 }, ts: "x" } });
  const c = resolveCompanions(cfg).designer;
  const prep = await prepare(defaultRunner, cfg, ledger, c, { name: "designer", question: "Can head_select be one pass?", files: [{ path: "k.py", symbol: "head_select" }] });
  assert.match(prep.brief, /champion: t1 dec_tps=40\.00/);
  assert.match(prep.brief, /# hw\.md\n40 CUs, 228 GB\/s/);
  assert.match(prep.brief, /# Question\nCan head_select be one pass\?/);
  assert.match(prep.brief, /def head_select/);
  assert.ok(prep.brief.indexOf("champion:") < prep.brief.indexOf("# Question"));
});

test("the same question under a new champion is a different question (no stale cache)", async () => {
  const { cfg, ledger } = world();
  const c = resolveCompanions(cfg).designer;
  const ask = { name: "designer", question: "why slow?" };
  const a = await prepare(defaultRunner, cfg, ledger, c, ask);
  writeState(cfg.stateDir, { champion: { label: "t2", hash: "h", metrics: { dec_tps: 50 }, ts: "x" } });
  const b = await prepare(defaultRunner, cfg, ledger, c, ask);
  assert.notEqual(a.id, b.id);
});

const answering = (answer: string): { run: Runner; calls: any[] } => {
  const calls: any[] = [];
  return { calls, run: async (cmd, args, o) => (calls.push({ cmd, args, o }), { code: 0, stdout: answer, stderr: "", timedOut: false }) };
};

test("the answer is on disk before it is returned, and an identical question is then free", async () => {
  const { cfg, ledger } = world();
  const c = resolveCompanions(cfg).designer;
  const m = answering("Use two passes.");
  const prep = await prepare(defaultRunner, cfg, ledger, c, { name: "designer", question: "q" });
  const r = await execute(m.run, cfg, prep);
  assert.equal(fs.readFileSync(prep.file, "utf-8"), "Use two passes.");
  assert.equal(m.calls[0].o.timeoutMs, 2400_000, "the companion's own timeout, not the agent's");
  const again = await prepare(defaultRunner, cfg, ledger, c, { name: "designer", question: "q" });
  assert.equal(again.cached, "Use two passes.");
  assert.equal((await execute(m.run, cfg, again)).cached, true);
  assert.equal(m.calls.length, 1);
  assert.equal(r.cached, false);
});

test("a timeout keeps the brief so the question can be replayed, and says which setting to raise", async () => {
  const { cfg, ledger } = world();
  const c = resolveCompanions(cfg).designer;
  const prep = await prepare(defaultRunner, cfg, ledger, c, { name: "designer", question: "q" });
  saveBrief(prep);
  const run: Runner = async () => ({ code: null, stdout: "", stderr: "", timedOut: true });
  await assert.rejects(execute(run, cfg, prep), /did not answer within 2400s.*Raise timeoutS.*\.brief\.md/s);
  assert.ok(fs.existsSync(prep.file.replace(/\.md$/, ".brief.md")));
  assert.equal(fs.existsSync(prep.file), false, "a failure is not cached as an answer");
});

test("a failing call is an error with the CLI's message, and is not cached", async () => {
  const { cfg, ledger } = world();
  const c = resolveCompanions(cfg).designer;
  const prep = await prepare(defaultRunner, cfg, ledger, c, { name: "designer", question: "q" });
  const run: Runner = async () => ({ code: 1, stdout: "", stderr: "rate limited", timedOut: false });
  await assert.rejects(execute(run, cfg, prep), /pi failed \(exit 1\): rate limited/);
  assert.equal(fs.existsSync(prep.file), false);
});

test("workspace MEMORY.md and linked memory files are appended to companion briefs as background", async () => {
  const claudeDir = tmp("claude-");
  const { ws, cfg, ledger } = world();
  const { workspaceMemorySlug } = await import("../lib/workspacemem.ts");
  const memDir = path.join(claudeDir, "projects", workspaceMemorySlug(ws), "memory");
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(memDir, "MEMORY.md"), "- [Note](note.md)\n");
  fs.writeFileSync(path.join(memDir, "note.md"), "Keep draft acceptance above 0.5.\n");
  const saved = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  try {
    const c = resolveCompanions(cfg).designer;
    const prep = await prepare(defaultRunner, cfg, ledger, c, { name: "designer", question: "q" });
    assert.match(prep.brief, /Workspace memory \(background — may be stale/);
    assert.match(prep.brief, /Keep draft acceptance above 0\.5\./);
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
  }
});

test("the delivered message leads with the answer and points at the rest", () => {
  const msg = formatDone("designer", "opus", "xhigh", { answer: "A".repeat(5000), seconds: 252, file: "/s/x.md" });
  assert.match(msg, /^Companion designer \(opus xhigh\) answered in 4\.2 min:/);
  assert.match(msg, /1500 more characters: \/s\/x\.md/);
});

test("background, end to end: the runner writes the answer to disk with a fake pi, outside any session", () => {
  const { ws, cfg, ledger } = world();
  const c = resolveCompanions(cfg).designer;
  return prepare(defaultRunner, cfg, ledger, c, { name: "designer", question: "Is a single pass possible?" }).then((prep) => {
    saveBrief(prep);
    const req = path.join(cfg.stateDir, "companion", `${prep.id}.req.json`);
    fs.writeFileSync(req, JSON.stringify({ workspace: ws, name: "designer", id: prep.id }));
    const log = path.join(ws, "pi.args");
    const r = spawnSync("node", ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/companion-run.mjs`, req], {
      env: { ...process.env, PATH: `${FIXTURES}:${process.env.PATH}`, LOOM_DISTRO_FAKE_BIN: FIXTURES, FAKE_PI_LOG: log },
      encoding: "utf-8",
      timeout: 60_000,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Companion designer \(gw\/model-x xhigh\) answered/);
    assert.match(r.stdout, /ANSWER \(\d+ chars of brief\)/);
    assert.match(fs.readFileSync(prep.file, "utf-8"), /use two passes/);
    assert.match(fs.readFileSync(log, "utf-8"), /--model gw\/model-x --thinking xhigh --tools read,grep,find,ls/);
  });
});

test("background runner reports a failure on stderr with a nonzero exit, and writes no answer", () => {
  const { ws, cfg, ledger } = world();
  const c = resolveCompanions(cfg).designer;
  return prepare(defaultRunner, cfg, ledger, c, { name: "designer", question: "q" }).then((prep) => {
    saveBrief(prep);
    const req = path.join(cfg.stateDir, "companion", `${prep.id}.req.json`);
    fs.writeFileSync(req, JSON.stringify({ workspace: ws, name: "designer", id: prep.id }));
    const r = spawnSync("node", ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/companion-run.mjs`, req], { env: { ...process.env, PATH: `${FIXTURES}:${process.env.PATH}`, LOOM_DISTRO_FAKE_BIN: FIXTURES, FAKE_PI_FAIL: "1" }, encoding: "utf-8", timeout: 60_000 });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /pi failed \(exit 1\): rate limited/);
    assert.equal(fs.existsSync(prep.file), false);
  });
});

function fakePi() {
  const tools: Record<string, any> = {};
  const handlers: Record<string, Function[]> = {};
  const commands: Record<string, any> = {};
  const pi: any = { on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool: (t: any) => (tools[t.name] = t), registerCommand: (n: string, c: any) => (commands[n] = c) };
  companionExt(pi);
  return { tools, commands, handlers, start: (cwd: string) => handlers.session_start.forEach((h) => h({}, { cwd })) };
}

test("the agent can pick a companion and a question, but has no way to set model, effort or timeout", () => {
  const f = fakePi();
  assert.deepEqual(Object.keys(f.tools.companion.parameters.properties).sort(), ["background", "files", "name", "question"]);
});

test("asking an unknown companion lists the ones that exist", async () => {
  const { ws } = world();
  const f = fakePi();
  f.start(ws);
  const r = await f.tools.companion.execute("1", { name: "nobody", question: "q" });
  assert.match(r.content[0].text, /no companion named nobody; available: designer, reviewer/);
});

test("/companion set changes a model live, validates it, and the tool then uses it", async () => {
  const { ws, cfg } = world();
  const f = fakePi();
  f.start(ws);
  const notes: string[] = [];
  const ctx = { ui: { notify: (m: string) => notes.push(m) } };
  await f.commands.companion.handler("set designer effort=max timeoutS=3600", ctx);
  await f.commands.companion.handler("set designer effort=--bad", ctx);
  await f.commands.companion.handler("", ctx);
  assert.equal(notes[0], "designer updated");
  assert.match(notes[1], /effort must be one of/);
  assert.match(notes[2], /designer: pi gw\/model-x max, background, timeout 60 min/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cfg.stateDir, "companions.json"), "utf-8")).designer.effort, "max");
});

test("a consultation shows up in the compaction summary so a restart does not ask again", async () => {
  const { buildSummary } = await import("../lib/compaction.ts");
  const { ledger } = world();
  ledger.append({ kind: "consult", label: "designer:opus", text: "Can head_select be one pass?", evidence: "/s/abc.md", verdict: "252s, 6000 chars" });
  const s = buildSummary({ userMessages: [], ledger });
  assert.match(s, /Companion consultations.*\n- designer:opus: Can head_select be one pass\? \[252s, 6000 chars; \/s\/abc\.md\]/s);
});

test("the built-in implementer edits and builds (write tools), under the harness guard, and never answers from a cache", async () => {
  const c = resolveCompanions({ companions: {}, piModel: "gw/model-x" }).implementer;
  assert.deepEqual([c.kind, c.model, c.effort, c.background, c.cache, c.statePacket], ["pi", "gw/model-x", "high", true, false, false]);
  assert.deepEqual(c.tools, ["read", "grep", "find", "ls", "edit", "write", "bash"]);
  const implCompanion = resolveCompanions({ companions: { implementer: { model: "gw/impl-model" } }, piModel: "gw/model-x" }).implementer;
  assert.equal(implCompanion.model, "gw/impl-model", "its model is set like any companion's");
  const { cmd, args } = buildCommand(c, "/ws");
  assert.equal(cmd, "pi");
  assert.ok(args.includes("-ne"), "no discovered extensions");
  const exts = args.flatMap((a, i) => (args[i - 1] === "-e" ? [a] : []));
  assert.deepEqual(exts.map((e) => path.basename(e)), ["loom-guard.ts", "spill.ts", "edit-economy.ts", "wrapup.ts"]);
  for (const e of exts) assert.ok(fs.existsSync(e), e);
  assert.match(args.join(" "), /--tools read,grep,find,ls,edit,write,bash/);
  assert.match(args[args.indexOf("--append-system-prompt") + 1], /^You implement one change[\s\S]*STATUS: done \| partial \| blocked/);

  const { cfg, ledger } = world();
  const a = await prepare(defaultRunner, cfg, ledger, c, { name: "implementer", question: "fuse the two passes" });
  fs.writeFileSync(a.file, "STATUS: done");
  const b = await prepare(defaultRunner, cfg, ledger, c, { name: "implementer", question: "fuse the two passes" });
  assert.notEqual(a.id, b.id);
  assert.equal(b.cached, undefined, "the same brief twice is two pieces of work");
});

test("loom_implement runs the implementer as a background job whose report is saved; the companion tool does not offer it", async () => {
  const { ws, cfg } = world();
  const f = fakePi();
  f.start(ws);
  const r0 = await f.tools.companion.execute("0", { name: "implementer", question: "q" });
  assert.match(r0.content[0].text, /no companion named implementer/);
  const [path0, bin0] = [process.env.PATH, process.env.LOOM_DISTRO_FAKE_BIN];
  process.env.PATH = `${FIXTURES}:${path0}`;
  process.env.LOOM_DISTRO_FAKE_BIN = FIXTURES;
  try {
    const r = await f.tools.loom_implement.execute("1", { task: "In k.py make head_select return x + 0. Check: python3 -c 'import k'." });
    assert.match(r.content[0].text, /working on it in the background \(job companion-implementer-\w{6}/);
    const brief = fs.readFileSync(path.join(cfg.stateDir, "companion", `${r.details.id}.brief.md`), "utf-8");
    assert.match(brief, /make head_select return x \+ 0[\s\S]*# How to work here[\s\S]*Do not commit/);
    const exit = path.join(cfg.stateDir, "jobs", `${r.details.job}.exit`);
    for (let i = 0; i < 300 && !fs.existsSync(exit); i++) await new Promise((res) => setTimeout(res, 100));
    assert.equal(fs.readFileSync(exit, "utf-8").trim(), "0");
    assert.match(fs.readFileSync(path.join(cfg.stateDir, "companion", `${r.details.id}.md`), "utf-8"), /ANSWER/);
  } finally {
    process.env.PATH = path0;
    if (bin0 === undefined) delete process.env.LOOM_DISTRO_FAKE_BIN;
    else process.env.LOOM_DISTRO_FAKE_BIN = bin0;
  }
});

test("loom_implement warns before the build when the brief's kernel has under 15% headroom to its roof (advice only)", async () => {
  const { ws, cfg, ledger } = world();
  ledger.append({ kind: "note", noteKind: "ceiling", target: "q6_hc_fused_cdu_le4", ceilingPct: 92, text: "at 92% of 228 GB/s", evidence: "mb" });
  const f = fakePi();
  f.start(ws);
  const [path0, bin0] = [process.env.PATH, process.env.LOOM_DISTRO_FAKE_BIN];
  process.env.PATH = `${FIXTURES}:${path0}`;
  process.env.LOOM_DISTRO_FAKE_BIN = FIXTURES;
  try {
    const r = await f.tools.loom_implement.execute("1", { task: "Widen @hc_fused_cdu_le16 to 128 threads. Check: python3 -c 'import k'." });
    assert.match(r.content[0].text, /working on it in the background/, "it still starts");
    assert.match(r.content[0].text, /Before it builds[\s\S]*Roof: @hc_fused_cdu is at 92% of its ceiling \(ceiling note \S+\): 8% headroom, under the 15% bar/);
    const exit = path.join(cfg.stateDir, "jobs", `${r.details.job}.exit`);
    for (let i = 0; i < 300 && !fs.existsSync(exit); i++) await new Promise((res) => setTimeout(res, 100));
  } finally {
    process.env.PATH = path0;
    if (bin0 === undefined) delete process.env.LOOM_DISTRO_FAKE_BIN;
    else process.env.LOOM_DISTRO_FAKE_BIN = bin0;
  }
});

test("while the implementer works, the main agent's edits and loom_try are refused, and a second implementer is too", async () => {
  const { ws, cfg } = world();
  const f = fakePi();
  f.start(ws);
  const call = (toolName: string) => f.handlers.tool_call.map((h: Function) => h({ toolName, input: {} })).find(Boolean);
  assert.equal(call("edit"), undefined, "nothing running: allowed");
  const jobs = path.join(cfg.stateDir, "jobs");
  fs.mkdirSync(jobs, { recursive: true });
  fs.writeFileSync(path.join(jobs, "companion-implementer-abc123.meta"), JSON.stringify({ name: "companion-implementer-abc123", cmd: "x", cwd: ws, pid: process.pid, startedAt: new Date().toISOString() }));
  assert.match(call("edit").reason, /implementer is still working.*clash/);
  assert.match(call("loom_try").reason, /freeze its half-done edits/);
  assert.equal(call("read"), undefined);
  assert.equal(call("bash"), undefined);
  const r = await f.tools.loom_implement.execute("2", { task: "another change" });
  assert.match(r.content[0].text, /already working \(job companion-implementer-abc123\)/);
});

test("implement.enabled false removes loom_implement (and with it its prompt guidance)", () => {
  const ws = tmp("cmp-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", piModel: "gw/model-x", implement: { enabled: false } }));
  let active = ["read", "companion", "loom_implement"];
  const handlers: Record<string, Function[]> = {};
  companionExt({ on: (e: string, fn: Function) => (handlers[e] ??= []).push(fn), registerTool: () => {}, registerCommand: () => {}, getActiveTools: () => active, setActiveTools: (t: string[]) => (active = t) } as any);
  handlers.session_start.forEach((h) => h({}, { cwd: ws }));
  assert.deepEqual(active, ["read", "companion"]);
});

test("the implementer keeps its session, and its report ends with what it cost", async () => {
  const { cfg, ledger } = world();
  const c = resolveCompanions(cfg).implementer;
  const prep = await prepare(defaultRunner, cfg, ledger, c, { name: "implementer", question: "fuse the passes" });
  // A stand-in pi that writes a session file where it is told to, as pi --session-dir does.
  const run: Runner = async (_cmd, args) => {
    const dir = args[args.indexOf("--session-dir") + 1];
    fs.mkdirSync(dir, { recursive: true });
    const msg = (input: number, cacheRead: number, output: number, total: number) => JSON.stringify({ type: "message", message: { role: "assistant", usage: { input, cacheRead, cacheWrite: 0, output, cost: { total } } } });
    fs.writeFileSync(path.join(dir, "s.jsonl"), [JSON.stringify({ type: "session" }), msg(20000, 0, 1000, 0.0375), msg(3000, 20000, 500, 0.0097)].join("\n"));
    return { code: 0, stdout: "STATUS: done", stderr: "", timedOut: false };
  };
  const r = await execute(run, cfg, prep);
  assert.match(r.answer, /^STATUS: done\n\n\[implementer cost: 2 requests, 43k tokens in \(20k cached\), 1\.5k out, \$0\.05; session .*companion\/sessions\/\w+\]$/);
  const u = JSON.parse(fs.readFileSync(prep.file.replace(/\.md$/, ".usage.json"), "utf-8"));
  assert.deepEqual([u.requests, u.input, u.cacheRead, u.output, u.model], [2, 23000, 20000, 1500, "gw/model-x"]);
  assert.ok(!buildCommand(resolveCompanions(cfg).designer, "/ws").args.includes("--session-dir"), "other companions stay ephemeral");
});

test("an implementer run the provider cut off resumes its session (twice at most); it is told its wrap-up time; other failures are not retried", async () => {
  const { cfg, ledger } = world();
  const c = resolveCompanions(cfg).implementer;
  assert.ok(c.extensions!.some((e) => e.endsWith("edit-economy.ts")) && c.extensions!.some((e) => e.endsWith("wrapup.ts")));
  const prep = await prepare(defaultRunner, cfg, ledger, c, { name: "implementer", question: "fuse the passes" });
  const calls: Array<{ args: string[]; input?: string; env?: Record<string, string> }> = [];
  const replies = [
    { code: 1, stdout: "", stderr: "Error: Provider finish_reason: content_filter", timedOut: false },
    { code: 0, stdout: "STATUS: done", stderr: "", timedOut: false },
  ];
  const run: Runner = async (_cmd, args, o) => (calls.push({ args, input: o?.input, env: o?.env as any }), replies.shift()!);
  const t0 = 1_000_000;
  const r = await execute(run, cfg, prep, () => t0);
  assert.match(r.answer, /^STATUS: done/);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args.slice(-2), ["--continue", "Your previous run was cut off by the provider. Continue from where you stopped, then end with your report."]);
  assert.equal(calls[1].args[calls[1].args.indexOf("--session-dir") + 1], calls[0].args[calls[0].args.indexOf("--session-dir") + 1], "the same session");
  assert.equal(calls[1].input, "");
  assert.equal(calls[0].env!.LOOM_WRAPUP_AT, String(t0 + c.timeoutS * 750));
  const cut = { code: 1, stdout: "", stderr: "terminated", timedOut: false };
  const n: string[][] = [];
  await assert.rejects(execute(async (_c, a) => (n.push(a), cut), cfg, await prepare(defaultRunner, cfg, ledger, c, { name: "implementer", question: "x" }), () => t0), /terminated/);
  assert.equal(n.length, 3, "the first run and two resumes");
  const m: string[][] = [];
  await assert.rejects(execute(async (_c, a) => (m.push(a), { code: 1, stdout: "", stderr: "TypeError: x is undefined", timedOut: false }), cfg, await prepare(defaultRunner, cfg, ledger, c, { name: "implementer", question: "y" }), () => t0));
  assert.equal(m.length, 1, "not a provider cut-off: not retried");
});

test("wrapup: past LOOM_WRAPUP_AT the next turn end is told to report, once; without it nothing", async () => {
  const wrapup = (await import("../extensions/wrapup.ts")).default;
  let t = 1000;
  const sent: Array<{ content: string; as: string }> = [];
  const handlers: Record<string, Function[]> = {};
  wrapup({ on: (e: string, f: Function) => (handlers[e] ??= []).push(f), sendMessage: (m: any, o: any) => sent.push({ content: m.content, as: o.deliverAs }) } as any, () => t);
  const end = () => handlers.turn_end.forEach((f) => f({}, {}));
  delete process.env.LOOM_WRAPUP_AT;
  end();
  assert.equal(sent.length, 0);
  process.env.LOOM_WRAPUP_AT = "2000";
  try {
    end();
    assert.equal(sent.length, 0, "before the time");
    t = 2500;
    end();
    end();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].as, "steer");
    assert.match(sent[0].content, /STATUS: partial/);
  } finally {
    delete process.env.LOOM_WRAPUP_AT;
  }
});
