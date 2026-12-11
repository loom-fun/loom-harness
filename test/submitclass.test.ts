// What a failed loom_submit step means (lib/submitclass.ts): the failure table, case by case. Pure.
//
//   node --test test/submitclass.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { type StepFailure, classify, preflightPaths, relevantLines } from "../lib/submitclass.ts";

const f = (o: Partial<StepFailure>): StepFailure => ({ step: "bench", arm: "candidate", rc: 1, tail: "", ...o });

test("the failure table", () => {
  const rows: Array<[Partial<StepFailure>, string]> = [
    [{ rc: 99 }, "halt"],
    [{ rc: 98, step: "build" }, "halt"],
    [{ rc: 95, step: "gate" }, "halt"],
    [{ rc: -1 }, "infra"],
    [{ rc: 255 }, "infra"],
    [{ rc: 1, tail: "ssh: connect to host box port 22: Connection timed out" }, "infra"],
    [{ rc: 7 }, "infra"],
    [{ rc: 96 }, "infra"],
    [{ rc: 97 }, "infra"],
    [{ rc: 3, tail: "BOX_BUSY" }, "infra"],
    [{ rc: 1, step: "build", arm: "champion" }, "infra"],
    [{ rc: 124, arm: "champion" }, "infra"],
    [{ rc: 3, step: "build", tail: "preflight: missing /home/u/ws/scripts/build.sh", changed: ["scripts/build.sh"] }, "compile"],
    [{ rc: 3, step: "bench", tail: "preflight: missing /opt/bench/run.sh", changed: ["src/kernel.cpp"] }, "infra"],
    [{ rc: 4, tail: "preflight: /w/b/x.py does not parse", changed: ["b/x.py"] }, "compile"],
    [{ rc: 6, tail: "preflight: /w/b/x.py rejects its arguments or cannot import (exit 2)", changed: [] }, "infra"],
    [{ rc: 5, step: "gate" }, "compile"],
    [{ rc: 2, step: "stage" }, "compile"],
    [{ rc: 1, step: "check" }, "compile"],
    [{ rc: 124, step: "build" }, "compile"],
    [{ rc: 1, step: "bench" }, "control"],
    [{ rc: 1, step: "bench", controlOk: false }, "infra"],
    [{ rc: 1, step: "bench", controlOk: true }, "runtime"],
    [{ rc: 137, step: "screen", controlOk: true }, "runtime"],
    [{ rc: 0, step: "gate", gateFailed: true }, "control"],
    [{ rc: 0, step: "gate", gateFailed: true, controlOk: true }, "test"],
    [{ rc: 0, step: "gate", gateFailed: true, controlOk: false }, "infra"],
    [{ rc: 1, step: "gate", controlOk: true }, "runtime"],
  ];
  for (const [o, want] of rows) assert.equal(classify(f(o)).cls, want, JSON.stringify(o));
  assert.match(classify(f({ rc: 1, controlOk: false })).why, /bench fails on the champion too/);
  assert.match(classify(f({ rc: 3, step: "build", tail: "preflight: missing /w/s/b.sh", changed: ["s/b.sh"] })).why, /refused \/w\/s\/b\.sh, which this change touched/);
});

test("the paths a preflight refusal names", () => {
  const tail = ["preflight: missing or not executable: /v/bin/python3", "preflight: cd target missing: /x/nodir", "preflight: /a/outer.sh runs /a/perf.py, which is missing", "preflight: /a/in.py (run by /a/outer.sh) does not parse", "preflight: missing (sourced): ~/env.sh", "preflight: missing b.sh"].join("\n");
  assert.deepEqual(preflightPaths(tail).sort(), ["/a/in.py", "/a/perf.py", "/v/bin/python3", "/x/nodir", "b.sh", "~/env.sh"].sort());
});

test("relevant lines: the first error with context, then the tail, capped", () => {
  const log = ["boot", "load", "x", "Traceback (most recent call last):", '  File "a.py"', "ValueError: bad", ...Array.from({ length: 40 }, (_, i) => `line ${i}`)].join("\n");
  const r = relevantLines(log, { tailLines: 3 });
  assert.match(r, /^load\nx\nTraceback[\s\S]*ValueError: bad\nline 0\n\.\.\.\nline 37\nline 38\nline 39$/);
  assert.ok(relevantLines("y".repeat(10_000), { maxChars: 100 }).length <= 103);
});
