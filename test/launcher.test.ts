// The launcher's planning, the doctor, and a real pi loading the distro.
// Planning and doctor use injected fakes; the pi check runs pi in offline RPC
// mode in a scratch directory (no model call, no GPU) and is skipped without pi.
//
//   node --test test/launcher.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { formatDoctor, runDoctor } from "../lib/doctor.ts";
import type { Runner } from "../lib/exec.ts";
import { detectConfig, findWorkspace, isolatedSettings, parseArgs, parseBudget, parseCompanion, parseTargets, plan, resolvePi } from "../scripts/launch.mjs";
import { tmp } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const hasPi = () => spawnSync("pi", ["--version"]).status === 0;

test("arguments: workspace, options, and everything after -- belongs to pi", () => {
  const o = parseArgs(["work/x", "--agent", "local", "--budget", "3h", "--targets", "dec_tps=56", "--dry-run", "--", "--model", "neon", "--thinking", "xhigh"]);
  assert.equal(o.cmd, "run");
  assert.equal(o.dir, "work/x");
  assert.equal(o.agent, "local");
  assert.equal(o.dryRun, true);
  assert.deepEqual(o.piArgs, ["--model", "neon", "--thinking", "xhigh"]);
});

test("subcommands are recognised and unknown launcher options are errors, not passed to pi", () => {
  assert.equal(parseArgs(["doctor"]).cmd, "doctor");
  assert.deepEqual([parseArgs(["pane", "state", "%6"]).cmd, parseArgs(["pane", "state", "%6"]).rest], ["pane", ["state", "%6"]]);
  assert.equal(parseArgs(["trace", "summary"]).cmd, "trace");
  assert.deepEqual(parseArgs(["trace", "summary"]).rest, ["summary"]);
  assert.throws(() => parseArgs(["--modle", "x"]), /unknown option --modle/);
  assert.throws(() => parseArgs(["--agent", "cloud"]), /remote or local/);
  assert.throws(() => parseArgs(["--budget"]), /needs a value/);
});

test("budget and targets parse; bad ones say why", () => {
  assert.equal(parseBudget("3h"), 180);
  assert.equal(parseBudget("90m"), 90);
  assert.equal(parseBudget("45"), 45);
  assert.throws(() => parseBudget("soon"), /budget must look like/);
  assert.deepEqual(parseTargets("dec_tps=56,pf8k_tps=2000"), { dec_tps: 56, pf8k_tps: 2000 });
  assert.throws(() => parseTargets("dec_tps"), /bad target/);
});

test("the workspace is the nearest directory above with a config, else where you are", () => {
  const exists = (p: string) => p === "/w/proj/loom-distro.json";
  assert.equal(findWorkspace("/w/proj/work/inkling", exists), "/w/proj");
  assert.equal(findWorkspace("/elsewhere", exists), "/elsewhere");
});

test("pi is found from LOOM_PI_BIN, PATH, or the default install", () => {
  assert.equal(resolvePi({ LOOM_PI_BIN: "/x/pi" }), "/x/pi");
  assert.equal(resolvePi({ PATH: "/a:/b" }, (p) => p === "/b/pi"), "/b/pi");
  assert.equal(resolvePi({ PATH: "/a" }, (p) => p === "/h/.pi/agent/bin/pi", "/h"), "/h/.pi/agent/bin/pi");
  assert.equal(resolvePi({ PATH: "/a" }, () => false, "/h"), undefined);
});

test("the default launch layers the distro on the user's pi without touching its config", () => {
  const p = plan(parseArgs(["--", "--model", "neon"]), { PATH: "/usr/bin" }, "/w", { exists: (x: string) => x === "/usr/bin/pi" || x === `${ROOT}/skills`, home: "/h" });
  assert.equal(p.cmd, "/usr/bin/pi");
  assert.deepEqual(p.args.slice(0, 2), ["-e", ROOT]);
  assert.ok(p.args.includes("--append-system-prompt") && p.args.includes(`${ROOT}/config/AGENTS.loom.md`));
  assert.deepEqual(p.args.slice(-2), ["--model", "neon"]);
  assert.equal(p.env.PI_CODING_AGENT_DIR, undefined, "~/.pi is untouched");
  assert.ok(p.notes.some((n) => /no loom-distro\.json/.test(n)));
});

test("isolated mode points pi at its own config directory; budget and targets become state", () => {
  const p = plan(parseArgs(["--isolated", "--agent", "local", "--budget", "2h", "--targets", "dec_tps=50"]), { PATH: "/usr/bin" }, "/w", { exists: (x: string) => x === "/usr/bin/pi", home: "/h" });
  assert.equal(p.env.PI_CODING_AGENT_DIR, "/h/.loom-distro/agent");
  assert.equal(p.env.LOOM_DISTRO_AGENT, "local");
  assert.deepEqual(p.state, { budgetMin: 120, targets: { dec_tps: 50 } });
});

test("no pi on the machine is a clear error", () => {
  assert.throws(() => plan(parseArgs([]), { PATH: "" }, "/w", { exists: () => false, home: "/h" }), /pi was not found/);
});

test("isolated settings add the long HTTP timeout and keep what the user already had", () => {
  const s = isolatedSettings({ defaultModel: "x", compaction: { keepRecentTokens: 5 } });
  assert.equal(s.httpIdleTimeoutMs, 3_600_000);
  assert.equal(s.defaultModel, "x");
  assert.equal(s.compaction.keepRecentTokens, 5);
});

test("init detects the skills directory and the SDK venv and writes no commands for you", () => {
  const exists = (p: string) => p === "/p/.agents/skills" || p === "/h/loom/.venv";
  const c = detectConfig("/p/work/m", { exists, home: "/h" });
  assert.equal(c.skillsDir, "../../.agents/skills");
  assert.equal(c.venv, "~/loom/.venv");
  assert.deepEqual(c.commands, {});
});

test("LOOM_DISTRO_AGENT overrides the configured agent location", async () => {
  const { loadConfig } = await import("../lib/config.ts");
  const dir = tmp("ws-");
  fs.writeFileSync(path.join(dir, "loom-distro.json"), JSON.stringify({ agent: { location: "remote" } }));
  process.env.LOOM_DISTRO_AGENT = "local";
  try {
    const cfg = loadConfig(dir);
    assert.equal(cfg.agent.location, "local");
    assert.equal(cfg.compaction.softTokens, 60_000, "a local agent compacts earlier");
  } finally {
    delete process.env.LOOM_DISTRO_AGENT;
  }
});

function doctorWorld(over: { procs?: string; git?: boolean; avail?: number } = {}) {
  const run: Runner = async (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    if (/--version/.test(line)) return { code: 0, stdout: `${cmd} 1.0`, stderr: "", timedOut: false };
    if (cmd === "ps") return { code: 0, stdout: over.procs ?? "", stderr: "", timedOut: false };
    if (/rev-parse --is-inside-work-tree/.test(line)) return { code: over.git === false ? 128 : 0, stdout: "true", stderr: "", timedOut: false };
    if (/rev-parse --git-dir/.test(line)) return { code: 0, stdout: ".git", stderr: "", timedOut: false };
    return { code: 0, stdout: "", stderr: "", timedOut: false };
  };
  const probe = { procs: async () => [], busy: () => [1], tempC: () => 50, exists: () => false, memAvailableBytes: () => (over.avail ?? 100 * 2 ** 30) };
  return { run, probe };
}

test("doctor on a configured, quiet machine is ready", async () => {
  const dir = tmp("ws-");
  const cfg = resolveConfig({ workspace: dir, commands: { build: "b", perf: "p", gate: "g" }, skillsDir: dir, venv: dir }, { cwd: dir });
  const w = doctorWorld();
  const checks = await runDoctor(cfg, { pi: "/usr/bin/pi", root: ROOT, run: w.run, probe: w.probe });
  assert.ok(!checks.some((c) => c.level === "fail"), formatDoctor(checks));
  assert.match(formatDoctor(checks), /ready/);
});

test("doctor says what to fix: missing commands, not a git repo, someone else on the GPU", async () => {
  const dir = tmp("ws-");
  const cfg = resolveConfig({ workspace: dir, skillsDir: dir, venv: dir }, { cwd: dir });
  const w = doctorWorld({ git: false, procs: "  4242     1  5400 loom-serve loom-serve --model=x\n" });
  const text = formatDoctor(await runDoctor(cfg, { pi: "/usr/bin/pi", root: ROOT, run: w.run, probe: w.probe }));
  assert.match(text, /commands\.build, commands\.perf not set/);
  assert.match(text, /not a git repo.*\n\s+fix: run: loom-pi init --git/);
  assert.match(text, /in use by someone else: loom-serve pid 4242 \(90 min\)/);
});

test("doctor without pi fails, and local agent advice mentions --parameter_idle_ms", async () => {
  const dir = tmp("ws-");
  const cfg = resolveConfig({ workspace: dir, agent: { location: "local", port: 8079 }, skillsDir: dir, venv: dir }, { cwd: dir });
  const w = doctorWorld();
  const checks = await runDoctor(cfg, { pi: undefined, root: ROOT, run: w.run, probe: w.probe });
  assert.equal(checks.find((c) => c.name === "pi")!.level, "fail");
  assert.match(formatDoctor(checks), /--parameter_idle_ms/);
});

test("a real pi loads the whole distro: its commands register and a trace session starts", { skip: !hasPi() && "pi is not installed" }, () => {
  const ws = tmp("smoke-ws-");
  const agent = tmp("smoke-agent-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: "." }));
  const r = spawnSync("pi", ["--mode", "rpc", "--no-session", "-e", ROOT], {
    cwd: ws,
    input: '{"id":"1","type":"get_commands"}\n',
    env: { ...process.env, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0" },
    encoding: "utf-8",
    timeout: 60_000,
  });
  const lines = r.stdout.split("\n").filter((l) => l.startsWith("{"));
  const resp = lines.map((l) => JSON.parse(l)).find((o) => o.command === "get_commands");
  assert.ok(resp, `no get_commands response; stderr: ${r.stderr.slice(0, 400)}`);
  const names = resp.data.commands.filter((c: any) => c.source === "extension").map((c: any) => c.name);
  for (const n of ["loom-trace", "loom-compact", "loom-mem", "budget", "targets"]) assert.ok(names.includes(n), `command ${n} missing; got ${names}`);
  assert.ok(!/Failed to load extension/.test(r.stderr), r.stderr.slice(0, 400));
  const events = fs.readdirSync(path.join(ws, ".loom-distro", "trace")).filter((f) => f.startsWith("events-"));
  assert.ok(events.length > 0, "the recorder wrote a trace");
});

test("headless: runs the task through pi in json mode, records it in the ledger, and exits 0 on ok", () => {
  const ws = tmp("hl-ws-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: "." }));
  const plan = path.join(ws, "plan.json");
  fs.writeFileSync(plan, JSON.stringify([{ tools: 2, text: "working" }, { tools: 1, text: 'LOOM_RESULT {"status":"ok","summary":"kept t3","champion":"t3"}' }]));
  const fake = new URL("./fixtures/fake-pi", import.meta.url).pathname;
  const r = spawnSync(`${ROOT}/bin/loom-pi`, ["headless", "optimize decode", "--budget", "1h"], {
    cwd: ws,
    env: { ...process.env, LOOM_PI_BIN: fake, FAKE_PI_PLAN: fs.readFileSync(plan, "utf-8"), FAKE_PI_COUNTER: path.join(ws, "n"), FAKE_PI_ARGS: path.join(ws, "args.log") },
    encoding: "utf-8",
    timeout: 60_000,
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split("\n").at(-1)!);
  assert.equal(out.status, "ok");
  assert.equal(out.sessions, 2);
  const calls = fs.readFileSync(path.join(ws, "args.log"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(calls[0].includes("--mode") && calls[0].includes("json") && calls[0].includes("-e"));
  assert.ok(calls[1].includes("--continue"));
  assert.match(calls[0].at(-1), /# Task\noptimize decode/);
  const ledger = fs.readFileSync(path.join(ws, ".loom-distro", "experiments.jsonl"), "utf-8");
  assert.match(ledger, /"kind":"task".*"verdict":"ok"/);
  const state = JSON.parse(fs.readFileSync(path.join(ws, ".loom-distro", "state.json"), "utf-8"));
  assert.equal(state.budget.totalMin, 60);
});

test("headless without a task is a clear error", () => {
  const ws = tmp("hl-ws-");
  const r = spawnSync(`${ROOT}/bin/loom-pi`, ["headless"], { cwd: ws, encoding: "utf-8", env: { ...process.env, LOOM_PI_BIN: "/bin/true" } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /headless needs a task/);
});

test("--companion defines a companion for this run and reaches the config through the environment", async () => {
  assert.deepEqual(parseCompanion("designer=claude:opus:max"), { designer: { kind: "claude", model: "opus", effort: "max" } });
  assert.deepEqual(parseCompanion("scout=pi:gw/deepseek:high"), { scout: { kind: "pi", model: "gw/deepseek", effort: "high" } });
  assert.throws(() => parseCompanion("designer=opus"), /--companion must look like/);
  assert.throws(() => parseCompanion("x=rm:-rf"), /--companion must look like/);
  const o = parseArgs(["--companion", "designer=claude:fable:xhigh", "--companion", "scout=pi:m:low"]);
  const p = plan(o, { PATH: "/usr/bin" }, "/w", { exists: (x: string) => x === "/usr/bin/pi", home: "/h" });
  const { loadConfig } = await import("../lib/config.ts");
  const { resolveCompanions } = await import("../lib/companion.ts");
  process.env.LOOM_DISTRO_COMPANIONS = p.env.LOOM_DISTRO_COMPANIONS;
  try {
    const c = resolveCompanions(loadConfig(tmp("ws-")));
    assert.deepEqual([c.designer.model, c.designer.effort, c.scout.kind], ["fable", "xhigh", "pi"]);
    assert.deepEqual(c.designer.tools, ["read", "grep", "find", "ls"], "the built-in role and tools are kept");
  } finally {
    delete process.env.LOOM_DISTRO_COMPANIONS;
  }
});

test("init scopes git to kit/ when the workspace has one, so snapshots never include models or packages", () => {
  const withKit = detectConfig("/p/work/m", { exists: (p: string) => p === "/p/work/m/kit", home: "/h" });
  assert.deepEqual(withKit.source, ["kit"]);
  assert.deepEqual(detectConfig("/p/work/m", { exists: () => false, home: "/h" }).source, ["."]);
});

test("doctor flags a configured command, or the script it runs, that kills servers by name", async () => {
  const dir = tmp("ws-");
  fs.writeFileSync(path.join(dir, "bench_fast.py"), "subprocess.run(['bash', '-c', 'ps -eo pid,comm | awk \\'$2==\"loom-serve\"{print $1}\\' | xargs -r kill'])\n");
  const cfg = resolveConfig({ workspace: dir, skillsDir: dir, venv: dir, source: ["kit"], commands: { build: "true", perf: "python3 {workspace}/bench_fast.py {pkg}", gate: "pkill -x llama-server; true" } }, { cwd: dir });
  const w = doctorWorld();
  const text = formatDoctor(await runDoctor(cfg, { pi: "/usr/bin/pi", root: ROOT, run: w.run, probe: w.probe }));
  assert.match(text, /commands\.perf: kills servers by name/);
  assert.match(text, /commands\.gate: kills servers by name/);
  assert.doesNotMatch(text, /commands\.build: kills/);
});

test("doctor fails a command whose script does not exist, but not one that runs from the frozen {src} copy", async () => {
  const dir = tmp("ws-");
  const cfg = resolveConfig({ workspace: dir, skillsDir: dir, venv: dir, source: ["kit"], commands: { build: "python3 {src}/kit/build.py {pkg}", perf: "true", gate: "bash {workspace}/prof/gate_dev.sh {pkg}" } }, { cwd: dir });
  const w = doctorWorld();
  const checks = await runDoctor(cfg, { pi: "/usr/bin/pi", root: ROOT, run: w.run, probe: w.probe });
  const text = formatDoctor(checks);
  assert.match(text, /\[FAIL\] commands\.gate: runs .*prof\/gate_dev\.sh, which does not exist/);
  assert.doesNotMatch(text, /commands\.build: runs/);
});

test("the SDK version is found in both venv layouts (Linux lib/pythonX.Y, Windows Lib)", async () => {
  const { sdkVersion } = await import("../lib/conditions.ts");
  const lin = tmp("venv-");
  fs.mkdirSync(path.join(lin, "lib", "python3.12", "site-packages", "hrx_loom-0.2.0.dist-info"), { recursive: true });
  assert.equal(sdkVersion(lin), "0.2.0");
  const win = tmp("venv-");
  fs.mkdirSync(path.join(win, "Lib", "site-packages", "hrx_loom-0.2.0.dist-info"), { recursive: true });
  assert.equal(sdkVersion(win), "0.2.0");
});

test("launch: the agent's pi gets the workspace's configured venv first (LOOM_VENV, PATH prepended to the inherited one)", () => {
  const files: Record<string, string> = { "/w/loom-distro.json": JSON.stringify({ venv: "~/loom/.venv03" }) };
  const p = plan(parseArgs([]), { PATH: "/usr/bin" }, "/w", { exists: (x: string) => x === "/usr/bin/pi" || x in files || x === "/h/loom/.venv03", home: "/h", read: (f: string) => files[f] });
  assert.equal(p.env.LOOM_VENV, "/h/loom/.venv03");
  assert.equal(p.env.PATH, "/h/loom/.venv03/bin:/usr/bin");
});

test("every start turns a global pi-cached-compaction off in the workspace, keeping the project's other settings", () => {
  const ws = tmp("ws-");
  const agentDir = tmp("agent-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: "." }));
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-cached-compaction@0.2.0", "npm:pi-todo-lite@0.3.0"] }));
  fs.mkdirSync(path.join(ws, ".pi"));
  // A lane's own settings, written without the pin (qwen38dual, 2026-12-03).
  fs.writeFileSync(path.join(ws, ".pi", "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 40000 } }));
  const r = spawnSync(`${ROOT}/bin/loom-pi`, [ws], { cwd: ws, encoding: "utf-8", env: { ...process.env, LOOM_PI_BIN: "/bin/true", PI_CODING_AGENT_DIR: agentDir } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /pi-cached-compaction@0\.2\.0 was on in this workspace/);
  const s = JSON.parse(fs.readFileSync(path.join(ws, ".pi", "settings.json"), "utf-8"));
  assert.deepEqual(s.packages, [{ source: "npm:pi-cached-compaction@0.2.0", extensions: ["!**"] }]);
  assert.equal(s.compaction.keepRecentTokens, 40000);
  const again = spawnSync(`${ROOT}/bin/loom-pi`, [ws], { cwd: ws, encoding: "utf-8", env: { ...process.env, LOOM_PI_BIN: "/bin/true", PI_CODING_AGENT_DIR: agentDir } });
  assert.doesNotMatch(again.stderr, /was on in this workspace/, "pinned: nothing to do");
});

test("launch: the agent's scratch is the workspace's .loom-distro/tmp (deletable there), unless TMPDIR is set", () => {
  const exists = (p: string) => p === "/w/loom-distro.json" || p === "/usr/bin/pi";
  const p = plan({ ...parseArgs(["/w"]) }, { PATH: "/usr/bin" }, "/", { exists, read: () => "{}" });
  assert.equal(p.env.TMPDIR, "/w/.loom-distro/tmp");
  const q = plan({ ...parseArgs(["/w"]) }, { PATH: "/usr/bin", TMPDIR: "/scratch" }, "/", { exists, read: () => "{}" });
  assert.equal(q.env.TMPDIR, undefined, "the user's own TMPDIR is inherited as it is");
});
