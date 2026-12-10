// Mail between agents (lib/mail.ts, extensions/mail.ts, loom-pi mail): immutable messages, recipient receipts
// (posted, delivered, read), delivery into a pi session without touching its editor, the Neon inbox route.
//
//   node --test test/mail.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { take } from "../lib/inbox.ts";
import { ack, inbox, markDelivered, myRole, send, status } from "../lib/mail.ts";
import { tmp } from "./helpers.ts";

test("send, inbox, delivered and read receipts; mail to an inbox role goes to its workspace inbox", () => {
  const root = tmp("mail-");
  const m = send({ from: "harness", to: "supervisor", text: "t99 kept", urgent: true }, root);
  assert.equal(status(m.id, root).state, "posted");
  assert.deepEqual(inbox("supervisor", { undelivered: true }, root).map((x) => x.id), [m.id]);
  markDelivered("supervisor", m.id, root);
  assert.equal(status(m.id, root).state, "delivered");
  assert.equal(inbox("supervisor", { undelivered: true }, root).length, 0);
  ack("supervisor", m.id, root);
  assert.equal(status(m.id, root).state, "read");
  assert.throws(() => send({ from: "harness", to: "x", text: "  " }, root));
  // neon: its workspace inbox, the path loom-pi tell uses (urgent: now, else with its next wake-up).
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(root, "roles.json"), JSON.stringify({ neon: { workspace: ws } }));
  const n = send({ from: "supervisor", to: "neon", text: "submit t101 first" }, root);
  assert.equal(status(n.id, root).state, "delivered");
  send({ from: "supervisor", to: "neon", text: "stop the bench", urgent: true }, root);
  assert.deepEqual(take(path.join(ws, ".loom-distro"), ["wake"]).map((x) => x.text), ["submit t101 first"]);
  assert.deepEqual(take(path.join(ws, ".loom-distro"), ["now"]).map((x) => x.text), ["stop the bench"]);
});

test("the extension delivers a role's mail as a message (urgent: steer), once, never through the editor; no role or print mode: nothing", async () => {
  const root = tmp("mail-");
  process.env.LOOM_MAIL_ROOT = root;
  const sent: Array<{ type: string; as: string; content: string }> = [];
  const handlers: Record<string, Function[]> = {};
  const editor: string[] = [];
  const pi: any = {
    on: (e: string, f: Function) => (handlers[e] ??= []).push(f),
    sendMessage: (m: any, o: any) => sent.push({ type: m.customType, as: o.deliverAs, content: m.content }),
    sendUserMessage: (t: string) => editor.push(t),
    registerTool() {},
  };
  (await import("../extensions/mail.ts")).default(pi);
  const fire = async (e: string, ctx: any = {}) => {
    for (const f of handlers[e] ?? []) await f({}, ctx);
  };
  try {
    send({ from: "harness", to: "devtest", text: "dev release ready", urgent: true }, root);
    send({ from: "harness", to: "devtest", text: "fyi" }, root);
    process.env.LOOM_MAIL_ROLE = "devtest";
    await fire("session_start", { mode: "print" });
    assert.equal(sent.length, 0, "a one-shot session is not the role's session");
    process.env.PI_SUBAGENT_DEPTH = "1";
    await fire("session_start", { mode: "tui" });
    assert.equal(sent.length, 0, "a subagent of the role's session is not the role's session");
    delete process.env.PI_SUBAGENT_DEPTH;
    await fire("session_start", { mode: "tui" });
    assert.deepEqual(sent.map((s) => [s.type, s.as]), [["loom-mail", "steer"]], "both in one message: one turn, not two");
    assert.match(sent[0].content, /^2 messages:\n\nMail from harness \(urgent\) \[.*\]: dev release ready/);
    assert.match(sent[0].content, /: fyi\n/);
    assert.doesNotMatch(sent[0].content, /acknowledge|mail ack/, "delivery marks it read; no ack turn");
    assert.equal(inbox("devtest", { unread: true }, root).length, 0);
    await fire("turn_end");
    assert.equal(sent.length, 1, "delivered once");
    assert.deepEqual(editor, [], "never through the editor");
  } finally {
    await fire("session_shutdown");
    delete process.env.LOOM_MAIL_ROLE;
    delete process.env.LOOM_MAIL_ROOT;
  }
});

test("loom-pi mail: send, inbox, status, ack from the command line", () => {
  const root = tmp("mail-");
  const env = { ...process.env, LOOM_MAIL_ROOT: root, LOOM_MAIL_ROLE: "harness" };
  const run = (...a: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("../scripts/launch.mjs", import.meta.url).pathname, "mail", ...a], { encoding: "utf-8", env });
  const s = run("send", "supervisor", "--urgent", "card", "ready");
  assert.equal(s.status, 0, s.stderr);
  const id = s.stdout.match(/^sent (\S+) to supervisor \(urgent\)/)![1];
  assert.match(run("inbox", "supervisor").stdout, new RegExp(`${id} from harness \\(urgent\\): card ready`));
  assert.match(run("status", id).stdout, /posted \(to supervisor\)/);
  assert.equal(run("ack", id, "supervisor").status, 0);
  assert.match(run("status", id).stdout, /read/);
  assert.notEqual(run("send", "supervisor").status, 0, "no text: refused");
});

test("a session's role: LOOM_MAIL_ROLE, else its tmux or herdr pane in roles.json", () => {
  const root = tmp("mail-");
  fs.writeFileSync(path.join(root, "roles.json"), JSON.stringify({ neon: { workspace: "/w" }, panes: { "%59": "harness", "%57": "devtest", "w1:p2": "supervisor" } }));
  assert.equal(myRole(root, { TMUX_PANE: "%59" }), "harness");
  assert.equal(myRole(root, { TMUX_PANE: "%99" }), undefined);
  assert.equal(myRole(root, { LOOM_MAIL_ROLE: "x", TMUX_PANE: "%59" }), "x");
  assert.equal(myRole(root, { HERDR_PANE_ID: "w1:p2" }), "supervisor");
  assert.equal(myRole(root, { HERDR_PANE_ID: "w9:p9" }), undefined);
});

test("a post goes to each addressee as mail (all: every known role but the sender), is capped, and logged once", async () => {
  const { post, posts, formatPost, inbox: inboxOf, POST_MAX_CHARS } = await import("../lib/mail.ts");
  const root = tmp("mail-");
  send({ from: "x", to: "kernels", text: "hello" }, root);
  send({ from: "x", to: "system", text: "hello" }, root);
  const e = post({ from: "kernels", to: ["all"], kind: "result", text: "Gate #63 B1-Fused: +2.1% decode, 48/48 0-ULP; merged as 7847491" }, root);
  assert.deepEqual(e.to, ["system"], "every role with a mailbox but the sender (x only sent)");
  assert.match(inboxOf("system", {}, root).at(-1)!.text, /^\[result\] Gate #63/);
  assert.throws(() => post({ from: "kernels", to: ["system"], kind: "fact", text: "x".repeat(POST_MAX_CHARS + 1) }, root), /at most 1500 characters.*put the detail in a file/);
  assert.throws(() => post({ from: "kernels", to: ["all"], kind: "fact", text: "x" }, tmp("mail-")), /nobody to post to/);
  const log = posts(root, { role: "system" });
  assert.equal(log.length, 1);
  assert.match(formatPost(log[0]), /\[result\] kernels -> system: Gate #63/);
});

test("non-urgent mail waits while the role's agent is idle waiting on a job; urgent mail and a running agent do not", async () => {
  const root = tmp("mail-");
  const ws = tmp("mailws-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: "." }));
  fs.mkdirSync(path.join(ws, ".loom-distro", "jobs"), { recursive: true });
  fs.writeFileSync(path.join(ws, ".loom-distro", "jobs", "bench.meta"), JSON.stringify({ name: "bench", cmd: "x", cwd: ws, pid: process.pid, startedAt: new Date().toISOString() }));
  process.env.LOOM_MAIL_ROOT = root;
  process.env.LOOM_MAIL_ROLE = "kernels";
  const sent: Array<{ as: string; content: string }> = [];
  const handlers: Record<string, Function[]> = {};
  const tools: Record<string, any> = {};
  const pi: any = { on: (e: string, f: Function) => (handlers[e] ??= []).push(f), sendMessage: (m: any, o: any) => sent.push({ as: o.deliverAs, content: m.content }), registerTool: (t: any) => (tools[t.name] = t) };
  (await import("../extensions/mail.ts")).default(pi);
  const ctx: any = { mode: "tui", cwd: ws, idle: true, isIdle: () => ctx.idle, hasPendingMessages: () => false };
  try {
    send({ from: "system", to: "kernels", text: "[fact] the R9700 link is Gen3 x4" }, root);
    send({ from: "system", to: "kernels", text: "stop the bench: HALT incoming", urgent: true }, root);
    for (const f of handlers.session_start ?? []) await f({}, ctx);
    assert.deepEqual(sent.map((s) => s.as), ["steer"], "urgent at once, and the fact rides on its turn");
    assert.match(sent[0].content, /Gen3 x4/);
    // Idle waiting on a job: a fact waits; running: it is steered into the current run (no extra turn).
    send({ from: "system", to: "kernels", text: "[fact] rig3 is free" }, root);
    for (const f of handlers.turn_end ?? []) await f({}, ctx);
    assert.equal(sent.length, 1, "idle on a job: held");
    ctx.idle = false;
    for (const f of handlers.turn_end ?? []) await f({}, ctx);
    assert.deepEqual(sent.map((s) => s.as), ["steer", "steer"], "the agent is running: steered into the run");
    // Blocked on a lane (loom_block): other lanes' facts wait, the awaited lane's mail wakes it.
    fs.rmSync(path.join(ws, ".loom-distro", "jobs", "bench.meta"));
    fs.writeFileSync(path.join(ws, ".loom-distro", "blocked.json"), JSON.stringify({ on: "lane", from: "native", text: "needs native's gate", since: new Date().toISOString() }));
    ctx.idle = true;
    send({ from: "system", to: "kernels", text: "[fact] old news" }, root, new Date(Date.now() - 5 * 60_000));
    for (const f of handlers.turn_end ?? []) await f({}, ctx);
    assert.equal(sent.length, 2, "blocked: a fact from another lane waits");
    send({ from: "native", to: "kernels", text: "[result] gate passed" }, root);
    for (const f of handlers.turn_end ?? []) await f({}, ctx);
    assert.deepEqual(sent.map((s) => s.as), ["steer", "steer", "followUp"], "the awaited lane wakes it");
    assert.match(sent[2].content, /^2 messages:.*old news.*gate passed/s);
    // Idle, waiting on nothing: a burst is held until the oldest is a minute old, then goes as one.
    fs.rmSync(path.join(ws, ".loom-distro", "blocked.json"));
    send({ from: "system", to: "kernels", text: "[fact] a" }, root);
    send({ from: "native", to: "kernels", text: "[fact] b" }, root);
    for (const f of handlers.turn_end ?? []) await f({}, ctx);
    assert.equal(sent.length, 3, "a fresh burst waits to coalesce");
    send({ from: "system", to: "kernels", text: "[fact] c" }, root, new Date(Date.now() - 61_000));
    for (const f of handlers.turn_end ?? []) await f({}, ctx);
    assert.match(sent[3].content, /^3 messages:/);
    (await import("../lib/mail.ts")).register("system", root);
    const r = await tools.loom_post.execute("1", { to: ["system"], kind: "request", text: "rebase on main@06eb69c before gate #64" }, undefined, undefined, ctx);
    assert.match(r.content[0].text, /posted to system/);
  } finally {
    for (const f of handlers.session_shutdown ?? []) await f({}, {});
    delete process.env.LOOM_MAIL_ROLE;
    delete process.env.LOOM_MAIL_ROOT;
  }
});

test("mail is per project: a post to all stays in the sender's project, another project's role is refused, overseer is not", async () => {
  const { mailRoot, post, register } = await import("../lib/mail.ts");
  assert.equal(mailRoot({ HOME: "/h", LOOM_MAIL_PROJECT: "ds41dual" }), path.join(os.homedir(), ".cache", "loom-mail", "projects", "ds41dual"));
  assert.equal(mailRoot({ LOOM_MAIL_ROOT: "/r", LOOM_MAIL_PROJECT: "ds41dual" }), "/r");
  assert.equal(mailRoot({}), path.join(os.homedir(), ".cache", "loom-mail"));
  const qwen4 = tmp("mail-");
  const ds41 = tmp("mail-");
  for (const r of ["qwen4", "qwen4-pfx"]) register(r, qwen4);
  for (const r of ["ds-port", "ds-perf"]) register(r, ds41);
  assert.deepEqual(post({ from: "qwen4-pfx", to: ["all"], kind: "fact", text: "RELEASING win-rig-03" }, qwen4).to, ["qwen4"]);
  assert.deepEqual(inbox("ds-port", {}, ds41), []);
  assert.throws(() => post({ from: "ds-perf", to: ["ds-port", "qwen4"], kind: "request", text: "x" }, ds41), /no role qwen4 here.*through your overseer/);
  assert.equal(inbox("ds-port", {}, ds41).length, 0, "a refused post sends nothing");
  assert.deepEqual(post({ from: "ds-perf", to: ["overseer"], kind: "blocker", text: "dualrig down" }, ds41).to, ["overseer"]);
});

test("a session from before LOOM_MAIL_PROJECT takes its herdr workspace as its project; a relaunched one waits until herdr sees it", async () => {
  const home = tmp("home-");
  const socket = path.join(tmp("herdr-"), "h.sock");
  const answers: Record<string, any> = {
    "agent.list": { agents: [{ name: "ds-perf", pane_id: "w8:p8", workspace_id: "w8" }] },
    "workspace.list": { workspaces: [{ workspace_id: "w5", label: "qwen4" }, { workspace_id: "w8", label: "ds41dual" }] },
  };
  const server = net.createServer((c) =>
    c.on("data", (d) => {
      const req = JSON.parse(d.toString().split("\n")[0]);
      c.write(`${JSON.stringify({ id: req.id, result: answers[req.method] })}\n`);
    }),
  );
  await new Promise<void>((r) => server.listen(socket, r));
  const saved = { ...process.env };
  Object.assign(process.env, { HOME: home, HERDR_ENV: "1", HERDR_SOCKET_PATH: socket, LOOM_MAIL_ROLE: "ds-perf" });
  delete process.env.LOOM_MAIL_ROOT;
  delete process.env.LOOM_MAIL_PROJECT;
  const handlers: Record<string, Function[]> = {};
  const sent: Array<{ content: string }> = [];
  const pi: any = { on: (e: string, f: Function) => (handlers[e] ??= []).push(f), sendMessage: (m: any) => sent.push(m), registerTool: () => {} };
  (await import("../extensions/mail.ts")).default(pi);
  const ctx = { mode: "tui", cwd: home, isIdle: () => false, hasPendingMessages: () => false };
  try {
    for (const f of handlers.session_start ?? []) await f({}, ctx);
    assert.equal(process.env.LOOM_MAIL_PROJECT, "ds41dual");
    assert.ok(fs.existsSync(path.join(home, ".cache", "loom-mail", "projects", "ds41dual", "ds-perf", "mail")), "registered in its project");
    for (const f of handlers.session_shutdown ?? []) await f({}, {});
    // Relaunched: herdr has not seen the agent yet, then sees it unnamed in its pane. Mail waits meanwhile, and the
    // shared root (another project's posts) is never read.
    delete process.env.LOOM_MAIL_PROJECT;
    process.env.HERDR_PANE_ID = "w8:p8";
    answers["agent.list"] = { agents: [] };
    send({ from: "qwen4-pfx", to: "ds-perf", text: "[fact] win-rig-05 is free" }, path.join(home, ".cache", "loom-mail"));
    send({ from: "ds-port", to: "ds-perf", text: "[result] gate passed" }, path.join(home, ".cache", "loom-mail", "projects", "ds41dual"));
    for (const f of handlers.session_start ?? []) await f({}, ctx);
    for (const f of handlers.turn_end ?? []) await f({}, ctx);
    assert.deepEqual(sent, [], "no project yet: nothing delivered");
    answers["agent.list"] = { agents: [{ agent: "pi", pane_id: "w8:p8", workspace_id: "w8" }] };
    for (const f of handlers.turn_end ?? []) await f({}, ctx);
    assert.equal(process.env.LOOM_MAIL_PROJECT, "ds41dual");
    assert.deepEqual(sent.map((m) => m.content.match(/\] (.*)/)?.[1].split("\n")[0]), ["gate passed"]);
  } finally {
    for (const f of handlers.session_shutdown ?? []) await f({}, {});
    for (const k of ["HOME", "HERDR_ENV", "HERDR_SOCKET_PATH", "HERDR_PANE_ID", "LOOM_MAIL_ROLE", "LOOM_MAIL_PROJECT"]) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    await new Promise((r) => server.close(r));
  }
});
