// The agent registry (lib/agents.ts): what pane new records, how it is reconciled with herdr, and what relaunch and
// restore do with it. Pure: a temp file and herdr views written by hand.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { type AgentEntry, type HerdrView, agentRows, forgetAgent, readRegistry, recordAgent, reconcile, registryFile, relaunchArgs, relaunchPlan } from "../lib/agents.ts";
import { tmp } from "./helpers.ts";

const entry = (o: Partial<AgentEntry> = {}): AgentEntry => ({ name: "kernels", kind: "loom-pi", project: "qwen38dual", dir: "/w/q38/kernels", args: ["--model", "gw/neon", "--thinking", "high"], env: { LOOM_MAIL_ROLE: "kernels", LOOM_MAIL_PROJECT: "qwen38dual" }, ...o });
const view = (agents: HerdrView["agents"], tabs: HerdrView["tabs"] = []): HerdrView => ({ agents, workspaces: [{ workspace_id: "w1", label: "qwen38dual" }, { workspace_id: "w5", label: "qwen4" }], tabs });
const T = new Date("2026-12-10T12:00:00Z");

test("the registry file: ~/.cache/loom-harness/agents.json unless LOOM_AGENTS_FILE; record replaces by name, forget drops", () => {
  assert.equal(registryFile({ HOME: "/h" }), "/h/.cache/loom-harness/agents.json");
  assert.equal(registryFile({ HOME: "/h", XDG_CACHE_HOME: "/c" }), "/c/loom-harness/agents.json");
  assert.equal(registryFile({ HOME: "/h", LOOM_AGENTS_FILE: "/x.json" }), "/x.json");
  const file = path.join(tmp("agents-"), "sub", "agents.json");
  assert.deepEqual(readRegistry(file), [], "no file yet");
  recordAgent(file, entry());
  recordAgent(file, entry({ name: "system", dir: "/w/q38/system" }));
  recordAgent(file, entry({ args: ["--model", "gw/other"] }));
  assert.deepEqual(readRegistry(file).map((e) => [e.name, e.args[1]]), [["kernels", "gw/other"], ["system", "gw/neon"]]);
  assert.equal(forgetAgent(file, "kernels"), true);
  assert.equal(forgetAgent(file, "kernels"), false);
  assert.deepEqual(readRegistry(file).map((e) => e.name), ["system"]);
  fs.writeFileSync(file, "not json");
  assert.deepEqual(readRegistry(file), [], "a broken file reads as empty");
});

test("reconcile takes pane, project and session from live agents; agents that are gone stay recorded", () => {
  const file = path.join(tmp("agents-"), "agents.json");
  recordAgent(file, entry({ pane: "w1:p2" }));
  recordAgent(file, entry({ name: "gone", dir: "/w/gone" }));
  const v = view([{ name: "kernels", agent: "pi", pane_id: "w5:pA", workspace_id: "w5", agent_session: { value: "s-1" } }]);
  const r = reconcile(file, v, T);
  assert.deepEqual(r.find((e) => e.name === "kernels"), { ...entry(), pane: "w5:pA", project: "qwen4", sessionId: "s-1", seenAt: T.toISOString() });
  assert.deepEqual(readRegistry(file), r, "written back");
  assert.deepEqual(r.find((e) => e.name === "gone"), entry({ name: "gone", dir: "/w/gone" }));
  fs.utimesSync(file, 0, 0);
  reconcile(file, v, T);
  assert.equal(fs.statSync(file).mtimeMs, 0, "unchanged: not rewritten");
});

test("list rows: live agents (named or not) and recorded agents that are gone; PROJECT filters", () => {
  const v = view([
    { name: "kernels", agent: "pi", pane_id: "w1:p2", workspace_id: "w1", agent_status: "working", cwd: "/w/q38/kernels" },
    { name: null, agent: "claude", pane_id: "w5:p3", workspace_id: "w5", agent_status: "idle", cwd: "/h/loom" },
  ]);
  const rows = agentRows([entry(), entry({ name: "system", dir: "/w/q38/system" })], v);
  assert.deepEqual(rows, [
    { name: "kernels", project: "qwen38dual", pane: "w1:p2", state: "working", cwd: "/w/q38/kernels", kind: "pi" },
    { name: "system", project: "qwen38dual", pane: "-", state: "gone", cwd: "/w/q38/system", kind: "pi" },
    { name: "(unnamed)", project: "qwen4", pane: "w5:p3", state: "idle", cwd: "/h/loom", kind: "claude" },
  ]);
  assert.deepEqual(agentRows([entry()], v, "qwen4").map((r) => r.pane), ["w5:p3"]);
});

test("relaunch never duplicates: live by name is left, the unnamed agent of its kind in its folder is adopted", () => {
  const e = entry();
  assert.deepEqual(relaunchPlan(e, view([{ name: "kernels", agent: "pi", pane_id: "w1:p2" }])), { action: "live", pane: "w1:p2" });
  assert.deepEqual(relaunchPlan(e, view([{ name: null, agent: "pi", pane_id: "w1:p7", cwd: "/w/q38/kernels/" }])), { action: "adopt", pane: "w1:p7" }, "after an OOM herdr restores the process, not the name");
  assert.deepEqual(relaunchPlan(e, view([{ name: null, agent: "claude", pane_id: "w1:p7", cwd: "/w/q38/kernels" }, { name: "other", agent: "pi", pane_id: "w1:p8", cwd: "/w/q38/kernels" }])), { action: "start" }, "another kind, or a named agent, is not it");
  // Overseers share a folder: the tab label (its name) picks one, else nothing is guessed.
  const o = entry({ name: "qwen4-overseer", kind: "claude", dir: "/h/loom" });
  const two = [{ name: null, agent: "claude", pane_id: "w5:p2", tab_id: "w5:t2", cwd: "/h/loom" }, { name: null, agent: "claude", pane_id: "w1:p4", tab_id: "w1:t4", cwd: "/h/loom" }];
  assert.deepEqual(relaunchPlan(o, view(two, [{ tab_id: "w5:t2", label: "qwen4-overseer" }, { tab_id: "w1:t4", label: "qwen38dual-overseer" }])), { action: "adopt", pane: "w5:p2" });
  assert.deepEqual(relaunchPlan(o, view(two, [{ tab_id: "w5:t2", label: "5" }, { tab_id: "w1:t4", label: "1" }])), { action: "ambiguous", panes: ["w5:p2", "w1:p4"] });
});

test("relaunch arguments: its own less session flags; --resume continues pi, and Claude by its session id", () => {
  assert.deepEqual(relaunchArgs(entry(), false), ["--model", "gw/neon", "--thinking", "high"]);
  assert.deepEqual(relaunchArgs(entry({ args: ["--model", "gw/neon", "--continue"] }), true), ["--model", "gw/neon", "--continue"]);
  const c = entry({ kind: "claude", args: ["--session-id", "old", "--dangerously-skip-permissions", "--resume=x"], sessionId: "s-9" });
  assert.deepEqual(relaunchArgs(c, false), ["--dangerously-skip-permissions"]);
  assert.deepEqual(relaunchArgs(c, true), ["--resume", "s-9", "--dangerously-skip-permissions"]);
  assert.deepEqual(relaunchArgs(entry({ kind: "claude", args: [] }), true), ["--continue"], "no id known");
});
