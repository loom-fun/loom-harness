// The headless driver against a fake pi: result contract, continuation, idle
// give-up, output-limit handling, deadline. Real child processes, no model.
//
//   node --test test/driver.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { buildTaskPrompt, continuePrompt, parseResult, runPiSession, runTask } from "../lib/driver.ts";
import { tmp } from "./helpers.ts";

const FAKE = new URL("./fixtures/fake-pi.mjs", import.meta.url).pathname;

function run(plan: unknown[], extra: Record<string, unknown> = {}) {
  const dir = tmp("drv-");
  const args = path.join(dir, "args.log");
  const opts = {
    cmd: process.execPath,
    cwd: dir,
    env: { FAKE_PI_PLAN: JSON.stringify(plan), FAKE_PI_COUNTER: path.join(dir, "n"), FAKE_PI_ARGS: args },
    baseArgs: [FAKE, "--mode", "json"],
    prompt: "do the thing",
    ...extra,
  };
  const invocations = () => (fs.existsSync(args) ? fs.readFileSync(args, "utf-8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  return { opts, invocations };
}

test("the result line is parsed from the end of a message", () => {
  assert.deepEqual(parseResult('done\nLOOM_RESULT {"status":"ok","summary":"x"}'), { status: "ok", summary: "x" });
  assert.equal(parseResult("no result here"), undefined);
  assert.equal(parseResult("LOOM_RESULT {broken"), undefined);
});

test("the task prompt carries the orientation, the task and the result contract", () => {
  const p = buildTaskPrompt("optimize decode", "## State\nchampion: r7");
  assert.ok(p.indexOf("champion: r7") < p.indexOf("# Task"));
  assert.match(p, /optimize decode/);
  assert.match(p, /LOOM_RESULT \{/);
  assert.match(p, /do not ask questions/);
});

test("a session that finishes with a result is done in one run", async () => {
  const t = run([{ tools: 3, text: 'all good\nLOOM_RESULT {"status":"ok","summary":"kept r8","champion":"t4"}' }]);
  const r = await runTask(t.opts);
  assert.equal(r.status, "ok");
  assert.equal(r.result!.champion, "t4");
  assert.equal(r.sessions, 1);
  assert.equal(r.toolCalls, 3);
  assert.equal(r.outputTokens, 100);
  assert.equal(t.invocations().length, 1);
  assert.ok(!t.invocations()[0].includes("--continue"));
  assert.equal(t.invocations()[0].at(-1), "do the thing");
});

test("a session that stops without the result line is continued in place", async () => {
  const t = run([{ tools: 2, text: "thinking about it" }, { tools: 1, text: 'LOOM_RESULT {"status":"ok","summary":"s"}' }]);
  const r = await runTask(t.opts);
  assert.equal(r.status, "ok");
  assert.equal(r.sessions, 2);
  const inv = t.invocations();
  assert.ok(inv[1].includes("--continue"));
  assert.match(inv[1].at(-1), /You stopped without the LOOM_RESULT line/);
});

test("an output-limit stop gets the 'think briefly, then act' prompt", async () => {
  const t = run([{ tools: 4, text: "", stop: "length" }, { tools: 1, text: 'LOOM_RESULT {"status":"ok"}' }]);
  await runTask(t.opts);
  assert.match(t.invocations()[1].at(-1), /hit the output limit/);
});

test("a session that keeps working between silent stops is not cut off", async () => {
  const plan = [...Array(6).fill({ tools: 2, text: "still going" }), { tools: 1, text: 'LOOM_RESULT {"status":"ok"}' }];
  const r = await runTask(run(plan, { maxIdleContinues: 2 }).opts);
  assert.equal(r.status, "ok");
  assert.equal(r.sessions, 7);
});

test("continuations where the agent did nothing give up after the limit", async () => {
  const t = run([{ tools: 0, text: "hmm" }]);
  const r = await runTask({ ...t.opts, maxIdleContinues: 3 });
  assert.equal(r.status, "no-result");
  assert.equal(r.sessions, 3);
});

test("a failed or stopped result is reported as such", async () => {
  assert.equal((await runTask(run([{ tools: 1, text: 'LOOM_RESULT {"status":"failed","summary":"gate fails"}' }]).opts)).status, "failed");
  assert.equal((await runTask(run([{ tools: 1, text: 'LOOM_RESULT {"status":"stopped"}' }]).opts)).status, "stopped");
});

test("the deadline kills a hung session and reports a timeout", async () => {
  const t = run([{ hang: true }]);
  const r = await runTask({ ...t.opts, deadlineMs: 400 });
  assert.equal(r.status, "timeout");
});

test("pi is run with stdin closed, so it cannot wait for input", async () => {
  const dir = tmp("drv-");
  const script = path.join(dir, "probe.mjs");
  fs.writeFileSync(script, `process.stdin.on("end", () => { console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"stdin ended"}],usage:{output:1}}})); });\nprocess.stdin.resume();\n`);
  const r = await runPiSession({ cmd: process.execPath, args: [script], cwd: dir, env: {}, timeoutMs: 5000 });
  assert.equal(r.finalText, "stdin ended");
  assert.equal(r.timedOut, false);
});

test("continuePrompt differs only by why it stopped", () => {
  assert.match(continuePrompt("length"), /output limit/);
  assert.match(continuePrompt("stop"), /without the LOOM_RESULT/);
});
