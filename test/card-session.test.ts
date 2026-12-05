// scripts/loom/card_session.py: card performance sessions shaped like DevLab's devlab-perf job (perf.py --long and
// c4_steady.py runs on a fresh server, each session closed by a session_end marker make_info.py perf splits on), against
// the fake server and stand-ins for the skill's scripts: no GPU, no model.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tmp } from "./helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = path.join(ROOT, "test", "fixtures");
const run = (out: string, extra: string[], env: Record<string, string> = {}) =>
  spawnSync("python3", [path.join(ROOT, "scripts/loom/card_session.py"), path.join(FIX, "fake-pkg"), out, "--scripts", path.join(FIX, "fake-card-scripts"), "--perf-runs", "2", "--c4-runs", "3", "--label", "cardt1", ...extra], {
    encoding: "utf-8",
    env: { ...process.env, FAKE_SERVE_MODE: "ok", LOOM_SERVE_BIN: path.join(FIX, "fake_server.py"), ...env },
    timeout: 180_000,
  });
const lines = (f: string) => fs.readFileSync(f, "utf-8").trim().split("\n").map((l) => JSON.parse(l));

test("two sessions (one call each, as one GPU block each): plain and --long perf rows with the model id, c4 rows, a session_end after each", () => {
  const out = tmp("card-");
  for (const n of ["1", "2"]) {
    const r = run(out, ["--sessions", "1", "--first", n]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
  }
  const perf = lines(path.join(out, "perf_loom.jsonl"));
  // perf.py measures one set per call: each run is a plain call (decode, prefill 1k/2k, decode_2k) and a --long one.
  assert.deepEqual(perf.map((r) => r.session_end ?? `${r.label}${r.long ? "+long" : ""}`), ["cardt1-s1-r0", "cardt1-s1-r0+long", "cardt1-s1-r1", "cardt1-s1-r1+long", "cardt1-s1", "cardt1-s2-r0", "cardt1-s2-r0+long", "cardt1-s2-r1", "cardt1-s2-r1+long", "cardt1-s2"]);
  assert.ok(perf.filter((r) => !r.session_end).every((r) => r.kind === "loom" && r.model && r.session_id?.startsWith("cardt1-s")));
  const c4 = lines(path.join(out, "c4.jsonl"));
  assert.deepEqual(c4.map((r) => r.session_end ?? r.agg_tps), [150, 150, 150, "cardt1-s1", 150, 150, 150, "cardt1-s2"]);
  assert.equal(c4.find((r) => r.session_end === "cardt1-s2").runs, 3);
  assert.ok(fs.existsSync(path.join(out, "env.json")));
  assert.match(fs.readFileSync(path.join(out, "session-2.log"), "utf-8"), /session done/);
});

test("a failed run is logged and fails the call; the session still closes with its marker", () => {
  const out = tmp("card-");
  const r = run(out, [], { FAKE_C4_FAIL: "1" });
  assert.equal(r.status, 1);
  assert.match(fs.readFileSync(path.join(out, "session-1.log"), "utf-8"), /c4 run 0 failed \(exit 1\)/);
  assert.deepEqual(lines(path.join(out, "c4.jsonl")), [{ session_end: "cardt1-s1", session_id: "cardt1-s1", runs: 0 }]);
});
