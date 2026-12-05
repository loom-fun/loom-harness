// Feature switches: a turned-off feature's hooks do not run, its tools are deactivated and refuse to execute,
// its commands say it is off; loom_note survives with compaction off.
//
//   node --test test/features.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import compaction from "../extensions/compaction.ts";
import guard from "../extensions/loom-guard.ts";
import { withFeature } from "../lib/features.ts";
import { tmp } from "./helpers.ts";

function fakePi(active: string[] = []) {
  const handlers: Record<string, Function[]> = {};
  const tools: Record<string, any> = {};
  const commands: Record<string, any> = {};
  let activeTools = [...active];
  const pi: any = {
    on: (e: string, f: Function) => (handlers[e] ??= []).push(f),
    registerTool: (t: any) => {
      tools[t.name] = t;
      activeTools.push(t.name);
    },
    registerCommand: (n: string, c: any) => (commands[n] = c),
    getActiveTools: () => [...activeTools],
    setActiveTools: (names: string[]) => (activeTools = [...names]),
    sendMessage() {},
  };
  const fire = async (e: string, ev: any, ctx: any) => {
    let r: any;
    for (const h of handlers[e] ?? []) r = (await h(ev, ctx)) ?? r;
    return r;
  };
  return { pi, tools, commands, fire, active: () => activeTools };
}

const ws = (features: Record<string, boolean>) => {
  const dir = tmp("feat-");
  fs.writeFileSync(path.join(dir, "loom-distro.json"), JSON.stringify({ features }));
  return dir;
};

test("a feature that is on behaves normally", async () => {
  const f = fakePi(["read", "bash"]);
  let ran = 0;
  const pi = withFeature("bench", f.pi);
  pi.registerTool({ name: "loom_try", execute: async () => "ok" } as any);
  pi.on("turn_end", () => ran++);
  await f.fire("session_start", {}, { cwd: ws({}) });
  await f.fire("turn_end", {}, {});
  assert.equal(ran, 1);
  assert.ok(f.active().includes("loom_try"));
  assert.equal(await f.tools.loom_try.execute(), "ok");
});

test("a feature that is off: no hooks, its tools deactivated and refusing, its commands say so", async () => {
  const f = fakePi(["read", "bash"]);
  let ran = 0;
  const pi = withFeature("bench", f.pi);
  pi.registerTool({ name: "loom_try", execute: async () => "ok" } as any);
  pi.registerCommand("budget", { handler: () => ran++ } as any);
  pi.on("turn_end", () => ran++);
  await f.fire("session_start", {}, { cwd: ws({ bench: false }) });
  await f.fire("turn_end", {}, {});
  assert.equal(ran, 0);
  assert.deepEqual(f.active(), ["read", "bash"], "only the feature's own tools are removed");
  await assert.rejects(f.tools.loom_try.execute(), /bench feature is turned off/);
  const notes: string[] = [];
  await f.commands.budget.handler("3h", { ui: { notify: (m: string) => notes.push(m) } });
  assert.equal(ran, 0);
  assert.match(notes[0], /features\.bench/);
});

test("the guard can be turned off for an ablation run", async () => {
  const f = fakePi();
  guard(f.pi);
  await f.fire("session_start", {}, { cwd: ws({ guard: false }) });
  const r = await f.fire("tool_call", { toolName: "bash", toolCallId: "1", input: { command: "hf upload org/x ./pub" } }, {});
  assert.equal(r, undefined, "nothing blocked");
});

test("with compaction off, loom_note still works and records to the ledger", async () => {
  const f = fakePi();
  compaction(f.pi);
  const dir = ws({ compaction: false });
  await f.fire("session_start", {}, { cwd: dir });
  assert.ok(f.active().includes("loom_note"));
  const r = await f.tools.loom_note.execute("1", { kind: "finding", text: "decode is bandwidth-bound" }, undefined, undefined, { cwd: dir });
  assert.match(r.content[0].text, /recorded/);
  assert.match(fs.readFileSync(path.join(dir, ".loom-distro", "experiments.jsonl"), "utf-8"), /bandwidth-bound/);
  // and the compaction policy itself is inert
  assert.equal(await f.fire("session_before_compact", { preparation: {}, branchEntries: [] }, { cwd: dir }), undefined);
});
