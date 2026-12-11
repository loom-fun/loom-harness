// lib/mux.ts against a fake herdr server on a Unix socket: what is sent, in what order, and what is refused.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { test } from "node:test";
import { herdrCall, herdrSocket, isHerdrPaneId, isTmuxTarget, paneStatus, ping, pingAgent, readPane } from "../lib/mux.ts";
import { tmp } from "./helpers.ts";

const RULE = "─".repeat(20);
const screen = (draft: string) => `output\n${RULE}\n❯ ${draft}\n${RULE}\n  status line\n`;

/** A herdr server that answers from `answers` (method -> result, or {error}) and records every request. */
async function fakeHerdr(answers: Record<string, any>) {
  const socket = path.join(tmp("herdr-"), "h.sock");
  const calls: Array<{ method: string; params: any }> = [];
  const server = net.createServer((c) => {
    let buf = "";
    c.on("data", (d) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const req = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        calls.push({ method: req.method, params: req.params });
        const a = answers[req.method];
        c.write(`${JSON.stringify(a?.error ? { id: req.id, error: a.error } : { id: req.id, result: a ?? { type: "ok" } })}\n`);
      }
    });
  });
  await new Promise<void>((r) => server.listen(socket, r));
  return { socket, calls, close: () => new Promise((r) => server.close(r)) };
}

const idle = (draft = "") => ({
  "pane.get": { type: "pane_info", pane: { pane_id: "w1:p2", agent_status: "idle" } },
  "pane.read": { type: "pane_read", read: { pane_id: "w1:p2", text: screen(draft) } },
});

test("targets: %N is tmux, anything else herdr; the socket resolves as herdr does", () => {
  assert.ok(isTmuxTarget("%6"));
  assert.ok(!isTmuxTarget("w1:p2") && !isTmuxTarget("devtest"));
  assert.equal(herdrSocket({ HERDR_SOCKET_PATH: "/s.sock", HERDR_SESSION: "x", HOME: "/h" }), "/s.sock");
  assert.equal(herdrSocket({ HERDR_SESSION: "loom", HOME: "/h" }), "/h/.config/herdr/sessions/loom/herdr.sock");
  assert.equal(herdrSocket({ XDG_CONFIG_HOME: "/x", HOME: "/h" }), "/x/herdr/herdr.sock");
  assert.equal(herdrSocket({ HOME: "/h" }), "/h/.config/herdr/herdr.sock");
});

test("herdr pane ids count on past nine in letters (w5:pA): an id, never looked up as a name", async () => {
  for (const id of ["w1:p2", "w5:pA", "w12:p1f", "wA:pB"]) assert.ok(isHerdrPaneId(id), id);
  for (const t of ["%6", "w5", "kernels", "w5:tA", "w5:p", "w5:pA:x"]) assert.ok(!isHerdrPaneId(t), t);
  const h = await fakeHerdr({ ...idle(), "agent.list": { type: "agent_list", agents: [] } });
  try {
    assert.equal(await ping("w5:pA", "hi", { socket: h.socket, enterDelayMs: 0 }), undefined);
    assert.ok(!h.calls.some((c) => c.method === "agent.list"), "not resolved as a name");
    assert.equal(h.calls.find((c) => c.method === "pane.send_text")!.params.pane_id, "w5:pA");
  } finally {
    await h.close();
  }
});

test("herdr: an empty input box gets the text, then Enter", async () => {
  const h = await fakeHerdr(idle());
  try {
    assert.equal(await ping("w1:p2", "New dev release abc", { socket: h.socket, enterDelayMs: 0 }), undefined);
    assert.deepEqual(h.calls.map((c) => c.method), ["pane.get", "pane.read", "pane.send_text", "pane.send_keys"]);
    assert.deepEqual(h.calls[2].params, { pane_id: "w1:p2", text: "New dev release abc" });
    assert.deepEqual(h.calls[3].params, { pane_id: "w1:p2", keys: ["enter"] });
  } finally {
    await h.close();
  }
});

test("herdr: a draft, a missing input box or a blocked agent is never typed into", async () => {
  const draft = await fakeHerdr(idle("half a sentence"));
  const nobox = await fakeHerdr({ ...idle(), "pane.read": { type: "pane_read", read: { text: "$ " } } });
  const blocked = await fakeHerdr({ ...idle(), "pane.get": { type: "pane_info", pane: { agent_status: "blocked" } } });
  const dialog = await fakeHerdr({ ...idle(), "pane.read": { type: "pane_read", read: { text: `${RULE}\n Trust project folder?\n ↑↓ navigate  enter select\n${RULE}\n` } } });
  try {
    assert.match((await ping("w1:p2", "x", { socket: draft.socket, enterDelayMs: 0 }))!, /has a draft \(half a sentence\)/);
    assert.match((await ping("w1:p2", "x", { socket: nobox.socket, enterDelayMs: 0 }))!, /no input box found/);
    assert.match((await ping("w1:p2", "x", { socket: blocked.socket, enterDelayMs: 0 }))!, /blocked on a decision/);
    assert.match((await ping("w1:p2", "x", { socket: dialog.socket, enterDelayMs: 0 }))!, /blocked on a decision/);
    for (const h of [draft, nobox, blocked, dialog]) assert.ok(!h.calls.some((c) => c.method.startsWith("pane.send")), "nothing sent");
  } finally {
    await Promise.all([draft.close(), nobox.close(), blocked.close(), dialog.close()]);
  }
});

test("herdr: an agent mid-turn (no input box while it works) is busy, not an error; a blocked one still is", async () => {
  const working = `output\n── ⠼ Working… 12s ──\n`;
  const busy = await fakeHerdr({ ...idle(), "pane.read": { type: "pane_read", read: { text: working } } });
  const herdrSays = await fakeHerdr({ "pane.get": { type: "pane_info", pane: { agent_status: "working" } }, "pane.read": { type: "pane_read", read: { text: "output\n" } } });
  const blocked = await fakeHerdr({ "pane.get": { type: "pane_info", pane: { agent_status: "blocked" } }, "pane.read": { type: "pane_read", read: { text: working } } });
  try {
    const r = await pingAgent("w1:p2", "x", { socket: busy.socket, enterDelayMs: 0 });
    assert.equal(r.sent, false);
    assert.equal(r.busy, true);
    assert.equal(r.error, undefined);
    assert.match(r.note!, /w1:p2 is mid-turn.*loom-pi tell/);
    assert.equal((await pingAgent("w1:p2", "x", { socket: herdrSays.socket, enterDelayMs: 0 })).busy, true, "herdr's working state, no box on screen");
    assert.match((await ping("w1:p2", "x", { socket: busy.socket, enterDelayMs: 0 }))!, /mid-turn/, "ping (release pings) still reports it was not typed");
    const b = await pingAgent("w1:p2", "x", { socket: blocked.socket, enterDelayMs: 0 });
    assert.ok(!b.busy && /blocked on a decision/.test(b.error!));
    for (const h of [busy, herdrSays, blocked]) assert.ok(!h.calls.some((c) => c.method.startsWith("pane.send")), "nothing sent");
  } finally {
    await Promise.all([busy.close(), herdrSays.close(), blocked.close()]);
  }
});

test("herdr: a name (else a kind) resolves to its pane; an unknown or ambiguous one, a herdr error and no server come back as strings", async () => {
  const agents = [{ agent: "claude", name: "devtest", pane_id: "w1:p2" }, { agent: "pi", name: "neon", pane_id: "w1:p1" }, { agent: "pi", pane_id: "w1:p3" }, { agent: "codex", pane_id: "w1:p4" }];
  const h = await fakeHerdr({ ...idle(), "agent.list": { type: "agent_list", agents } });
  const err = await fakeHerdr({ "pane.get": { error: { code: "pane_not_found", message: "pane w1:p2 not found" } } });
  try {
    assert.equal(await ping("devtest", "hi", { socket: h.socket, enterDelayMs: 0 }), undefined);
    assert.equal(h.calls.find((c) => c.method === "pane.send_text")!.params.pane_id, "w1:p2");
    assert.equal(await ping("nobody", "hi", { socket: h.socket, enterDelayMs: 0 }), "herdr: no agent named nobody");
    assert.equal(await ping("pi", "hi", { socket: h.socket, enterDelayMs: 0 }), "herdr: several agents named pi");
    assert.equal(await ping("codex", "hi", { socket: h.socket, enterDelayMs: 0 }), undefined);
    assert.equal(h.calls.filter((c) => c.method === "pane.send_text").at(-1)!.params.pane_id, "w1:p4");
    assert.equal(await ping("w1:p2", "hi", { socket: err.socket, enterDelayMs: 0 }), "herdr pane.get: pane_not_found: pane w1:p2 not found");
    assert.match((await ping("w1:p2", "hi", { socket: path.join(tmp("herdr-"), "none.sock"), enterDelayMs: 0 }))!, /^herdr pane\.get: .*ENOENT/);
  } finally {
    await Promise.all([h.close(), err.close()]);
  }
});

test("herdrCall times out on a server that never answers", async () => {
  const socket = path.join(tmp("herdr-"), "mute.sock");
  const server = net.createServer(() => {});
  await new Promise<void>((r) => server.listen(socket, r));
  try {
    await assert.rejects(herdrCall("ping", {}, socket, 50), /herdr ping: no answer in 50 ms/);
  } finally {
    server.close();
  }
});

test("herdr paneStatus: the agent's name and herdr's state, and the input box; readPane returns the last lines", async () => {
  const h = await fakeHerdr({
    "agent.list": { type: "agent_list", agents: [{ agent: "claude", name: "devtest", pane_id: "w1:p2", agent_status: "working" }] },
    "pane.read": { type: "pane_read", read: { text: screen("") } },
  });
  try {
    assert.deepEqual(await paneStatus("devtest", { socket: h.socket }), { pane: "w1:p2", agent: "devtest", state: "working", draft: "" });
    assert.deepEqual(await paneStatus("w1:p2", { socket: h.socket }), { pane: "w1:p2", agent: "devtest", state: "working", draft: "" });
    assert.equal(await readPane("w1:p2", 2, { socket: h.socket }), `${RULE}\n  status line`);
  } finally {
    await h.close();
  }
  // herdr 0.9.5 said idle while pi showed Working… (pilot): the screen wins, and a working screen has no draft.
  const lag = await fakeHerdr({
    "agent.list": { type: "agent_list", agents: [{ agent: "pi", name: "scratch", pane_id: "w1:p1", agent_status: "idle" }] },
    "pane.read": { type: "pane_read", read: { text: `${RULE}\nReply with one word.\n── ⠼ Working… 0s ──\n${RULE}\n` } },
  });
  try {
    assert.deepEqual(await paneStatus("scratch", { socket: lag.socket }), { pane: "w1:p1", agent: "scratch", state: "working" });
  } finally {
    await lag.close();
  }
  const bare = await fakeHerdr({ "agent.list": { type: "agent_list", agents: [] }, "pane.get": { type: "pane_info", pane: { agent_status: "unknown" } }, "pane.read": { type: "pane_read", read: { text: "$ " } } });
  try {
    assert.deepEqual(await paneStatus("w3:p1", { socket: bare.socket }), { pane: "w3:p1", state: "unknown", draft: undefined });
  } finally {
    await bare.close();
  }
});

test("tmux paneStatus: the pane title is the agent; a busy screen is working, an input box idle, a shell unknown", async () => {
  // A fixture dir, not tmp(): /tmp may be noexec, and then the real tmux would answer. %99999 fails there if it ever does.
  const shot = path.join(tmp("faketmux-"), "screen");
  const saved = { ...process.env };
  Object.assign(process.env, { PATH: `${new URL("./fixtures/tmux", import.meta.url).pathname}:${saved.PATH}`, FAKE_TMUX_SCREEN: shot, FAKE_TMUX_TITLE: "π - dual-bench" });
  try {
    fs.writeFileSync(shot, `${screen("")}\n⠋ Working...\n`);
    assert.deepEqual(await paneStatus("%99999"), { pane: "%99999", agent: "π - dual-bench", state: "working" });
    fs.writeFileSync(shot, screen("half"));
    assert.deepEqual(await paneStatus("%99999"), { pane: "%99999", agent: "π - dual-bench", state: "idle", draft: "half" });
    fs.writeFileSync(shot, "user@box:~$ ");
    assert.equal((await paneStatus("%99999")).state, "unknown");
    assert.equal(await readPane("%99999"), "user@box:~$ ");
    fs.writeFileSync(shot, `${RULE}\n Trust project folder?\n → Trust\n\n ↑↓ navigate  enter select  escape/ctrl+c cancel\n${RULE}\n`);
    assert.equal((await paneStatus("%99999")).state, "blocked");
    assert.match((await ping("%99999", "x"))!, /blocked on a decision/);
  } finally {
    process.env.PATH = saved.PATH;
    delete process.env.FAKE_TMUX_SCREEN;
    delete process.env.FAKE_TMUX_TITLE;
  }
});
