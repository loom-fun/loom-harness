// Memory admission for local jobs (lib/admission.ts): injected /proc/meminfo, statfs and /tmp listing; the scratch
// prune on a temp dir with set mtimes.
//
//   node --test test/admission.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { DEFAULT_ADMISSION, admitLocalJob, memAvailableBytes, pruneScratch } from "../lib/admission.ts";
import { resolveConfig } from "../lib/config.ts";
import { tmp } from "./helpers.ts";

const GiB = 2 ** 30;
const meminfo = (availGiB: number) => `MemTotal:       131072000 kB\nMemFree:         1000 kB\nMemAvailable:   ${Math.round(availGiB * 1024 * 1024)} kB\n`;
const statfs = (usedPct: number) => () => ({ bsize: 4096, blocks: 1_000_000, bfree: 1_000_000 * (1 - usedPct / 100) });
const biggest = () => [
  { path: "/tmp/dev36_shoot", bytes: 16 * GiB },
  { path: "/tmp/q4_prep_globals", bytes: 1.9 * GiB },
];

test("MemAvailable parses from /proc/meminfo; absent means unknown", () => {
  assert.equal(memAvailableBytes(meminfo(78)), 78 * GiB);
  assert.equal(memAvailableBytes("MemTotal: 1 kB\n"), undefined);
});

test("a local job is admitted with memory and /tmp room, refused under either limit naming the biggest /tmp entries", () => {
  const ok = admitLocalJob(DEFAULT_ADMISSION, { meminfo: () => meminfo(78), statfs: statfs(21), biggest });
  assert.equal(ok.ok, true);
  assert.equal(Math.round(ok.tmpUsedPct!), 21);
  const low = admitLocalJob(DEFAULT_ADMISSION, { meminfo: () => meminfo(9.5), statfs: statfs(21), biggest });
  assert.equal(low.ok, false);
  assert.match(low.error!, /MemAvailable is 9\.5 GiB \(< 16 GiB\)/);
  assert.match(low.error!, /\/tmp\/dev36_shoot 16\.0 GiB, \/tmp\/q4_prep_globals 1\.9 GiB/);
  const full = admitLocalJob(DEFAULT_ADMISSION, { meminfo: () => meminfo(40), statfs: statfs(64), biggest });
  assert.equal(full.ok, false);
  assert.match(full.error!, /\/tmp \(RAM-backed\) is 64% full \(> 50%\)/);
  assert.doesNotMatch(full.error!, /MemAvailable is/);
});

test("unreadable sources and a disabled check never refuse", () => {
  const boom = () => {
    throw new Error("no such file");
  };
  assert.equal(admitLocalJob(DEFAULT_ADMISSION, { meminfo: boom, statfs: boom, biggest }).ok, true);
  assert.equal(admitLocalJob({ ...DEFAULT_ADMISSION, enabled: false }, { meminfo: () => meminfo(1), statfs: statfs(99), biggest }).ok, true);
  // A failing /tmp listing still refuses, just without the list.
  const r = admitLocalJob(DEFAULT_ADMISSION, { meminfo: () => meminfo(1), statfs: statfs(10), biggest: boom });
  assert.equal(r.ok, false);
  assert.doesNotMatch(r.error!, /biggest entries/);
});

test("scratch prune: only entries of the given dir with nothing newer than the cutoff; fresh trees stay whole", () => {
  const dir = tmp("scratch-");
  const now = Date.parse("2026-12-10T12:00:00Z");
  const at = (p: string, hAgo: number) => fs.utimesSync(p, new Date(now - hAgo * 3_600_000), new Date(now - hAgo * 3_600_000));
  fs.mkdirSync(path.join(dir, "old", "deep"), { recursive: true });
  fs.writeFileSync(path.join(dir, "old", "deep", "f"), "x");
  at(path.join(dir, "old", "deep", "f"), 30);
  at(path.join(dir, "old", "deep"), 30);
  at(path.join(dir, "old"), 30);
  fs.mkdirSync(path.join(dir, "busy", "sub"), { recursive: true });
  fs.writeFileSync(path.join(dir, "busy", "sub", "live"), "x");
  at(path.join(dir, "busy", "sub", "live"), 1);
  at(path.join(dir, "busy", "sub"), 30);
  at(path.join(dir, "busy"), 30);
  fs.writeFileSync(path.join(dir, "stale.bin"), "x");
  at(path.join(dir, "stale.bin"), 25);
  const gone = pruneScratch(dir, 24, now).map((p) => path.basename(p)).sort();
  assert.deepEqual(gone, ["old", "stale.bin"]);
  assert.ok(fs.existsSync(path.join(dir, "busy", "sub", "live")));
  assert.deepEqual(pruneScratch(dir, 0, now), [], "0: never");
  assert.deepEqual(pruneScratch(path.join(dir, "missing"), 24, now), []);
});

test("config: defaults 16 GiB / 50% / 24 h, on outside the test suite; loom-distro.json overrides", () => {
  assert.deepEqual(DEFAULT_ADMISSION, { enabled: true, minMemAvailableGiB: 16, maxTmpUsedPct: 50, pruneTmpH: 24, tmpDir: "/tmp" });
  const c = resolveConfig({ jobs: { admission: { enabled: true, minMemAvailableGiB: 8 } } }, { cwd: "/w" });
  assert.deepEqual(c.jobs.admission, { enabled: true, minMemAvailableGiB: 8, maxTmpUsedPct: 50, pruneTmpH: 24, tmpDir: "/tmp" });
});

test("job_start: a refused local job starts nothing, says why and raises one infra event; stale scratch is pruned", { skip: !fs.existsSync("/proc/meminfo") }, async () => {
  const { default: jobsExt } = await import("../extensions/jobs.ts");
  const { readEvents } = await import("../lib/events.ts");
  const ws = tmp("adm-");
  // No machine has 1e9 GiB available: the refusal is certain without reading anything the test controls.
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", jobs: { admission: { enabled: true, minMemAvailableGiB: 1e9, maxTmpUsedPct: 100, tmpDir: tmp("adm-tmp-") } } }));
  const old = path.join(ws, ".loom-distro", "tmp", "pkg_old");
  fs.mkdirSync(old, { recursive: true });
  const past = new Date(Date.now() - 48 * 3_600_000);
  fs.utimesSync(old, past, past);
  const tools: Record<string, any> = {};
  const pi: any = { on() {}, registerTool: (t: any) => (tools[t.name] = t), registerCommand() {}, sendMessage() {}, events: { on() {}, emit() {} } };
  const handlers: Array<[string, Function]> = [];
  pi.on = (e: string, f: Function) => handlers.push([e, f]);
  jobsExt(pi);
  for (const [e, f] of handlers) if (e === "session_start") await f({}, { cwd: ws });
  const r1 = await tools.job_start.execute("1", { name: "build", cmd: "true" }, undefined, undefined, { cwd: ws });
  const r2 = await tools.job_start.execute("2", { name: "build2", cmd: "true" }, undefined, undefined, { cwd: ws });
  assert.match(r1.content[0].text, /^refused to start local job build: MemAvailable is .* GiB \(< 1000000000 GiB\)/);
  assert.equal(r2.details.status, "refused");
  assert.ok(!fs.existsSync(path.join(ws, ".loom-distro", "jobs", "build.json")), "nothing started");
  const infra = readEvents(path.join(ws, ".loom-distro")).filter((e) => e.type === "infra");
  assert.equal(infra.length, 1, "one event for two refusals in a row");
  assert.match(infra[0].text, /local job build refused/);
  assert.ok(!fs.existsSync(old), "scratch older than 24 h pruned");
});
