// Lane-to-lane waits (lib/lanewait.ts, loom_block on lane with an artifact): the artifact's landing wakes the waiter,
// and a block suggests independent work for the wait. Files, an injected git check and a fake pi; no herdr, no network.
//
//   node --test test/lanewait.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mock, test } from "node:test";
import supervise from "../extensions/supervise.ts";
import { resolveConfig } from "../lib/config.ts";
import { landed, laneWorkspace, parseArtifact, places } from "../lib/lanewait.ts";
import { addItem } from "../lib/workqueue.ts";
import { tmp } from "./helpers.ts";

function lane(root: string, name: string, config: Record<string, unknown> = {}) {
  const ws = path.join(root, name);
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", ...config }));
  return resolveConfig({ workspace: ".", ...config }, { cwd: ws });
}

const endJob = (stateDir: string, name: string, at: number, code = 0) => {
  const dir = path.join(stateDir, "jobs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.meta`), JSON.stringify({ name, cmd: "x", cwd: "/", pid: 999999999, startedAt: new Date(at - 60_000).toISOString() }));
  fs.writeFileSync(path.join(dir, `${name}.exit`), `${code}\n`);
  fs.utimesSync(path.join(dir, `${name}.exit`), at / 1000, at / 1000);
};

test("parseArtifact: prefixed forms, else a hex string is a commit, a path or glob a file, anything else a job", () => {
  assert.deepEqual(parseArtifact("job:gate-63"), { kind: "job", ref: "gate-63" });
  assert.deepEqual(parseArtifact("commit: 9167235"), { kind: "commit", ref: "9167235" });
  assert.deepEqual(parseArtifact("a1b2c3d4e5"), { kind: "commit", ref: "a1b2c3d4e5" });
  assert.deepEqual(parseArtifact("results/q6/*.json"), { kind: "file", ref: "results/q6/*.json" });
  assert.deepEqual(parseArtifact("gate.json"), { kind: "file", ref: "gate.json" });
  assert.deepEqual(parseArtifact("bench"), { kind: "job", ref: "bench" });
});

test("the awaited lane is found: a track, a configured sibling, a role's inbox workspace, a lane beside this one", () => {
  const root = tmp("proj-");
  const native = lane(root, "native");
  const me = lane(root, "system", { tracks: { gfx: "../dual-gfx" } });
  assert.equal(laneWorkspace(me, "native", {}), native.workspace);
  assert.equal(laneWorkspace(me, "gfx", {}), path.join(root, "dual-gfx"));
  assert.equal(laneWorkspace(me, "neon", { neon: { workspace: "/w/neon" } }), "/w/neon");
  assert.equal(laneWorkspace(me, "nobody", {}), undefined);
  assert.deepEqual(places(me, "native", {}).map((p) => path.basename(p.workspace)), ["native", "system", "dual-gfx"], "the awaited lane first, then this workspace and its tracks");
});

test("landed: a job that ended after the block began, a commit, a file or a glob match written after it", () => {
  const root = tmp("proj-");
  const native = lane(root, "native");
  const me = lane(root, "system");
  const since = Date.parse("2026-12-10T10:00:00Z");
  const at = places(me, "native", {});
  endJob(native.stateDir, "gate-old", since - 60_000);
  assert.equal(landed(parseArtifact("job:gate-old"), since, at), undefined, "ended before the block: not what it waits for");
  endJob(native.stateDir, "gate-63", since + 60_000, 1);
  assert.equal(landed(parseArtifact("job:gate-63"), since, at), `job gate-63 in ${native.workspace} ended: failed (exit 1)`);
  assert.equal(landed(parseArtifact("commit:abc1234"), since, at, { gitHas: () => false }), undefined);
  assert.equal(landed(parseArtifact("commit:abc1234"), since, at, { gitHas: (d) => d === native.workspace }), `commit abc1234 is in ${native.workspace}`);
  fs.mkdirSync(path.join(native.workspace, "results"), { recursive: true });
  const f = path.join(native.workspace, "results", "q6.json");
  fs.writeFileSync(f, "{}");
  fs.utimesSync(f, (since - 1000) / 1000, (since - 1000) / 1000);
  assert.equal(landed(parseArtifact("results/*.json"), since, at), undefined, "an old match is not it");
  fs.utimesSync(f, (since + 1000) / 1000, (since + 1000) / 1000);
  assert.equal(landed(parseArtifact("results/*.json"), since, at), `${f} was written`);
  assert.equal(landed(parseArtifact(`file:${f}`), since, at), `${f} was written`);
});

function session(cfg: ReturnType<typeof resolveConfig>) {
  const handlers: Record<string, Function[]> = {};
  const tools: Record<string, any> = {};
  const sent: Array<{ type: string; content: string; as: string }> = [];
  const pi: any = { on: (e: string, fn: Function) => (handlers[e] ??= []).push(fn), registerTool: (t: any) => (tools[t.name] = t), registerCommand: () => undefined, sendMessage: (m: any, o: any) => sent.push({ type: m.customType, content: m.content, as: o.deliverAs }), sendUserMessage: () => undefined };
  supervise(pi);
  const ctx: any = { cwd: cfg.workspace, isIdle: () => true, hasPendingMessages: () => false };
  const fire = async (e: string, ev: any = {}) => {
    for (const fn of handlers[e] ?? []) await fn(ev, ctx);
  };
  return { tools, sent, fire, ctx };
}

async function tick(ms = 30_000) {
  mock.timers.tick(ms);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

test("loom_block on lane with an artifact: the waiter is woken when it lands, with where; the block ends", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.parse("2026-12-10T10:00:00Z") });
  try {
    const root = tmp("proj-");
    const native = lane(root, "native");
    const me = lane(root, "q6-hc", { supervise: { keepFed: false } });
    const s = session(me);
    await s.fire("session_start");
    const r = await s.tools.loom_block.execute("b", { on: "lane", from: "native", artifact: "job:gate-63", text: "re-run my sweep on native's gate-63 result" }, undefined, undefined, s.ctx);
    assert.match(r.content[0].text, /woken when native sends a message or job:gate-63 lands/);
    await tick();
    assert.equal(s.sent.length, 0, "not landed yet");
    endJob(native.stateDir, "gate-63", Date.now() + 1000);
    await tick();
    assert.deepEqual(s.sent.map((m) => [m.type, m.as]), [["loom-continue", "followUp"]]);
    assert.equal(s.sent[0].content, `What you were waiting for from native landed: job gate-63 in ${native.workspace} ended: done. You were waiting for it to: re-run my sweep on native's gate-63 result`);
    assert.ok(!fs.existsSync(path.join(me.stateDir, "blocked.json")));
    assert.ok(!fs.existsSync(path.join(me.stateDir, "blocked-last.json")), "resolved: a later block is a new one");
  } finally {
    mock.timers.reset();
  }
});

test("while blocked: the acknowledgement suggests an open queue item, else takes the next backlog item (once per block)", async () => {
  const root = tmp("proj-");
  fs.writeFileSync(path.join(root, "BACKLOG.md"), "- profile q4 decode at 32k\n- re-run gate #55\n");
  const me = lane(root, "q6-hc", { supervise: { keepFed: false, neverPark: { backlogFile: "../BACKLOG.md" } } });
  const s = session(me);
  await s.fire("session_start");
  const block = () => s.tools.loom_block.execute("b", { on: "lane", from: "native", text: "needs native's gate" }, undefined, undefined, s.ctx);
  const r1 = await block();
  assert.match(r1.content[0].text, /While you wait: the next backlog item is now in your queue as q1: profile q4 decode at 32k \(loom_queue start q1\), if it does not depend on what you wait for\./);
  const r2 = await block();
  assert.match(r2.content[0].text, /While you wait: q1 profile q4 decode at 32k is open in your queue/);
  await s.fire("agent_start");
  await block();
  const events = fs.readFileSync(path.join(me.stateDir, "events.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l).type);
  assert.deepEqual(events, ["blocked"], "the item the harness queued is not progress: a re-block is the same block");
  // An approval is a question for someone else: no suggestion.
  const other = lane(root, "q6-x", { supervise: { keepFed: false } });
  addItem(other.stateDir, "sweep MOE_R");
  const o = session(other);
  await o.fire("session_start");
  const r3 = await o.tools.loom_block.execute("a", { on: "approval", text: "merge?" }, undefined, undefined, o.ctx);
  assert.doesNotMatch(r3.content[0].text, /While you wait/);
});
