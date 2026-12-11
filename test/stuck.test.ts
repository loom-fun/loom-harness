// The stuck detector (lib/stuck.ts): repeated errors, repeated looks and block cycles, on synthetic call histories.
// Deterministic: no pi, no clock.
//
//   node --test test/stuck.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { type StuckCall, detectLoop, errorGist, stuckCall } from "../lib/stuck.ts";

const O = { errorRepeats: 3, lookRepeats: 4, blockCycles: 3, blockWindowMin: 10 };
const MIN = 60_000;
const err = (text: string) => ({ content: [{ type: "text", text }] });
const call = (tool: string, args: unknown, o: { error?: string; ts?: number } = {}): StuckCall =>
  stuckCall(tool, args, { isError: o.error !== undefined, result: o.error !== undefined ? err(o.error) : undefined, progress: ["edit", "write", "loom_try", "loom_note"].includes(tool), ts: o.ts ?? 0 });
const build = (n = 1) => call("bash", { command: "make -C build" }, { error: `make: *** [Makefile:${40 + n}] Error 2\ncc: error: no such file at pid ${1000 + n}` });

test("the same call failing with the same error 3 times in a row is a loop; numbers in the error do not tell tries apart", () => {
  assert.equal(detectLoop([build(1), build(2)], 0, O), undefined);
  const l = detectLoop([build(1), build(2), build(3)], 0, O)!;
  assert.equal(l.kind, "error");
  assert.equal(l.count, 3);
  assert.match(l.text, /^Loop: bash make -C build failed 3 times in a row with the same error \("cc: error: no such file at pid #"\)\. .*Change approach/);
  assert.equal(detectLoop([build(1), build(2), build(3), build(4)], 0, O)!.count, 4, "the loop grows");
});

test("another call, another error or a success in between breaks the run", () => {
  const other = call("bash", { command: "make -C build" }, { error: "ld: undefined reference to foo" });
  assert.equal(detectLoop([build(1), build(2), other], 0, O), undefined);
  assert.equal(detectLoop([build(1), other, build(2), build(3)], 0, O), undefined);
  assert.equal(detectLoop([build(1), build(2), call("bash", { command: "make -C build" })], 0, O), undefined, "it succeeded");
  assert.equal(detectLoop([build(1), call("bash", { command: "make -C build2" }, { error: "cc: error: no such file at pid 1" }), build(3)], 0, O), undefined);
});

test("the same look 4 times in a row with nothing else done is a loop; job_status waits are not looks", () => {
  const tail = () => call("bash", { command: "tail -5 /tmp/bench.log" });
  assert.equal(detectLoop([tail(), tail(), tail()], 0, O), undefined);
  const l = detectLoop([tail(), tail(), tail(), tail()], 0, O)!;
  assert.equal(l.kind, "look");
  assert.match(l.text, /^Loop: the same look \(bash tail -5 \/tmp\/bench\.log\) 4 times in a row/);
  const read = () => call("read", { path: "src/kernel.cu" });
  assert.equal(detectLoop([read(), read(), read(), read()], 0, O)?.kind, "look");
  assert.equal(detectLoop([tail(), tail(), call("edit", { path: "a.py" }), tail(), tail()], 0, O), undefined);
  const wait = () => call("job_status", { name: "bench" });
  assert.equal(detectLoop([wait(), wait(), wait(), wait(), wait()], 0, O), undefined);
  const work = () => call("bash", { command: "python bench.py > out.txt" });
  assert.equal(detectLoop([work(), work(), work(), work()], 0, O), undefined, "a command that writes is work");
});

test("3 loom_block calls within 10 min with nothing done in between are a block cycle; progress or time breaks it", () => {
  const block = (min: number) => call("loom_block", { on: "lane", from: "native", text: `waits ${min}` }, { ts: min * MIN });
  const mail = (min: number) => call("bash", { command: "loom-pi mail inbox" }, { ts: min * MIN });
  assert.equal(detectLoop([block(0), mail(1), block(2)], 2 * MIN, O), undefined);
  const l = detectLoop([block(0), mail(1), block(2), mail(3), block(4)], 4 * MIN, O)!;
  assert.equal(l.kind, "block");
  assert.equal(l.count, 3);
  assert.match(l.text, /^Loop: 3 loom_block calls in 10 min with nothing done in between/);
  assert.equal(detectLoop([block(0), block(2), call("loom_note", { text: "x" }, { ts: 3 * MIN }), block(4), block(5)], 5 * MIN, O), undefined);
  assert.equal(detectLoop([block(0), block(8), block(16)], 16 * MIN, O), undefined, "spread over more than 10 min");
});

test("errorGist: the last line of the result's text, numbers masked", () => {
  assert.equal(errorGist(err("Traceback ...\n  line 12\nValueError: shape 4096 != 8192\n")), "ValueError: shape # != #");
  assert.equal(errorGist("exit 1"), "exit #");
});
