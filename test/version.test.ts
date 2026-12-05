// Which harness code each process runs (lib/version.ts): recorded per role, shown side by side with the disk's, and a
// runner on other code than a session reloaded after it started stops between trials.
//
//   node --test test/version.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { readState } from "../lib/state.ts";
import { codeLines, diskVersion, recordLoaded, runnerStale, runnersIdleWithWork } from "../lib/version.ts";
import { tmp } from "./helpers.ts";

test("disk version: the commit, plus a hash of uncommitted code changes that tells two edits apart", () => {
  const root = tmp("repo-");
  const git = (...a: string[]) => execFileSync("git", ["-C", root, ...a], { stdio: "ignore" });
  git("init", "-q");
  fs.mkdirSync(path.join(root, "lib"));
  fs.writeFileSync(path.join(root, "lib", "a.ts"), "1\n");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x");
  const clean = diskVersion(root);
  assert.match(clean, /^[0-9a-f]{7,}$/);
  fs.writeFileSync(path.join(root, "notes.md"), "not code\n");
  assert.equal(diskVersion(root), clean, "a file outside the code does not count");
  fs.writeFileSync(path.join(root, "lib", "a.ts"), "2\n");
  const d1 = diskVersion(root);
  fs.writeFileSync(path.join(root, "lib", "a.ts"), "3\n");
  assert.match(d1, new RegExp(`^${clean}\\+[0-9a-f]{6}$`));
  assert.notEqual(diskVersion(root), d1);
  assert.equal(diskVersion(tmp("norepo-")), "unknown");
});

test("each role records its version; status shows the live ones and flags more than one version", () => {
  const dir = tmp();
  recordLoaded(dir, "session", "aaa1111", new Date("2026-11-24T01:48:00Z"), 11);
  recordLoaded(dir, "runner", "bbb2222", new Date("2026-11-24T04:09:00Z"), 22);
  recordLoaded(dir, "runner-rig2", "ccc3333", new Date("2026-11-24T03:00:00Z"), 33);
  const st = readState(dir);
  assert.deepEqual(Object.keys(st.loaded!), ["session", "runner", "runner-rig2"]);
  const [line] = codeLines(st, "ddd4444", (pid) => pid !== 33);
  assert.equal(line, "  harness code: session aaa1111 (loaded 01:48 UTC), runner bbb2222 (loaded 04:09 UTC), disk ddd4444 - 3 VERSIONS LIVE (a reload brings the session to disk; the runner follows between trials)");
  recordLoaded(dir, "runner", "aaa1111", new Date("2026-11-24T05:00:00Z"), 22);
  assert.doesNotMatch(codeLines(readState(dir), "aaa1111", (pid) => pid !== 33)[0], /VERSIONS LIVE/, "one version: no warning");
  assert.deepEqual(codeLines({}, "aaa1111"), []);
});

test("a runner stops between trials only when the session reloaded after it started, onto other code", () => {
  const st = { loaded: { session: { version: "new", at: "2026-11-24T06:00:00Z", pid: 1 } } };
  assert.match(runnerStale(st, "old", "2026-11-24T04:09:00Z")!, /session reloaded onto new at 06:00 UTC; this runner runs old/);
  assert.equal(runnerStale(st, "new", "2026-11-24T04:09:00Z"), undefined, "same code");
  assert.equal(runnerStale(st, "newer", "2026-11-24T06:30:00Z"), undefined, "started after the reload: newer than the session, it waits for the next reload");
  assert.equal(runnerStale({}, "old", "2026-11-24T04:09:00Z"), undefined, "no session recorded");
  assert.equal(runnersIdleWithWork(2, false, false), true);
  assert.equal(runnersIdleWithWork(2, true, false), false);
  assert.equal(runnersIdleWithWork(0, false, false), false);
  assert.equal(runnersIdleWithWork(2, false, true), false, "paused: the queue is held");
});

import { spawnSync } from "node:child_process";
import { dirtyCode, dirtyRefusal } from "../lib/version.ts";
import { readEvents } from "../lib/events.ts";
import { readState as readSt } from "../lib/state.ts";

function harnessTree() {
  const root = tmp("harness-");
  const git = (...a: string[]) => spawnSync("git", ["-C", root, ...a], { encoding: "utf-8" });
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  fs.mkdirSync(path.join(root, "lib"));
  fs.mkdirSync(path.join(root, "docs"));
  fs.writeFileSync(path.join(root, "lib", "a.ts"), "export const a = 1;\n");
  git("add", "-A");
  git("commit", "-qm", "init");
  return root;
}

test("dirtyCode: modified and untracked harness code counts; docs and a clean tree do not", () => {
  const root = harnessTree();
  assert.deepEqual(dirtyCode(root), []);
  fs.writeFileSync(path.join(root, "docs", "notes.md"), "x");
  assert.deepEqual(dirtyCode(root), [], "docs are not code");
  fs.writeFileSync(path.join(root, "lib", "a.ts"), "export const a = 2;\n");
  fs.mkdirSync(path.join(root, "extensions"));
  fs.writeFileSync(path.join(root, "extensions", "wip.ts"), "// work in progress\n");
  assert.deepEqual(dirtyCode(root)!.sort(), ["extensions/wip.ts", "lib/a.ts"]);
  assert.equal(dirtyCode(tmp("not-git-")), undefined);
  const why = dirtyRefusal(root, {});
  assert.match(why!, /has uncommitted code \(.*lib\/a\.ts.*\): commit it or restore it \(develop in a git worktree\)/);
  assert.equal(dirtyRefusal(root, { LOOM_DISTRO_ALLOW_DIRTY: "1" }), undefined);
  assert.equal(dirtyRefusal(root, { LOOM_DISTRO_TEST: "1" }), undefined, "tests run from a worktree under development");
  assert.match(dirtyRefusal("/nowhere", { LOOM_DISTRO_TEST: "1", LOOM_DISTRO_CHECK_DIRTY_ROOT: root })!, /uncommitted code/);
});

test("the trial runner refuses to start on uncommitted harness code (one stalled event), and loom-pi reload refuses too", () => {
  const root = harnessTree();
  fs.writeFileSync(path.join(root, "lib", "a.ts"), "export const a = 2;\n");
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: "." }));
  const env = { ...process.env, LOOM_DISTRO_TEST: "1", LOOM_DISTRO_FAKE_PROBE: "quiet", LOOM_DISTRO_CHECK_DIRTY_ROOT: root, LOOM_DISTRO_DIRTY_GRACE_MS: "0" };
  const runner = () => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("../scripts/trial-run.mjs", import.meta.url).pathname, ws], { encoding: "utf-8", env, timeout: 60_000 });
  const a = runner();
  assert.equal(a.status, 3, a.stdout + a.stderr);
  assert.match(a.stderr, /trial runner not running trials: the harness checkout .* has uncommitted code \(lib\/a\.ts\)/);
  runner();
  const stateDir = path.join(ws, ".loom-distro");
  assert.equal(readEvents(stateDir).filter((e) => e.type === "stalled").length, 1, "the same dirty state is reported once");
  assert.match(readSt(stateDir).runnerDirty!, /lib\/a\.ts/);
  const reload = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("../scripts/launch.mjs", import.meta.url).pathname, "reload"], { cwd: ws, encoding: "utf-8", env });
  assert.notEqual(reload.status, 0);
  assert.match(reload.stderr, /not reloading: the harness checkout .* has uncommitted code/);
  // Clean again: the runner starts (an empty queue: it exits 0) and clears the note.
  spawnSync("git", ["-C", root, "checkout", "--", "lib/a.ts"]);
  const b = runner();
  assert.equal(b.status, 0, b.stderr);
  assert.equal(readSt(stateDir).runnerDirty, undefined);
  assert.equal(spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("../scripts/launch.mjs", import.meta.url).pathname, "reload"], { cwd: ws, encoding: "utf-8", env }).status, 0);
});

test("a checkout dirty only for a moment (a landing in progress) is waited for, not refused", async () => {
  const { spawn } = await import("node:child_process");
  const root = harnessTree();
  fs.writeFileSync(path.join(root, "lib", "a.ts"), "export const a = 2;\n");
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: "." }));
  const env = { ...process.env, LOOM_DISTRO_TEST: "1", LOOM_DISTRO_FAKE_PROBE: "quiet", LOOM_DISTRO_CHECK_DIRTY_ROOT: root, LOOM_DISTRO_DIRTY_GRACE_MS: "30000" };
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("../scripts/trial-run.mjs", import.meta.url).pathname, ws], { env });
  let err = "";
  child.stderr.on("data", (b) => (err += b));
  setTimeout(() => spawnSync("git", ["-C", root, "checkout", "--", "lib/a.ts"]), 1500);
  const code = await new Promise<number | null>((r) => child.on("exit", r));
  assert.equal(code, 0, err);
  assert.equal(readEvents(path.join(ws, ".loom-distro")).filter((e) => e.type === "stalled").length, 0, "nothing reported");
});
