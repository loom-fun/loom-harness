// loom-pi pane new (lib/herdrlaunch.ts): a named loom-pi agent in herdr, through a fake herdr CLI. No herdr, no pi.
//
//   node --test test/herdrlaunch.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { agentArgs, claudeEnv, compactWindow, ensureClaudeTrusted, ensureTrusted, nameAgent, startInHerdr } from "../lib/herdrlaunch.ts";
import { tmp } from "./helpers.ts";

function fakeHerdr(o: { workspaces?: any[]; agents?: any[] } = {}) {
  const calls: string[][] = [];
  const agents = o.agents ?? [];
  const herdr = (args: string[]) => {
    calls.push(args);
    const k = args.slice(0, 2).join(" ");
    if (k === "agent list") return { agents };
    if (k === "workspace list") return { workspaces: o.workspaces ?? [] };
    if (k === "workspace create") return { root_pane: { pane_id: "w2:p1" }, tab: { tab_id: "w2:t1" }, workspace: { workspace_id: "w2" } };
    if (k === "tab create") return { root_pane: { pane_id: "w1:p7" } };
    return {};
  };
  return { herdr, calls, agents };
}

test("a new agent gets a tab in an existing herdr workspace, its mail role, and loom-pi on its directory", () => {
  const f = fakeHerdr({ workspaces: [{ label: "qwen38dual", workspace_id: "w1" }] });
  const r = startInHerdr({ name: "kernels", dir: "/w/q38/mains/kernels", label: "qwen38dual", loomPi: "/h/bin/loom-pi", piArgs: ["--model", "gw/neon"], herdr: f.herdr });
  assert.deepEqual(r, { pane: "w1:p7", workspace: "w1", label: "qwen38dual", created: false, named: false });
  assert.deepEqual(f.calls[2], ["tab", "create", "--workspace", "w1", "--cwd", "/w/q38/mains/kernels", "--label", "kernels", "--env", "LOOM_MAIL_ROLE=kernels", "--env", "LOOM_MAIL_PROJECT=qwen38dual", "--no-focus"]);
  assert.deepEqual(f.calls[3], ["pane", "run", "w1:p7", "'/h/bin/loom-pi' '/w/q38/mains/kernels' -- '--model' 'gw/neon'"]);
});

test("with no such herdr workspace it is created and its first tab named; a name already taken is refused", () => {
  const f = fakeHerdr();
  const r = startInHerdr({ name: "system", dir: "/w/sys", label: "qwen38dual", loomPi: "/h/bin/loom-pi", herdr: f.herdr });
  assert.deepEqual(r, { pane: "w2:p1", workspace: "w2", label: "qwen38dual", created: true, named: false });
  assert.deepEqual(f.calls.map((c) => c.slice(0, 2).join(" ")), ["agent list", "workspace list", "workspace create", "tab rename", "pane run"]);
  assert.deepEqual(f.calls[3], ["tab", "rename", "w2:t1", "system"]);
  assert.throws(() => startInHerdr({ name: "system", dir: "/w", label: "x", loomPi: "l", herdr: fakeHerdr({ agents: [{ name: "system" }] }).herdr }), /already has an agent named system/);
  assert.throws(() => startInHerdr({ name: "bad name", dir: "/w", label: "x", loomPi: "l", herdr: f.herdr }), /agent name must match/);
  assert.throws(() => startInHerdr({ name: "Kernels", dir: "/w", label: "x", loomPi: "l", herdr: f.herdr }), /\[a-z\]\[a-z0-9_-\]\{0,31\}/, "herdr takes lowercase names only");
});

test("the agent is named once herdr detects it in its pane, or the caller is told it did not appear", async () => {
  const f = fakeHerdr();
  let polls = 0;
  const herdr = (a: string[]) => (a[0] === "agent" && a[1] === "list" && ++polls === 3 && f.agents.push({ pane_id: "w1:p7" }), f.herdr(a));
  assert.equal(await nameAgent({ pane: "w1:p7", name: "kernels", herdr, sleep: async () => {} }), true);
  assert.deepEqual(f.calls.at(-1), ["agent", "rename", "w1:p7", "kernels"]);
  assert.equal(await nameAgent({ pane: "w9:p1", name: "x", herdr: fakeHerdr().herdr, timeoutMs: 30, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))) }), false);
});

test("a workspace is trusted for pi unless the user decided for it or a folder above it", () => {
  const dir = tmp("trust-");
  const file = path.join(dir, "trust.json");
  assert.equal(ensureTrusted(file, "/w/q38/mains/kernels"), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf-8")), { "/w/q38/mains/kernels": true });
  fs.writeFileSync(file, JSON.stringify({ "/home/u/Projects": true, "/srv/x": false }));
  assert.equal(ensureTrusted(file, "/home/u/Projects/loom/work/a"), false, "a trusted folder above it");
  assert.equal(ensureTrusted(file, "/srv/x/y"), false, "the user said no above it: left alone");
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf-8"))), ["/home/u/Projects", "/srv/x"]);
});

test("--kind claude: herdr starts Claude Code in the new tab and names it; the arguments go to claude", () => {
  const f = fakeHerdr({ workspaces: [{ label: "qwen4", workspace_id: "w5" }] });
  const r = startInHerdr({ name: "qwen4-overseer", dir: "/h/Projects/loom", label: "qwen4", loomPi: "/h/bin/loom-pi", kind: "claude", piArgs: ["--dangerously-skip-permissions", "Read OVERSEER.md"], herdr: f.herdr });
  assert.deepEqual(r, { pane: "w1:p7", workspace: "w5", label: "qwen4", created: false, named: true });
  assert.deepEqual(f.calls.at(-1), ["agent", "start", "qwen4-overseer", "--kind", "claude", "--pane", "w1:p7", "--timeout", "120000", "--", "--dangerously-skip-permissions", "Read OVERSEER.md"]);
  assert.ok(!f.calls.some((c) => c[0] === "pane" && c[1] === "run"), "no loom-pi");
});

test("the caller's own herdr workspace by id: its label for mail, never a new workspace; an unknown id is refused", () => {
  const f = fakeHerdr({ workspaces: [{ label: "qwen4", workspace_id: "w5" }, { label: "qwen4", workspace_id: "w9" }] });
  const r = startInHerdr({ name: "q6-hc", dir: "/w/qwen4-lanes/q6-hc", label: "qwen4-lanes", workspaceId: "w9", loomPi: "l", piArgs: ["--model", "gw/neon"], herdr: f.herdr });
  assert.deepEqual(r, { pane: "w1:p7", workspace: "w9", label: "qwen4", created: false, named: false });
  assert.deepEqual(f.calls[2].slice(0, 4), ["tab", "create", "--workspace", "w9"]);
  assert.ok(f.calls[2].includes("LOOM_MAIL_PROJECT=qwen4"));
  assert.throws(() => startInHerdr({ name: "x", dir: "/w", label: "x", workspaceId: "w42", loomPi: "l", herdr: fakeHerdr().herdr }), /no herdr workspace w42/);
});

test("pi starts on the workspace's piModel and thinking unless given; with no model it is refused, not left on pi's default", () => {
  assert.deepEqual(agentArgs({ kind: "loom-pi", dir: "/w", piModel: "gw/neon", thinking: "high" }), { args: ["--model", "gw/neon", "--thinking", "high"] });
  assert.deepEqual(agentArgs({ kind: "loom-pi", dir: "/w", piModel: "gw/neon", args: ["--thinking", "max"] }).args, ["--model", "gw/neon", "--thinking", "max"]);
  assert.deepEqual(agentArgs({ kind: "loom-pi", dir: "/w", piModel: "gw/neon", thinking: "high", args: ["--model", "gw/x"] }).args, ["--model", "gw/x", "--thinking", "high"]);
  assert.deepEqual(agentArgs({ kind: "loom-pi", dir: "/w", thinking: "high", args: ["--model=gw/x:low"] }).args, ["--model=gw/x:low"]);
  assert.deepEqual(agentArgs({ kind: "loom-pi", dir: "/w", piModel: "gw/x:low", thinking: "high" }).args, ["--model", "gw/x:low"], "a thinking suffix on the model wins");
  assert.deepEqual(agentArgs({ kind: "loom-pi", dir: "/w", piModel: "gw/neon" }).args, ["--model", "gw/neon"], "no thinking configured: pi's own");
  assert.throws(() => agentArgs({ kind: "loom-pi", dir: "/w/lane", piModel: "" }), /no model for pi in \/w\/lane: set piModel/);
  assert.throws(() => agentArgs({ kind: "loom-pi", dir: "/w", piModel: "sonnet" }), /"sonnet", not provider\/id/);
});

test("Claude starts on its own session id (relaunch --resume finds it among overseers sharing a folder) unless one is named", () => {
  assert.deepEqual(agentArgs({ kind: "claude", dir: "/h/loom", args: ["Read OVERSEER.md"], uuid: () => "u-1" }), { args: ["--session-id", "u-1", "Read OVERSEER.md"], sessionId: "u-1" });
  for (const a of [["--resume", "x"], ["--continue"], ["-c"], ["--session-id=y"]]) assert.deepEqual(agentArgs({ kind: "claude", dir: "/h", args: a, uuid: () => "u" }), { args: a });
  assert.deepEqual(agentArgs({ kind: "claude", dir: "/h", piModel: "", uuid: () => "u" }).args, ["--session-id", "u"], "no model needed");
});

test("a folder is trusted for Claude Code in ~/.claude.json unless it or a folder above is; nothing else changes", () => {
  const dir = tmp("ctrust-");
  const file = path.join(dir, ".claude.json");
  assert.equal(ensureClaudeTrusted(file, "/h/loom"), false, "no file: Claude is not set up, left alone");
  assert.ok(!fs.existsSync(file));
  fs.writeFileSync(file, JSON.stringify({ numStartups: 7, projects: { "/h/loom": { hasTrustDialogAccepted: false, lastSessionId: "s" }, "/h/Projects": { hasTrustDialogAccepted: true } } }), { mode: 0o600 });
  assert.equal(ensureClaudeTrusted(file, "/h/loom"), true, "false is Claude's default, not a refusal");
  const d = JSON.parse(fs.readFileSync(file, "utf-8"));
  assert.deepEqual(d, { numStartups: 7, projects: { "/h/loom": { hasTrustDialogAccepted: true, lastSessionId: "s" }, "/h/Projects": { hasTrustDialogAccepted: true } } });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, "its mode kept");
  assert.equal(ensureClaudeTrusted(file, "/h/loom"), false);
  assert.equal(ensureClaudeTrusted(file, "/h/Projects/loom/work/a"), false, "a trusted folder above it");
  assert.deepEqual(fs.readdirSync(dir), [".claude.json"], "no temp file left");
});

test("--kind claude: the agent's tab gets its compact window and state files in its environment", () => {
  const f = fakeHerdr({ workspaces: [{ label: "proj", workspace_id: "w5" }] });
  const env = claudeEnv({ configured: undefined, state: ["OVERSEER_STATE.md"], dir: "/h/proj" });
  assert.deepEqual(env, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000", LOOM_OVERSEER_STATE: "/h/proj/OVERSEER_STATE.md" });
  startInHerdr({ name: "proj-overseer", dir: "/h/proj", label: "proj", loomPi: "l", kind: "claude", env, herdr: f.herdr });
  const tab = f.calls.find((c) => c[0] === "tab" && c[1] === "create")!;
  assert.deepEqual(tab.filter((_, i) => tab[i - 1] === "--env"), ["LOOM_MAIL_ROLE=proj-overseer", "LOOM_MAIL_PROJECT=proj", "CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000", "LOOM_OVERSEER_STATE=/h/proj/OVERSEER_STATE.md"]);
});

test("the compact window: flag over config over 200000; k and M suffixes as Claude Code reads them; 0 or off unsets; out of range refused", () => {
  assert.deepEqual(claudeEnv({ dir: "/d" }), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000" });
  assert.deepEqual(claudeEnv({ configured: 300_000, dir: "/d" }), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000" });
  assert.deepEqual(claudeEnv({ flag: "250k", configured: 300_000, dir: "/d" }), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "250000" });
  assert.deepEqual(claudeEnv({ configured: 0, dir: "/d" }), {});
  assert.deepEqual(claudeEnv({ flag: "off", dir: "/d" }), {});
  assert.equal(compactWindow("1M"), 1_000_000);
  assert.throws(() => compactWindow("50000"), /100000 to 1000000/);
  assert.throws(() => compactWindow("2M"), /100000 to 1000000/);
  assert.throws(() => compactWindow("lots"), /a token count/);
});
