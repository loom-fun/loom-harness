// The trace store: events, content-addressed artifacts, redaction, pruning, the
// pi recorder, and compatibility with what the Python importer writes.
//
//   node --test test/trace.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { Trace, redact } from "../lib/trace.ts";
import { createRecorder } from "../lib/trace-pi.ts";
import { tmp } from "./helpers.ts";

const at = (iso: string) => () => new Date(iso);
const newTrace = (iso = "2026-11-22T10:00:00Z") => new Trace(path.join(tmp(), "trace"), { session: "s1", now: at(iso) });

test("secrets are redacted in events and artifacts before anything is written", () => {
  const t = newTrace();
  t.emit("user_input", { preview: "export HF_TOKEN=hf_abcdefghijklmnopqrstuvwxyz0123 and Bearer abcdefghijklmnopqrstuvwx" });
  const ref = t.artifact("log", "password=hunter2hunter2 key sk-abcdefghijklmnopqrstu");
  const ev = JSON.stringify(t.events());
  assert.ok(!ev.includes("hf_abcdef") && !ev.includes("abcdefghijklmnopqrstuvwx"));
  const stored = t.readArtifact(ref.sha)!;
  assert.ok(!stored.includes("hunter2") && !stored.includes("sk-abcdef"));
  assert.match(redact("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----"), /REDACTED PRIVATE KEY/);
});

test("events carry the schema version, session and increasing seq, and rotate by day", () => {
  const t = newTrace("2026-11-22T23:59:59Z");
  t.emit("a");
  t.emit("b");
  const evs = t.events();
  assert.deepEqual(evs.map((e) => [e.v, e.session, e.seq, e.type]), [[1, "s1", 0, "a"], [1, "s1", 1, "b"]]);
  const t2 = new Trace(t.dir, { session: "s2", now: at("2026-11-23T00:00:01Z") });
  t2.emit("c");
  assert.deepEqual(fs.readdirSync(t.dir).filter((f) => f.startsWith("events-")), ["events-2026-11-22.jsonl", "events-2026-11-23.jsonl"]);
  assert.equal(t.events({ session: "s2" }).length, 1);
  assert.equal(t.events({ type: ["a", "c"] }).length, 2);
});

test("identical artifacts are stored once; large ones keep head and tail", () => {
  const t = newTrace();
  const a = t.artifact("x", "same text");
  const b = t.artifact("y", "same text");
  assert.equal(a.sha, b.sha);
  const big = "H".repeat(2_000_000) + "M".repeat(4_000_000) + "T".repeat(2_000_000);
  const ref = t.artifact("big", big);
  assert.equal(ref.truncated, true);
  assert.equal(ref.bytes, big.length);
  const back = t.readArtifact(ref.sha)!;
  assert.ok(back.startsWith("HHH") && back.endsWith("TTT") && back.includes("bytes omitted"));
  assert.ok(back.length < 4.2 * 1024 * 1024);
});

test("spill keeps short text inline and stores long text as an artifact", () => {
  const t = newTrace();
  assert.equal(t.spill("n", "short").artifact, undefined);
  const s = t.spill("n", "x".repeat(5000), 100);
  assert.equal(s.preview.length, 100);
  assert.equal(t.readArtifact(s.artifact!.sha)!.length, 5000);
});

test("a torn final line does not break reading", () => {
  const t = newTrace();
  t.emit("ok");
  fs.appendFileSync(path.join(t.dir, "events-2026-11-22.jsonl"), '{"v":1,"type":"torn"');
  assert.equal(t.events().length, 1);
});

test("prune removes old event files and only the artifacts nothing references", () => {
  const dir = path.join(tmp(), "trace");
  const old = new Trace(dir, { session: "s", now: at("2026-10-01T00:00:00Z") });
  const oldRef = old.artifact("o", "old");
  old.emit("e", { artifact: oldRef });
  const cur = new Trace(dir, { session: "s", now: at("2026-11-22T00:00:00Z") });
  const keepRef = cur.artifact("k", "keep");
  cur.emit("e", { artifact: keepRef });
  const r = cur.prune(30);
  assert.deepEqual(r, { eventFiles: 1, artifacts: 1 });
  assert.equal(cur.readArtifact(oldRef.sha), undefined);
  assert.equal(cur.readArtifact(keepRef.sha), "keep");
});

test("the recorder turns pi events into turn, tool_call and tool_result events", () => {
  const t = newTrace();
  const r = createRecorder(t);
  r.sessionStart({ reason: "startup" }, { cwd: "/w", model: { provider: "gw", id: "neon" }, thinkingLevel: "xhigh", sessionManager: { getSessionFile: () => "/s.jsonl" } });
  r.input({ text: "go" });
  r.turnEnd({
    turnIndex: 0,
    message: {
      provider: "gw",
      model: "neon",
      stopReason: "toolUse",
      durationMs: 5000,
      usage: { input: 100, output: 400, cacheRead: 900, cost: { total: 0.5 } },
      content: [
        { type: "thinking", thinking: "abc" },
        { type: "toolCall", id: "t1", name: "edit", arguments: { path: "a.py", edits: [{ oldText: "x", newText: "y".repeat(3000) }] } },
      ],
    },
  });
  r.toolCall({ toolCallId: "t1", toolName: "edit", input: { path: "a.py", edits: [{ oldText: "x", newText: "y".repeat(3000) }] } });
  r.toolEnd({ toolCallId: "t1", toolName: "edit", isError: true, durationMs: 4, result: { content: [{ type: "text", text: "Could not find edits[0]" }] } });
  r.compact({ reason: "threshold", compactionEntry: { tokensBefore: 700000, summary: "S".repeat(100) } });
  r.shutdown();
  const by = Object.fromEntries(t.events().map((e) => [e.type, e]));
  assert.equal(by.turn.ctxTokens, 1000);
  assert.equal((by.turn.chars as any).thinking, 3);
  assert.ok((by.turn.chars as any).args > 3000);
  assert.equal(by.tool_call.name, "edit");
  assert.ok(by.tool_call.artifact, "long arguments are stored in full");
  assert.equal(by.tool_result.isError, true);
  assert.equal(by.compaction.tokensBefore, 700000);
  assert.deepEqual([by.session_end.turns, by.session_end.toolCalls, by.session_end.toolErrors, by.session_end.compactions], [1, 1, 1, 1]);
});

test("a recorder fed garbage records a trace_error instead of throwing", () => {
  const t = newTrace();
  const r = createRecorder(t);
  assert.doesNotThrow(() => r.turnEnd(undefined));
  assert.doesNotThrow(() => r.toolEnd({ result: 5 }));
});

test("the Python importer writes events and artifacts the TypeScript reader understands", () => {
  const dir = path.join(tmp(), "trace");
  const script = new URL("../tools/trace.py", import.meta.url).pathname;
  const fixture = new URL("./fixtures/mini-session.jsonl", import.meta.url).pathname;
  execFileSync("python3", ["-I", script, "--dir", dir, "import", fixture]);
  const t = new Trace(dir, { session: "reader" });
  const evs = t.events({ session: "sess-mini" });
  const types = evs.map((e) => e.type);
  assert.deepEqual(types.filter((x) => x === "turn").length, 2);
  assert.ok(types.includes("compaction") && types.includes("tool_result") && types.includes("session_end"));
  assert.ok(!JSON.stringify(evs).includes("hf_abcdefghijklmnopqrstuvwxyz0123"), "imported secrets are redacted");
  const comp = evs.find((e) => e.type === "compaction")!;
  assert.equal(t.readArtifact((comp.summary as any).sha), "## Goal\nstuff");
  // importing again is a no-op
  assert.match(execFileSync("python3", ["-I", script, "--dir", dir, "import", fixture]).toString(), /already imported/);
  // and the summary command reads what the importer wrote
  const out = execFileSync("python3", ["-I", script, "--dir", dir, "summary"]).toString();
  assert.match(out, /turns 2 /);
  assert.match(out, /bash: 1 calls, 1 over 1 min/);
});
