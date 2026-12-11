// loom-pi pane (scripts/launch.mjs doPane) end to end, against a fake herdr socket and a fake herdr CLI
// (test/fixtures/herdr). No herdr, no pi, no Claude.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { readRegistry, recordAgent } from "../lib/agents.ts";
import { fakeHerdr, tmp } from "./helpers.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const FAKE_BIN = path.join(ROOT, "test", "fixtures", "herdr");

/** Run `loom-pi pane ARGS` asynchronously (the fake socket server runs in this process). */
function pane(args: string[], env: Record<string, string>, cwd = ROOT): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "scripts", "launch.mjs"), "pane", ...args], { cwd, env: { PATH: `${FAKE_BIN}:${process.env.PATH}`, HOME: env.HOME ?? tmp("home-"), ...env } }, (e, out, err) =>
      resolve({ code: e ? ((e as any).code ?? 1) : 0, out, err }),
    );
  });
}

function setup() {
  const d = tmp("panecli-");
  const ws = path.join(d, "qwen4-lanes", "q6-hc");
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", piModel: "gw/neon", thinking: "high" }));
  const home = path.join(d, "home");
  fs.mkdirSync(home);
  const log = path.join(d, "herdr.log");
  fs.writeFileSync(log, "");
  const reg = path.join(d, "agents.json");
  return { d, ws, home, log, reg, calls: () => fs.readFileSync(log, "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
}

test("pane new: pi on the workspace's piModel and thinking, in the caller's herdr workspace, recorded for relaunch", async () => {
  const s = setup();
  const env = { HOME: s.home, LOOM_AGENTS_FILE: s.reg, FAKE_HERDR_LOG: s.log, HERDR_WORKSPACE_ID: "w5", FAKE_HERDR_WORKSPACES: JSON.stringify([{ workspace_id: "w5", label: "qwen4" }]), FAKE_HERDR_AGENTS: JSON.stringify([{ pane_id: "w1:p7" }]), PI_CODING_AGENT_DIR: path.join(s.home, ".pi") };
  const r = await pane(["new", "q6-hc", s.ws], env);
  assert.equal(r.code, 0, r.err);
  const calls = s.calls();
  const tab = calls.find((c) => c[0] === "tab" && c[1] === "create");
  assert.deepEqual(tab.slice(0, 4), ["tab", "create", "--workspace", "w5"], "the caller's workspace, not one named after the folder");
  assert.ok(tab.includes("LOOM_MAIL_PROJECT=qwen4"));
  assert.match(calls.find((c) => c[1] === "run")[3], /'--model' 'gw\/neon' '--thinking' 'high'$/);
  assert.deepEqual(calls.at(-1), ["agent", "rename", "w1:p7", "q6-hc"]);
  const [e] = readRegistry(s.reg);
  assert.deepEqual({ ...e, seenAt: undefined }, { name: "q6-hc", kind: "loom-pi", project: "qwen4", dir: s.ws, args: ["--model", "gw/neon", "--thinking", "high"], env: { LOOM_MAIL_ROLE: "q6-hc", LOOM_MAIL_PROJECT: "qwen4" }, pane: "w1:p7", seenAt: undefined });
});

test("pane new: no model anywhere is refused before herdr is touched", async () => {
  const s = setup();
  fs.writeFileSync(path.join(s.ws, "loom-distro.json"), JSON.stringify({ workspace: "." }));
  const r = await pane(["new", "q6-hc", s.ws], { HOME: s.home, LOOM_AGENTS_FILE: s.reg, FAKE_HERDR_LOG: s.log });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /no model for pi in .*q6-hc: set piModel/);
  assert.deepEqual(s.calls(), []);
  assert.deepEqual(readRegistry(s.reg), []);
});

test("pane new --kind claude: the folder is trusted for Claude first, and its session id recorded", async () => {
  const s = setup();
  fs.writeFileSync(path.join(s.home, ".claude.json"), JSON.stringify({ projects: {} }));
  const r = await pane(["new", "qwen4-overseer", s.ws, "--kind", "claude", "--herdr-workspace", "qwen4"], { HOME: s.home, LOOM_AGENTS_FILE: s.reg, FAKE_HERDR_LOG: s.log, FAKE_HERDR_WORKSPACES: JSON.stringify([{ workspace_id: "w5", label: "qwen4" }]) });
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.home, ".claude.json"), "utf-8")).projects[s.ws].hasTrustDialogAccepted, true);
  const start = s.calls().find((c) => c[0] === "agent" && c[1] === "start");
  const [e] = readRegistry(s.reg);
  assert.deepEqual(start.slice(-3), ["--", "--session-id", e.sessionId]);
  assert.deepEqual([e.kind, e.args], ["claude", []]);
  assert.ok(s.calls().find((c) => c[0] === "tab" && c[1] === "create").includes("CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000"), "the default compact window");
  assert.equal(e.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "200000");
});

test("pane new --kind claude: --compact-window and --state go into its environment and its record; config sets the default", async () => {
  const s = setup();
  fs.writeFileSync(path.join(s.home, ".claude.json"), JSON.stringify({ projects: {} }));
  const env = { HOME: s.home, LOOM_AGENTS_FILE: s.reg, FAKE_HERDR_LOG: s.log, FAKE_HERDR_WORKSPACES: JSON.stringify([{ workspace_id: "w5", label: "proj" }]) };
  const r = await pane(["new", "proj-overseer", s.ws, "--kind", "claude", "--herdr-workspace", "proj", "--compact-window", "300k", "--state", "OVERSEER_STATE.md"], env);
  assert.equal(r.code, 0, r.err);
  const tab = s.calls().find((c) => c[0] === "tab" && c[1] === "create");
  assert.ok(tab.includes("CLAUDE_CODE_AUTO_COMPACT_WINDOW=300000") && tab.includes(`LOOM_OVERSEER_STATE=${s.ws}/OVERSEER_STATE.md`), tab.join(" "));
  assert.deepEqual(readRegistry(s.reg)[0].env, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000", LOOM_OVERSEER_STATE: `${s.ws}/OVERSEER_STATE.md`, LOOM_MAIL_ROLE: "proj-overseer", LOOM_MAIL_PROJECT: "proj" });
  fs.writeFileSync(path.join(s.ws, "loom-distro.json"), JSON.stringify({ workspace: ".", claudeAgent: { autoCompactWindow: 0 } }));
  fs.writeFileSync(s.log, "");
  assert.equal((await pane(["new", "proj-two", s.ws, "--kind", "claude", "--herdr-workspace", "proj"], env)).code, 0);
  assert.ok(!s.calls().find((c) => c[0] === "tab" && c[1] === "create").some((a) => a.startsWith("CLAUDE_CODE_AUTO_COMPACT_WINDOW")), "0 in the folder's config: not set");
  assert.match((await pane(["new", "lane", s.ws, "--compact-window", "200k"], env)).err, /for --kind claude/);
});

test("pane list, keys, ping (busy), relaunch (live, adopted) and close over the socket", async () => {
  const s = setup();
  recordAgent(s.reg, { name: "kernels", kind: "loom-pi", project: "qwen4", dir: "/w/kernels", args: ["--model", "gw/neon"], env: {} });
  recordAgent(s.reg, { name: "gone", kind: "loom-pi", project: "qwen4", dir: "/w/gone", args: ["--model", "gw/neon"], env: {} });
  let agents: any[] = [
    { name: "kernels", agent: "pi", pane_id: "w5:pA", tab_id: "w5:tA", workspace_id: "w5", agent_status: "working", cwd: "/w/kernels" },
    { name: null, agent: "pi", pane_id: "w5:pB", tab_id: "w5:tB", workspace_id: "w5", agent_status: "idle", cwd: "/w/gone" },
  ];
  const h = await fakeHerdr({
    "agent.list": () => ({ agents }),
    "workspace.list": { workspaces: [{ workspace_id: "w5", label: "qwen4" }] },
    "tab.list": { tabs: [{ tab_id: "w5:tB", label: "2", pane_count: 1 }] },
    "pane.get": (p: any) => ({ pane: { pane_id: p.pane_id, tab_id: "w5:tB", agent_status: p.pane_id === "w5:pA" ? "working" : "idle" } }),
    "pane.read": { read: { text: "── ⠼ Working… 3s ──\n" } },
    "agent.rename": (p: any) => ((agents = agents.map((a) => (a.pane_id === p.target ? { ...a, name: p.name } : a))), {}),
  });
  const env = { LOOM_AGENTS_FILE: s.reg, HERDR_SOCKET_PATH: h.socket, FAKE_HERDR_LOG: s.log };
  try {
    const list = await pane(["list"], env);
    assert.equal(list.code, 0, list.err);
    assert.deepEqual(list.out.trim().split("\n").map((l) => l.split(/\s+/).slice(0, 4)), [["(unnamed)", "qwen4", "w5:pB", "idle"], ["gone", "qwen4", "-", "gone"], ["kernels", "qwen4", "w5:pA", "working"]]);
    const keys = await pane(["keys", "w5:pA", "C-c", "Escape"], env);
    assert.equal(keys.out.trim(), "w5:pA: pressed ctrl+c esc");
    const ping = await pane(["ping", "kernels", "look at the queue"], env);
    assert.equal(ping.code, 0, "busy is not an error");
    assert.match(ping.out, /kernels is mid-turn.*loom-pi tell/);
    assert.match((await pane(["relaunch", "kernels"], env)).out, /kernels: live in w5:pA, not starting another/);
    const adopt = await pane(["relaunch", "gone", "--resume"], env);
    assert.equal(adopt.code, 0, adopt.err);
    assert.match(adopt.out, /gone: its unnamed agent in w5:pB named again/);
    assert.deepEqual(h.calls.filter((c) => c.method.endsWith("rename")).map((c) => c.params), [{ target: "w5:pB", name: "gone" }, { tab_id: "w5:tB", label: "gone" }]);
    assert.deepEqual(s.calls(), [], "nothing started");
    const close = await pane(["close", "gone"], env);
    assert.match(close.out, /closed gone \(w5:pB\); gone forgotten/);
    assert.deepEqual(readRegistry(s.reg).map((e) => e.name), ["kernels"]);
    assert.match((await pane(["relaunch", "nobody"], env)).err, /nobody is not in the agent registry/);
  } finally {
    await h.close();
  }
});

test("pane restore: the caller's project's recorded agents that are not live start again on their sessions; others wait for --all", async () => {
  const s = setup();
  recordAgent(s.reg, { name: "q6-hc", kind: "loom-pi", project: "qwen4", dir: s.ws, args: ["--model", "gw/neon"], env: {} });
  recordAgent(s.reg, { name: "qwen4-overseer", kind: "claude", project: "qwen4", dir: s.ws, args: [], env: {}, sessionId: "s-7" });
  recordAgent(s.reg, { name: "ds-perf", kind: "loom-pi", project: "ds41dual", dir: s.ws, args: ["--model", "gw/neon"], env: {} });
  const h = await fakeHerdr({ "agent.list": { agents: [] }, "workspace.list": { workspaces: [{ workspace_id: "w5", label: "qwen4" }] }, "tab.list": { tabs: [] } });
  const env = { HOME: s.home, LOOM_AGENTS_FILE: s.reg, HERDR_SOCKET_PATH: h.socket, FAKE_HERDR_LOG: s.log, HERDR_WORKSPACE_ID: "w5", FAKE_HERDR_WORKSPACES: JSON.stringify([{ workspace_id: "w5", label: "qwen4" }]), FAKE_HERDR_AGENTS: JSON.stringify([{ pane_id: "w1:p7" }]), PI_CODING_AGENT_DIR: path.join(s.home, ".pi") };
  try {
    const r = await pane(["restore"], env);
    assert.equal(r.code, 0, r.err);
    const calls = s.calls();
    assert.match(calls.find((c) => c[1] === "run")[3], /'--model' 'gw\/neon' '--continue'$/);
    assert.deepEqual(calls.find((c) => c[1] === "start").slice(-3), ["--", "--resume", "s-7"]);
    assert.ok(calls.some((c) => c.includes("LOOM_MAIL_ROLE=qwen4-overseer") && c.includes("CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000")), "an overseer recorded without a compact window gets the default");
    assert.ok(!calls.some((c) => c.includes("LOOM_MAIL_ROLE=ds-perf")), "another project: not without --all");
    assert.match((await pane(["restore"], { ...env, HERDR_WORKSPACE_ID: "" })).err, /not in a herdr workspace; say --all/);
  } finally {
    await h.close();
  }
});

test("pane rename carries the record to the new name; close of a recorded agent that is gone only forgets it", async () => {
  const s = setup();
  recordAgent(s.reg, { name: "native", kind: "loom-pi", project: "qwen38dual", dir: "/w/native", args: ["--model", "gw/neon"], env: { LOOM_MAIL_ROLE: "native" }, pane: "w1:p9" });
  recordAgent(s.reg, { name: "ghost", kind: "loom-pi", project: "qwen38dual", dir: "/w/ghost", args: [], env: {}, pane: "w1:p2" });
  const h = await fakeHerdr({ "agent.list": { agents: [{ name: "native", agent: "pi", pane_id: "w1:p2", tab_id: "w1:t2", workspace_id: "w1" }] }, "workspace.list": { workspaces: [] }, "tab.list": { tabs: [] }, "pane.get": { pane: { tab_id: "w1:t2" } } });
  const env = { LOOM_AGENTS_FILE: s.reg, HERDR_SOCKET_PATH: h.socket, FAKE_HERDR_LOG: s.log };
  try {
    const r = await pane(["rename", "native", "native2"], env);
    assert.match(r.out, /w1:p2 is native2 \(was native; its mail role stays native until it is relaunched\)/);
    assert.deepEqual(readRegistry(s.reg).map((e) => [e.name, e.dir]), [["ghost", "/w/ghost"], ["native2", "/w/native"]], "the gone agent's stale pane id is not mistaken for it");
    assert.match((await pane(["close", "ghost"], env)).out, /ghost: not live; forgotten/);
    assert.ok(!h.calls.some((c) => c.method === "pane.close"));
    assert.deepEqual(readRegistry(s.reg).map((e) => e.name), ["native2"]);
  } finally {
    await h.close();
  }
});
