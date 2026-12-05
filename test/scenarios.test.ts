// scripts/loom/scenarios.py against a deterministic fake server (test/fixtures/fake_server.py): no GPU, no model. Its
// process must not be named or pathed like loom-serve: an optimization running on the same machine checks for that.
//
//   node --test test/scenarios.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tmp } from "./helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = path.join(ROOT, "test", "fixtures");

function scenarios(mode: string) {
  const r = spawnSync("python3", [path.join(ROOT, "scripts/loom/scenarios.py"), path.join(FIX, "fake-pkg"), "--tokens", "24", "--stall-s", "3", "--log", path.join(tmp(), "scen")], {
    encoding: "utf-8",
    env: { ...process.env, FAKE_SERVE_MODE: mode, LOOM_SERVE_BIN: path.join(FIX, "fake_server.py"), LOOM_BENCH_SCRIPTS: path.join(FIX, "fake-bench") },
    timeout: 180_000,
  });
  const line = r.stdout.trim().split("\n").at(-1) ?? "";
  return { code: r.status, out: JSON.parse(line || "{}"), stderr: r.stderr };
}

test("a correct server passes every scenario", () => {
  const r = scenarios("ok");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.out.verdict, "PASS");
  assert.equal(r.out.scenarios.cancel.cancelled_after_chunks, 8);
});

test("output garbled by concurrency fails, naming the request and what is wrong with it", () => {
  const r = scenarios("corrupt-concurrent");
  assert.equal(r.code, 1);
  assert.match(r.out.failures.join("\n"), /staggered: request \d \(\d+ tokens\) output is broken \(repetition/);
});

test("a hang under concurrency fails as a stall instead of waiting forever", () => {
  const r = scenarios("hang-concurrent");
  assert.equal(r.code, 1);
  assert.match(r.out.failures.join("\n"), /stalled: no bytes for 3s/);
});

test("a server that dies when a client disconnects fails the cancel scenario", () => {
  const r = scenarios("die-after-cancel");
  assert.equal(r.code, 1);
  assert.match(r.out.failures.join("\n"), /cancel: (server not answering afterwards|loom-serve exited)/);
});

test("a server crash is reported first, with the device failure from its log, ahead of its consequences", () => {
  const r = scenarios("crash-concurrent");
  assert.equal(r.code, 1);
  assert.equal(r.out.crashed, true);
  assert.match(r.out.failures[0], /^staggered: loom-serve exited with 1; server log: driver_failure: status=DATA_LOSS\(15\).*kernel_queue_refresh_status/);
});

test("divergence alone is reported, not failed: a drafting server flips near-ties even without overlap", () => {
  const r = scenarios("late-tie");
  assert.equal(r.code, 0, JSON.stringify(r.out));
  assert.equal(r.out.verdict, "PASS");
  assert.ok(Object.keys(r.out.scenarios.staggered.diverged).length > 0, "the divergence is still in the report");
});

test("long_doc: any length, the same text every time, built from the 32k document past 32k", () => {
  const r = spawnSync("python3", ["-c", `
import sys; sys.path.insert(0, "${path.join(path.dirname(new URL(import.meta.url).pathname), "..", "scripts", "loom")}"); sys.path.insert(0, "${path.join(FIX, "fake-bench")}")
from loomserve import long_doc
from bench_common import doc
a, b = long_doc(doc, 64000), long_doc(doc, 64000)
print(a == b, len(a) == int(len(doc(32000)) * 2), long_doc(doc, 2000) == doc(2000), long_doc(doc, 100000).startswith(doc(32000)))
`], { encoding: "utf-8" });
  assert.equal(r.stdout.trim(), "True True True True", r.stderr);
});
