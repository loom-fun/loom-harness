// Tracks (lib/tracks.ts): one main agent driving several lane workspaces. Jobs, notes and the implementer act in the
// named lane; job ends from every lane wake the main, tagged; an implementer locks only its own lane; the compaction
// summary carries each lane. Fake pi, real job processes (short shell commands), no LLM.
//
//   node --test test/tracks.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mock, test } from "node:test";
import companionExt from "../extensions/companion.ts";
import compactionExt from "../extensions/compaction.ts";
import jobsExt from "../extensions/jobs.ts";
import { buildSummary } from "../lib/compaction.ts";
import { loadConfig } from "../lib/config.ts";
import { JobStore } from "../lib/jobs.ts";
import { Ledger } from "../lib/ledger.ts";
import { track, trackOf, trackSummary, tracks } from "../lib/tracks.ts";
import { tmp } from "./helpers.ts";

/** A main workspace with two lanes beside it, each with its own loom-distro.json (as the qwen38dual lanes). */
function world() {
  const root = tmp("trk-");
  const lane = (n: string) => {
    const d = path.join(root, "lanes", n);
    fs.mkdirSync(path.join(d, ".git"), { recursive: true });
    fs.writeFileSync(path.join(d, ".git", "HEAD"), `ref: refs/heads/${n}-branch\n`);
    fs.writeFileSync(path.join(d, "loom-distro.json"), JSON.stringify({ workspace: ".", piModel: "gw/lane-model" }));
    return d;
  };
  const a = lane("gfx1201");
  const b = lane("igpu");
  const main = path.join(root, "mains", "kernels");
  fs.mkdirSync(main, { recursive: true });
  fs.writeFileSync(path.join(main, "loom-distro.json"), JSON.stringify({ workspace: ".", piModel: "gw/neon", companions: { implementer: { model: "gw/impl-model" } }, tracks: { gfx1201: "../../lanes/gfx1201", igpu: "../../lanes/igpu" } }));
  return { root, main, a, b, cfg: loadConfig(main) };
}

function fakePi() {
  const tools: Record<string, any> = {};
  const handlers: Record<string, Function[]> = {};
  const sent: Array<{ type: string; content: string }> = [];
  const pi: any = {
    on: (e: string, f: Function) => (handlers[e] ??= []).push(f),
    registerTool: (t: any) => (tools[t.name] = t),
    registerCommand() {},
    sendMessage: (m: any) => sent.push({ type: m.customType, content: m.content }),
    events: { on() {}, emit() {} },
  };
  const fire = async (e: string, ev: any, ctx: any) => {
    let r: any;
    for (const f of handlers[e] ?? []) r = (await f(ev, ctx)) ?? r;
    return r;
  };
  return { pi, tools, sent, fire };
}

const waitFor = async (f: () => boolean, ms = 15_000) => {
  for (const t0 = Date.now(); !f() && Date.now() - t0 < ms; ) await new Promise((r) => setTimeout(r, 50));
  assert.ok(f(), "timed out");
};

test("tracks resolve relative to the main's workspace; an unknown track lists the tracks; a path finds its track", () => {
  const w = world();
  assert.deepEqual(Object.entries(w.cfg.tracks), [["gfx1201", w.a], ["igpu", w.b]]);
  assert.equal(track(w.cfg, undefined), undefined, "no name: the main itself");
  assert.equal(track(w.cfg, "igpu")!.cfg.stateDir, path.join(w.b, ".loom-distro"));
  assert.throws(() => track(w.cfg, "longctx"), /no track named longctx; tracks: gfx1201, igpu/);
  assert.equal(trackOf(w.cfg, w.main, "../../lanes/gfx1201/pkg/head.loom")!.name, "gfx1201");
  assert.equal(trackOf(w.cfg, w.main, path.join(w.b, "x.py"))!.name, "igpu");
  assert.equal(trackOf(w.cfg, w.main, "notes.md"), undefined);
});

test("job_start on a track runs in that lane with its store; its end wakes the main, tagged with the track", async () => {
  const w = world();
  const f = fakePi();
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    jobsExt(f.pi);
    await f.fire("session_start", {}, { cwd: w.main });
    const r = await f.tools.job_start.execute("1", { name: "bench", cmd: "pwd; echo bench-done", track: "gfx1201" }, undefined, undefined, { cwd: w.main });
    assert.match(r.content[0].text, /^\[track gfx1201\] started bench/);
    const store = new JobStore(path.join(w.a, ".loom-distro", "jobs"));
    await waitFor(() => store.status("bench")?.state === "done");
    assert.match(store.tail("bench"), new RegExp(`${w.a}\\nbench-done`), "ran in the lane's directory");
    assert.equal(new JobStore(path.join(w.main, ".loom-distro", "jobs")).list().length, 0, "not in the main's store");
    mock.timers.tick(5000);
    await waitFor(() => f.sent.length > 0);
    assert.match(f.sent[0].content, /^\[track gfx1201\] Job finished: bench: done/);
    const bad = await f.tools.job_start.execute("2", { name: "x", cmd: "true", track: "nope" }, undefined, undefined, { cwd: w.main });
    assert.match(bad.content[0].text, /no track named nope/);
  } finally {
    mock.timers.reset();
  }
});

test("job_status with no name lists every track's running jobs", async () => {
  const w = world();
  const f = fakePi();
  jobsExt(f.pi);
  await f.fire("session_start", {}, { cwd: w.main });
  const s = new JobStore(path.join(w.b, ".loom-distro", "jobs"));
  s.start({ name: "build", cmd: "sleep 30", cwd: w.b });
  try {
    const r = await f.tools.job_status.execute("1", {}, undefined, undefined, { cwd: w.main });
    assert.match(r.content[0].text, /\[track igpu\] build: running/);
  } finally {
    await s.stop("build", 200);
  }
});

test("loom_note on a track goes into that lane's ledger, not the main's", async () => {
  const w = world();
  const f = fakePi();
  compactionExt(f.pi);
  await f.fire("session_start", {}, { cwd: w.main });
  const r = await f.tools.loom_note.execute("1", { kind: "finding", text: "Q8 matvec at 81% of 644 GB/s", track: "gfx1201" }, undefined, undefined, { cwd: w.main });
  assert.match(r.content[0].text, /track gfx1201: 1 notes/);
  assert.match(fs.readFileSync(path.join(w.a, ".loom-distro", "experiments.jsonl"), "utf-8"), /81% of 644/);
  assert.equal(fs.existsSync(path.join(w.main, ".loom-distro", "experiments.jsonl")) && /81% of 644/.test(fs.readFileSync(path.join(w.main, ".loom-distro", "experiments.jsonl"), "utf-8")), false);
});

test("loom_implement on a track works in that lane with the main's model; it locks that lane's files only", async () => {
  const w = world();
  const f = fakePi();
  companionExt(f.pi);
  await f.fire("session_start", {}, { cwd: w.main });
  // An implementer already running on gfx1201 (a live pid, no exit file).
  const jobs = path.join(w.a, ".loom-distro", "jobs");
  fs.mkdirSync(jobs, { recursive: true });
  fs.writeFileSync(path.join(jobs, "companion-implementer-aaaaaa.meta"), JSON.stringify({ name: "companion-implementer-aaaaaa", cmd: "x", cwd: w.a, pid: process.pid, startedAt: new Date().toISOString() }));
  const edit = (p: string) => f.fire("tool_call", { toolName: "edit", input: { path: p } }, { cwd: w.main });
  assert.match((await edit(path.join(w.a, "pkg", "head.loom"))).reason, /working on track gfx1201/);
  assert.equal(await edit(path.join(w.b, "pkg", "head.loom")), undefined, "the other lane stays free");
  assert.equal(await edit("notes.md"), undefined, "and the main's own files");
  const busy = await f.tools.loom_implement.execute("1", { task: "fuse it", track: "gfx1201" });
  assert.match(busy.content[0].text, /already working on track gfx1201.*another track/);
  // A second track takes work at once.
  const bin0 = process.env.LOOM_DISTRO_FAKE_BIN;
  process.env.LOOM_DISTRO_FAKE_BIN = "/nonexistent"; // the job's pi run is not under test here; only where it goes
  try {
    const r = await f.tools.loom_implement.execute("2", { task: "port the Q8 matvec to gfx1151", track: "igpu" });
    assert.match(r.content[0].text, /working on it on track igpu in the background \(job companion-implementer-\w{6}/);
    const req = JSON.parse(fs.readFileSync(path.join(w.b, ".loom-distro", "companion", `${r.details.id}.req.json`), "utf-8"));
    assert.equal(req.workspace, w.b);
    assert.equal(req.companion.model, "gw/impl-model", "the main's implementer model, not the lane's piModel");
    assert.ok(new JobStore(path.join(w.b, ".loom-distro", "jobs")).status(r.details.job), "the job is in the lane's store");
    await new JobStore(path.join(w.b, ".loom-distro", "jobs")).stop(r.details.job, 200);
  } finally {
    if (bin0 === undefined) delete process.env.LOOM_DISTRO_FAKE_BIN;
    else process.env.LOOM_DISTRO_FAKE_BIN = bin0;
  }
});

test("the compaction summary has every track: branch, running jobs, last handoff and newer notes", () => {
  const w = world();
  const la = new Ledger(path.join(w.a, ".loom-distro", "experiments.jsonl"));
  la.append({ kind: "note", noteKind: "handoff", text: "next: Q8 matvec tile 64x4 on gfx1201" } as any);
  la.append({ kind: "note", noteKind: "decision", text: "keep wave32 for the head GEMV" } as any);
  const s = buildSummary({ userMessages: [], ledger: new Ledger(path.join(w.main, ".loom-distro", "experiments.jsonl")), tracks: tracks(w.cfg).map(trackSummary) });
  assert.match(s, /## Tracks \(lane workspaces this main drives; pass track to act there\)\n### gfx1201 \(.*lanes\/gfx1201, branch gfx1201-branch\)\nhandoff .*: next: Q8 matvec tile 64x4 on gfx1201\n- \[decision\] keep wave32 for the head GEMV\n### igpu/);
});
