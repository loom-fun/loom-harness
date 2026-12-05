// The runner seam and its test-mode guard.
//
//   node --test test/exec.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultRunner, lastJson, refusedUnderTest, tailText } from "../lib/exec.ts";

test("under test, GPU and compiler binaries are refused by name", () => {
  assert.ok(refusedUnderTest("loom-serve", ["--model=x"]));
  assert.ok(refusedUnderTest("/home/u/loom/.venv/bin/loom-compile", []));
  assert.ok(refusedUnderTest("bash", ["-c", "nohup llama-server -m x &"]));
  assert.equal(refusedUnderTest("git", ["status"]), undefined);
});

test("the default runner rejects a GPU command instead of running it", async () => {
  await assert.rejects(defaultRunner("loom-serve", ["--help"]), /refusing to run loom-serve/);
});

test("the default runner runs ordinary commands and captures output", async () => {
  const r = await defaultRunner("bash", ["-c", "echo out; echo err >&2; exit 3"]);
  assert.equal(r.code, 3);
  assert.equal(r.stdout.trim(), "out");
  assert.equal(r.stderr.trim(), "err");
});

test("a timeout kills the command and says so", async () => {
  const r = await defaultRunner("bash", ["-c", "sleep 30"], { timeoutMs: 100 });
  assert.equal(r.timedOut, true);
});

test("lastJson finds the last JSON object, with or without a prefix", () => {
  assert.deepEqual(lastJson('noise\nBENCH_FAST: {"a": 1}\ntrailing'), { a: 1 });
  assert.deepEqual(lastJson('{"a": 1}\n{"b": 2}\n'), { b: 2 });
  assert.equal(lastJson("no json {broken"), undefined);
});

test("tailText keeps the end and says how much it dropped", () => {
  const t = tailText("a\n".repeat(100), 21);
  assert.match(t, /chars omitted/);
  assert.ok(t.endsWith("a\n") || t.endsWith("a"));
});

test("under test, the real claude and pi CLIs are refused; only shims in LOOM_DISTRO_FAKE_BIN are allowed", () => {
  const saved = { path: process.env.PATH, fake: process.env.LOOM_DISTRO_FAKE_BIN };
  try {
    delete process.env.LOOM_DISTRO_FAKE_BIN;
    assert.match(refusedUnderTest("claude", ["-p"]) ?? "", /real claude CLI/);
    assert.match(refusedUnderTest("/usr/local/bin/claude", ["-p"]) ?? "", /real claude CLI/);
    assert.match(refusedUnderTest("pi", ["--print"]) ?? "", /real pi CLI/);
    assert.match(refusedUnderTest("/usr/local/bin/pi", ["--print"]) ?? "", /real pi CLI/);
    const bin = new URL("./fixtures/bin", import.meta.url).pathname;
    process.env.PATH = `${bin}:${process.env.PATH}`;
    process.env.LOOM_DISTRO_FAKE_BIN = bin;
    assert.equal(refusedUnderTest("claude", ["-p"]), undefined);
    assert.equal(refusedUnderTest("pi", ["--print"]), undefined);
    process.env.PATH = `${process.env.PATH}`.replace(`${bin}:`, "");
    assert.match(refusedUnderTest("claude", ["-p"]) ?? "", /real claude CLI/, "the shim must be first on PATH");
    assert.match(refusedUnderTest("pi", ["--print"]) ?? "", /real pi CLI/, "the pi shim must be first on PATH");
  } finally {
    process.env.PATH = saved.path;
    if (saved.fake === undefined) delete process.env.LOOM_DISTRO_FAKE_BIN;
    else process.env.LOOM_DISTRO_FAKE_BIN = saved.fake;
  }
});

test("a child that exits without reading its input is a failed command, not a crash (EPIPE)", async () => {
  const big = "x".repeat(4 * 1024 * 1024);
  const r = await defaultRunner("sh", ["-c", "exit 3"], { input: big });
  assert.equal(r.code, 3);
});
