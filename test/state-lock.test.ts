// Cross-process state updates do not lose writes, and a crashed lock holder does not wedge the harness.
//
//   node --test test/state-lock.test.ts

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { readState, updateState, withLock } from "../lib/state.ts";
import { tmp } from "./helpers.ts";

const STATE = new URL("../lib/state.ts", import.meta.url).pathname;

test("four processes incrementing a counter 50 times each lose no update", async () => {
  const dir = tmp("lock-");
  const script = path.join(dir, "inc.mjs");
  fs.writeFileSync(script, `const { updateState } = await import(${JSON.stringify(STATE)});\nfor (let i = 0; i < 50; i++) updateState(process.argv[2], (s) => { s.trialSeq = (s.trialSeq ?? 0) + 1; });\n`);
  await Promise.all(
    Array.from({ length: 4 }, () => new Promise<void>((resolve, reject) => {
      const c = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", script, dir], { stdio: "inherit" });
      c.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
    })),
  );
  assert.equal(readState(dir).trialSeq, 200);
});

test("a stale lock from a crashed holder is broken", () => {
  const dir = tmp("lock-");
  fs.mkdirSync(path.join(dir, "state.lock"));
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(dir, "state.lock"), old, old);
  updateState(dir, (s) => {
    s.busy = "x";
  });
  assert.equal(readState(dir).busy, "x");
});

test("the lock is released when the function throws", () => {
  const dir = tmp("lock-");
  assert.throws(() => withLock(dir, () => { throw new Error("boom"); }), /boom/);
  assert.equal(fs.existsSync(path.join(dir, "state.lock")), false);
});
