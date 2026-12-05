// lib/herdrstate.ts and extensions/herdr.ts: pi's OSC 7501 output becomes herdr pane.report_agent calls.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as net from "node:net";
import * as path from "node:path";
import { test } from "node:test";
import { HerdrReporter, herdrState, parseProgramStatus } from "../lib/herdrstate.ts";
import { plan, parseArgs } from "../scripts/launch.mjs";
import { tmp } from "./helpers.ts";

const osc = (pairs: string, st = "\x1b\\") => `\x1b]7501;${pairs}${st}`;
const b64 = (s: string) => Buffer.from(s).toString("base64");

test("parse: every report in a chunk, either terminator, base64 messages and kinds; the support query is skipped", () => {
  const chunk = `frame${osc("?")}${osc(`state=working:app=pi:msg=${b64("my session")}`)}text${osc(`state=blocked:app=pi:kind=question:msg=${b64("Trust project folder?")}`, "\x07")}`;
  assert.deepEqual(parseProgramStatus(chunk), [
    { state: "working", message: "my session" },
    { state: "blocked", kind: "question", message: "Trust project folder?" },
  ]);
  assert.deepEqual(parseProgramStatus("no sequences here"), []);
});

test("herdr states: working and blocked stay, done and error become idle, clear releases; only blocked and error keep messages", () => {
  assert.deepEqual(herdrState({ state: "working", message: "session" }), { state: "working" });
  assert.deepEqual(herdrState({ state: "blocked", message: "Trust?" }), { state: "blocked", message: "Trust?" });
  assert.deepEqual(herdrState({ state: "done", message: "session" }), { state: "idle" });
  assert.deepEqual(herdrState({ state: "error", message: "429 rate limit" }), { state: "idle", message: "429 rate limit" });
  assert.equal(herdrState({ state: "clear" }), "release");
});

test("reporter: one report at a time, only the latest waits, repeats dropped, seq rises, failures ignored", async () => {
  const sent: Array<{ method: string; params: any }> = [];
  let release: () => void = () => {};
  let first = true;
  const send = async (method: string, params: any) => {
    sent.push({ method, params });
    if (first) {
      first = false;
      await new Promise<void>((r) => (release = r));
      throw new Error("herdr down");
    }
  };
  const r = new HerdrReporter("w1:p1", send, { source: "custom:t", agent: "pi" }, () => 100);
  r.report({ state: "working" });
  while (!sent.length) await new Promise((res) => setImmediate(res)); // the first send is in flight
  r.report({ state: "blocked", message: "a" });
  r.report({ state: "idle" }); // replaces the blocked one while the first send is in flight
  release();
  await r.idle();
  r.report({ state: "done" }); // idle again: dropped
  r.report({ state: "clear" });
  await r.idle();
  assert.deepEqual(sent.map((s) => [s.method, s.params.state, s.params.seq]), [
    ["pane.report_agent", "working", 100],
    ["pane.report_agent", "idle", 101],
    ["pane.release_agent", undefined, 102],
  ]);
  assert.deepEqual(sent[0].params, { pane_id: "w1:p1", source: "custom:t", agent: "pi", seq: 100, state: "working" });
});

test("loom-pi sets PI_PROGRAM_STATUS=1 inside herdr only, and never over an explicit value", () => {
  const opts = { exists: (x: string) => x === "/usr/bin/pi", home: "/h" };
  assert.equal(plan(parseArgs([]), { PATH: "/usr/bin", HERDR_ENV: "1" }, "/w", opts).env.PI_PROGRAM_STATUS, "1");
  assert.equal(plan(parseArgs([]), { PATH: "/usr/bin" }, "/w", opts).env.PI_PROGRAM_STATUS, undefined);
  assert.equal(plan(parseArgs([]), { PATH: "/usr/bin", HERDR_ENV: "1", PI_PROGRAM_STATUS: "0" }, "/w", opts).env.PI_PROGRAM_STATUS, undefined);
});

test("extension: inside herdr, pi's own OSC 7501 writes reach herdr and still reach the terminal; outside herdr nothing is sent", async () => {
  const socket = path.join(tmp("herdr-"), "h.sock");
  const got: any[] = [];
  const server = net.createServer((c) => {
    let buf = "";
    c.on("data", (d) => {
      buf += d;
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const req = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        got.push(req);
        c.write(`${JSON.stringify({ id: req.id, result: { type: "ok" } })}\n`);
      }
    });
  });
  await new Promise<void>((r) => server.listen(socket, r));
  const child = new URL("./fixtures/herdr-ext-child.ts", import.meta.url).pathname;
  const out = `ui${osc(`state=blocked:app=pi:kind=question:msg=${b64("Trust project folder?")}`)}`;
  const run = (env: Record<string, string>) =>
    new Promise<string>((resolve, reject) =>
      execFile(process.execPath, ["--disable-warning=ExperimentalWarning", child, out], { env: { PATH: process.env.PATH ?? "", ...env } }, (e, stdout) => (e ? reject(e) : resolve(stdout))),
    );
  try {
    const stdout = await run({ HERDR_ENV: "1", HERDR_PANE_ID: "w2:p3", HERDR_SOCKET_PATH: socket });
    assert.equal(stdout, out, "pi's output still reaches the terminal unchanged");
    assert.deepEqual(got.map((g) => [g.method, g.params.pane_id, g.params.state, g.params.message]), [
      ["pane.report_agent", "w2:p3", "blocked", "Trust project folder?"],
      ["pane.release_agent", "w2:p3", undefined, undefined],
    ]);
    got.length = 0;
    await run({ HERDR_PANE_ID: "w2:p3", HERDR_SOCKET_PATH: socket });
    assert.deepEqual(got, [], "not in herdr (no HERDR_ENV): nothing sent");
  } finally {
    server.close();
  }
});
