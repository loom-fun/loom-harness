// Never park (lib/neverpark.ts, extensions/supervise.ts): a lane with nothing queued, running or awaited takes its
// next goal (backlog, hot spot, re-measure) before raising idle. Files and a fake pi only; no model, no GPU.
//
//   node --test test/neverpark.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import supervise from "../extensions/supervise.ts";
import { resolveConfig } from "../lib/config.ts";
import { readEvents } from "../lib/events.ts";
import { Ledger } from "../lib/ledger.ts";
import { claimBacklog, doneLine, nextGoal, peekBacklog, readBacklog } from "../lib/neverpark.ts";
import { updateState } from "../lib/state.ts";
import { items } from "../lib/workqueue.ts";
import { tmp } from "./helpers.ts";

function lane(root: string, name: string, config: Record<string, unknown> = {}) {
  const ws = path.join(root, name);
  fs.mkdirSync(ws, { recursive: true });
  const full = { workspace: ".", supervise: { keepFed: false, ...((config.supervise as object) ?? {}) }, ...Object.fromEntries(Object.entries(config).filter(([k]) => k !== "supervise")) };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(full));
  const handlers: Record<string, Function[]> = {};
  const tools: Record<string, any> = {};
  const sent: Array<{ type: string; content: string }> = [];
  const pi: any = { on: (e: string, fn: Function) => (handlers[e] ??= []).push(fn), registerTool: (t: any) => (tools[t.name] = t), registerCommand: () => undefined, sendMessage: (m: any) => sent.push({ type: m.customType, content: m.content }), sendUserMessage: () => undefined };
  supervise(pi);
  const ctx: any = { cwd: ws, isIdle: () => true, hasPendingMessages: () => false };
  const fire = async (e: string, ev: any = {}) => {
    for (const fn of handlers[e] ?? []) await fn(ev, ctx);
  };
  const end = async (text: string) => {
    await fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] }] });
    await fire("agent_settled", {});
  };
  const cfg = resolveConfig(full, { cwd: ws });
  return { ws, cfg, tools, sent, fire, end, events: () => readEvents(cfg.stateDir).map((e) => e.type) };
}

/** A champion with a profile whose hottest family is attention (bandwidth unknown: half its share counts). */
function profiled(cfg: ReturnType<typeof resolveConfig>) {
  updateState(cfg.stateDir, (s) => {
    s.champion = { label: "t7", hash: "h", metrics: { dec_tps: 46 }, ts: "x" };
  });
  new Ledger(cfg.ledgerPath).append({ kind: "variant", label: "t7", verdict: "better", profileFamilies: [{ name: "MoE experts", sharePct: 20, bwPct: 95, kernels: ["g_moe"] }, { name: "attention", sharePct: 40, kernels: ["g_attn"] }] });
}

test("readBacklog: open list lines, not checked ones; @lane says who takes it", () => {
  const f = path.join(tmp("bl-"), "BACKLOG.md");
  fs.writeFileSync(f, "# Backlog\n\n- [x] port the drafter\n- [ ] profile q4 decode at 32k\n* @kernels fuse the MoE gate\nsome prose\n- re-run gate #55\n");
  assert.deepEqual(readBacklog(f).map((x) => [x.text, x.for]), [["profile q4 decode at 32k", undefined], ["fuse the MoE gate", "kernels"], ["re-run gate #55", undefined]]);
  assert.equal(peekBacklog(f, ["system"])!.text, "profile q4 decode at 32k");
  const first = readBacklog(f)[0];
  assert.equal(claimBacklog(f, first, "/w/system"), true);
  assert.equal(claimBacklog(f, first, "/w/kernels"), false, "one lane per item");
  assert.equal(peekBacklog(f, ["system"])!.text, "re-run gate #55", "an item for another lane is skipped");
  assert.equal(peekBacklog(f, ["kernels"])!.text, "fuse the MoE gate");
  assert.equal(readBacklog(path.join(tmp("bl-"), "none.md")).length, 0);
});

test("an end with nothing to do takes the next backlog item into the queue instead of idling; two lanes never take the same item", async () => {
  const root = tmp("proj-");
  fs.writeFileSync(path.join(root, "BACKLOG.md"), "- profile q4 decode at 32k\n- re-run gate #55\n");
  const a = lane(root, "system", { supervise: { neverPark: { backlogFile: "../BACKLOG.md" } } });
  const b = lane(root, "kernels", { supervise: { neverPark: { backlogFile: "../BACKLOG.md" } } });
  await a.fire("session_start");
  await b.fire("session_start");
  await a.end("All done. Standing by.");
  await b.end("Standing by for the next assignment.");
  assert.deepEqual(a.events(), [], "no idle: it has a goal");
  assert.match(a.sent[0].content, /took the next item of the project backlog .*BACKLOG\.md\) into your queue: q1 profile q4 decode at 32k\nCall loom_queue start first/);
  assert.deepEqual(items(a.cfg.stateDir).map((x) => [x.title, x.status]), [["profile q4 decode at 32k", "open"]]);
  assert.match(b.sent[0].content, /q1 re-run gate #55/);
  // The backlog is used up: the next end with nothing queued raises idle.
  const c = lane(root, "native", { supervise: { neverPark: { backlogFile: "../BACKLOG.md" } } });
  await c.fire("session_start");
  await c.end("Nothing to do.");
  assert.deepEqual(c.events(), ["idle"]);
  assert.equal(c.sent.length, 0);
});

test("with no backlog: the top hot spot once per champion, then idle; a goal that changed nothing is not followed by another", async () => {
  const h = lane(tmp("proj-"), "dual-bench");
  profiled(h.cfg);
  await h.fire("session_start");
  await h.end("Standing by.");
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].content, /^Nothing is queued\. The latest profile's top hot spot is attention \(40% of decode GPU time, bandwidth use unknown \(half counted\); up to \+25% dec_tps\)\./);
  assert.deepEqual(h.events(), []);
  // It looked and changed nothing: idle, saying so.
  await h.fire("agent_start");
  await h.end("Looked at attention; nothing to try.");
  assert.deepEqual(h.events(), ["idle"]);
  assert.match(readEvents(h.cfg.stateDir)[0].text, /^the harness's last goal changed nothing; /);
  // Progress since (a note): still nothing new to pull, the hot spot was already pulled for t7.
  await h.fire("tool_execution_start", { toolCallId: "n", toolName: "loom_note", args: {} });
  await h.fire("tool_execution_end", { toolCallId: "n", toolName: "loom_note" });
  await h.end("Noted.");
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.events(), ["idle", "idle"]);
});

test("remeasure (off by default) comes after the hot spot; neverPark off leaves idle as before", () => {
  const ws = tmp("np-");
  const on = resolveConfig({ workspace: ".", commands: { perf: "perf.sh {pkg}" }, supervise: { neverPark: { remeasure: true } } }, { cwd: ws });
  profiled(on);
  const ledger = new Ledger(on.ledgerPath);
  const g1 = nextGoal(on, ledger, { names: ["x"], pulled: [] })!;
  assert.equal(g1.source, "hotspot");
  const g2 = nextGoal(on, ledger, { names: ["x"], pulled: [g1.key] })!;
  assert.equal(g2.source, "remeasure");
  assert.match(g2.message, /Re-measure the champion t7 on held-out runs/);
  assert.equal(nextGoal(on, ledger, { names: ["x"], pulled: [g1.key, g2.key] }), undefined);
  const def = resolveConfig({ workspace: ".", commands: { perf: "perf.sh {pkg}" } }, { cwd: ws });
  assert.equal(def.supervise.neverPark.remeasure, false);
  assert.equal(nextGoal(def, ledger, { names: ["x"], pulled: [g1.key] }), undefined);
});

test("neverPark off: an end with nothing to do raises idle, as before", async () => {
  const root = tmp("proj-");
  fs.writeFileSync(path.join(root, "dual-x-BACKLOG.md"), "- something\n");
  const h = lane(root, "dual-x", { supervise: { neverPark: { enabled: false, backlogFile: "../dual-x-BACKLOG.md" } } });
  await h.fire("session_start");
  await h.end("Standing by.");
  assert.deepEqual(h.events(), ["idle"]);
  assert.equal(h.sent.length, 0);
});

test("Done when: a DONE line raises queue-empty with its summary once, and the lane is not given more goals", async () => {
  const root = tmp("proj-");
  fs.writeFileSync(path.join(root, "BACKLOG.md"), "- profile q4 decode at 32k\n");
  const h = lane(root, "qsa", { supervise: { doneWhen: "q4 decode reaches 120 tok/s", neverPark: { backlogFile: "../BACKLOG.md" } } });
  await h.fire("session_start");
  await h.end("Measured t9: 121.4 tok/s.\nDONE: q4 decode at 121.4 tok/s with t9 (commit abc123)");
  assert.deepEqual(h.events(), ["queue-empty"]);
  assert.equal(readEvents(h.cfg.stateDir)[0].text, "done when met (q4 decode reaches 120 tok/s): q4 decode at 121.4 tok/s with t9 (commit abc123)");
  assert.equal(h.sent.length, 0, "no backlog item for a lane that is done");
  await h.fire("agent_start");
  await h.end("DONE: still done");
  assert.deepEqual(h.events(), ["queue-empty"], "raised once");
  assert.equal(doneLine("**DONE:** reached it"), "reached it");
  assert.equal(doneLine("not done yet"), undefined);
});

test("the goal message carries the lane's Done when", async () => {
  const root = tmp("proj-");
  fs.writeFileSync(path.join(root, "BACKLOG.md"), "- sweep MOE_R\n");
  const h = lane(root, "qsb", { supervise: { doneWhen: "the MoE kernels are at 90% of bandwidth", neverPark: { backlogFile: "../BACKLOG.md" } } });
  await h.fire("session_start");
  await h.end("Standing by.");
  assert.match(h.sent[0].content, /This lane is done when: the MoE kernels are at 90% of bandwidth\. If that is met now, end your turn with a line "DONE: <one-line summary>" instead\.$/);
});
