// The user's side of supervision, through the real launcher: tell, queue, events, release.
//
//   node --test test/supervise-cli.test.ts

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { emitEvent, readEvents } from "../lib/events.ts";
import { pending, standingRules } from "../lib/inbox.ts";
import { Ledger } from "../lib/ledger.ts";
import { updateState } from "../lib/state.ts";
import { items } from "../lib/workqueue.ts";
import { tmp } from "./helpers.ts";

const LAUNCH = new URL("../scripts/launch.mjs", import.meta.url).pathname;

function workspace(config: Record<string, unknown> = {}) {
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", ...config }));
  const cfg = resolveConfig({ workspace: ".", ...config }, { cwd: ws });
  const cli = (...args: string[]) => {
    const r = spawnSync("node", ["--disable-warning=ExperimentalWarning", LAUNCH, ...args], { cwd: ws, encoding: "utf-8" });
    return { code: r.status, out: (r.stdout + r.stderr).trim() };
  };
  return { ws, cfg, cli };
}

test("tell: a message per moment (by default with the next wake-up), and a rule that is also steered in", () => {
  const w = workspace();
  assert.equal(w.cli("tell", "new", "weights", "are", "ready").out, "queued for the agent's next wake-up (at once if it is running or waiting on nothing)");
  assert.equal(w.cli("tell", "--next", "rebase first").out, "queued for when the current run ends");
  assert.equal(w.cli("tell", "--now", "stop the bench").out, "queued for the next turn boundary");
  assert.equal(w.cli("tell", "--after", "commit first").out, "queued for when the current queue item is finished");
  w.cli("tell", "--rule", "perf sweeps at seeded T=1.0 only");
  assert.deepEqual(pending(w.cfg.stateDir).map((m) => [m.when, m.text]), [
    ["wake", "new weights are ready"],
    ["next", "rebase first"],
    ["now", "stop the bench"],
    ["after", "commit first"],
    ["now", "New standing rule (it stays in force, and is kept in every compaction summary): perf sweeps at seeded T=1.0 only"],
  ]);
  assert.deepEqual(standingRules(w.cfg.stateDir), ["perf sweeps at seeded T=1.0 only"]);
  assert.notEqual(w.cli("tell").code, 0);
});

test("queue: add, insert at a position, move, drop and reopen, printing the queue each time", () => {
  const w = workspace();
  assert.match(w.cli("queue", "add", "gufo", "part", "A", "--detail", "adapt to the new layout").out, /^added q1\n\[ \] q1 gufo part A\n {6}adapt to the new layout$/);
  w.cli("queue", "add", "gufo part B");
  w.cli("queue", "add", "urgent", "--at", "1");
  assert.deepEqual(items(w.cfg.stateDir).map((x) => x.id), ["q3", "q1", "q2"]);
  w.cli("queue", "move", "q3", "3");
  w.cli("queue", "drop", "q2");
  assert.equal(w.cli("queue").out, "[ ] q1 gufo part A\n      adapt to the new layout\n[ ] q3 urgent");
  assert.notEqual(w.cli("queue", "frobnicate").code, 0);
});

test("events: list the latest, and --wait sleeps until a new one of the wanted type", async () => {
  const w = workspace();
  emitEvent(w.cfg, "kept", "t4 fuse: dec_tps +3.10%");
  assert.match(w.cli("events").out, /^#0 \d{4}-\d\d-\d\d \d\d:\d\d:\d\d kept: t4 fuse: dec_tps \+3\.10%$/);
  const child = spawn("node", ["--disable-warning=ExperimentalWarning", LAUNCH, "events", "--wait", "--type", "question", "--json"], { cwd: w.ws });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  const done = new Promise<number>((r) => child.on("close", (c) => r(c ?? -1)));
  await new Promise((r) => setTimeout(r, 1500));
  emitEvent(w.cfg, "compacted", "not this one");
  emitEvent(w.cfg, "question", "old or new layout?");
  assert.equal(await done, 0);
  const got = JSON.parse(out.trim());
  assert.equal(got.type, "question");
  assert.equal(got.index, 2, "the watcher gets the index to continue from");
});

test("release: only a champion that passed loom_finish; main only with --approved", () => {
  const out = path.join(tmp(), "pushed");
  const w = workspace({ commands: { release: { dev: `echo dev {champion} >> ${out}`, main: `echo main {champion} >> ${out}` } } });
  assert.match(w.cli("release", "dev").out, /no champion yet/);
  updateState(w.cfg.stateDir, (s) => {
    s.champion = { label: "t9", hash: "h", metrics: { dec_tps: 47 }, ts: new Date().toISOString() } as any;
  });
  assert.match(w.cli("release", "dev").out, /champion t9 has not passed loom_finish; run loom_finish first/);
  const ledger = new Ledger(w.cfg.ledgerPath);
  ledger.append({ kind: "task", label: "finish", verdict: "PASS", evidence: "t8" });
  assert.match(w.cli("release", "dev").out, /last finish: PASS on t8/, "a pass on an older champion does not count");
  ledger.append({ kind: "task", label: "finish", verdict: "PASS", evidence: "t9" });
  assert.match(w.cli("release", "dev").out, /^released t9 to dev/);
  const main = w.cli("release", "main");
  assert.equal(main.code, 1);
  assert.match(main.out, /main needs the user's approval/);
  assert.equal(w.cli("release", "main", "--approved").code, 0);
  assert.equal(fs.readFileSync(out, "utf-8"), "dev t9\nmain t9\n");
  assert.deepEqual(readEvents(w.cfg.stateDir).map((e) => e.text), ["champion t9 published to dev", "champion t9 published to main"]);
  assert.match(w.cli("release", "staging").out, /usage/);
});
