// The extensions' shared handles (lib/shared.ts) reach every copy of the module: pi loads each extension without a
// shared module cache, so trace.ts and the others each import their own copy. Two imports with different query strings
// are two module instances here.
//
//   node --test test/shared-handles.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";

test("setTrace in one copy of lib/shared.ts is the trace every other copy emits to; the gate and the payload are shared too", async () => {
  const a = await import("../lib/shared.ts?copy=trace-extension");
  const b = await import("../lib/shared.ts?copy=jobs-extension");
  assert.notEqual(a, b, "two module instances");
  const got: Array<[string, unknown]> = [];
  a.setTrace({ emit: (t: string, f: unknown) => got.push([t, f]) } as any);
  b.traceEmit("job_start", { name: "bench" });
  assert.deepEqual(got, [["job_start", { name: "bench" }]]);
  assert.equal(b.getTrace(), a.getTrace());
  assert.equal(a.gate, b.gate);
  a.setLastPayload({ model: "x" });
  assert.deepEqual(b.getLastPayload(), { model: "x" });
  a.setTrace(undefined);
  b.traceEmit("lost", {});
  assert.equal(got.length, 1);
});
