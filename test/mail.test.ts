// Mail between agents (lib/mail.ts, extensions/mail.ts, loom-pi mail): immutable messages, recipient receipts
// (posted, delivered, read), delivery into a pi session without touching its editor, the Neon inbox route.
//
//   node --test test/mail.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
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
    assert.deepEqual(sent.map((s) => [s.type, s.as]), [["loom-mail", "steer"], ["loom-mail", "followUp"]]);
    assert.match(sent[0].content, /^Mail from harness \(urgent\) \[.*\]: dev release ready/);
    await fire("turn_end");
    assert.equal(sent.length, 2, "delivered once");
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
