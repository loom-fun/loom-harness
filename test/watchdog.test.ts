// The fleet watchdog (lib/watchdog.ts, scripts/watchdog.mjs): a fake herdr view, fake ping/emit/restart, a fixed
// clock and temp files; no herdr, no systemd.
//
//   node --test test/watchdog.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { checkFleet, mayRestart, newProblems, readRegistry, recordRestart, restartArgs } from "../lib/watchdog.ts";
import { installCommands, look, parseWatchArgs } from "../scripts/watchdog.mjs";
import { tmp } from "./helpers.ts";

const lane = (name: string, dir: string, args: string[] = ["--model", "gw/neon"]) => ({ name, kind: "loom-pi", project: "qwen4", dir, args });
const overseer = { name: "qwen4-overseer", kind: "claude", project: "qwen4", dir: "/w", args: [] };

test("registry: an array, {agents: [...]} or a name map; missing or broken is empty", () => {
  const d = tmp("reg-");
  const f = path.join(d, "agents.json");
  assert.deepEqual(readRegistry(f), []);
  fs.writeFileSync(f, "{not json");
  assert.deepEqual(readRegistry(f), []);
  fs.writeFileSync(f, JSON.stringify({ agents: [{ name: "dflash2", kind: "loom-pi", project: "qwen4", dir: "/w/qwen4-dflash2", args: ["--continue"] }, { name: "broken" }] }));
  assert.deepEqual(readRegistry(f), [{ name: "dflash2", kind: "loom-pi", project: "qwen4", dir: "/w/qwen4-dflash2", args: ["--continue"] }]);
  fs.writeFileSync(f, JSON.stringify({ prof: { dir: "/w/lanes/prof" } }));
  assert.deepEqual(readRegistry(f), [{ name: "prof", kind: "loom-pi", project: "lanes", dir: "/w/lanes/prof", args: [] }], "no project: the parent folder, as pane new labels it");
});

test("checkFleet: herdr down, an agent exited with its pane open, an agent gone; live agents are fine", () => {
  const reg = [lane("dflash2", "/w/a"), lane("prof", "/w/b"), lane("pfx", "/w/c"), overseer];
  assert.deepEqual(checkFleet(reg, new Error("connect ENOENT /h/.config/herdr/herdr.sock")).map((p) => p.kind), ["herdr-down"]);
  const view = {
    agents: [{ name: "dflash2", agent: "pi", pane_id: "w1:p1" }, { name: "qwen4-overseer", agent: "claude", pane_id: "w1:p9" }],
    panes: [{ pane_id: "w1:p1", agent: "pi", cwd: "/w/a" }, { pane_id: "w1:p2", cwd: "/w/b" }, { pane_id: "w1:p9", agent: "claude", cwd: "/w" }],
  };
  const ps = checkFleet(reg, view);
  assert.deepEqual(ps.map((p) => [p.kind, p.key]), [["agent-exited", "exited:prof"], ["agent-gone", "gone:pfx"]]);
  assert.match(ps[0].text, /agent prof \(qwen4\) exited; its pane w1:p2 is still open/);
});

test("memo: a problem is reported once until it clears; restarts are capped at 3 an hour", () => {
  const now = new Date("2026-12-10T12:00:00Z");
  const p = checkFleet([lane("prof", "/w/b")], { agents: [], panes: [] });
  const a = newProblems(p, { reported: {}, restarts: {} }, now);
  assert.equal(a.fresh.length, 1);
  assert.equal(newProblems(p, a.memo, now).fresh.length, 0);
  const cleared = newProblems([], a.memo, now);
  assert.deepEqual(cleared.memo.reported, {});
  assert.equal(newProblems(p, cleared.memo, now).fresh.length, 1, "back again: reported again");
  let m = { reported: {}, restarts: {} };
  for (let i = 0; i < 3; i++) m = recordRestart(m, "prof", new Date(now.getTime() + i * 60_000));
  assert.equal(mayRestart(m, "prof", new Date(now.getTime() + 5 * 60_000)), false);
  assert.equal(mayRestart(m, "prof", new Date(now.getTime() + 61 * 60_000)), true);
  assert.deepEqual(restartArgs(lane("x", "/w", ["--model", "m", "--continue", "--thinking", "xhigh"])), ["--model", "m", "--thinking", "xhigh", "--continue"]);
});

function world(view: any, registry: any[]) {
  const d = tmp("wd-");
  const o = { ...parseWatchArgs(["--once", "--registry", path.join(d, "agents.json"), "--memo", path.join(d, "memo.json")]) };
  fs.writeFileSync(o.registry, JSON.stringify(registry));
  const calls = { ping: [] as string[][], emit: [] as string[][], restart: [] as Array<[string, string | undefined]>, log: [] as string[] };
  const deps = {
    herdrView: async () => view,
    ping: async (t: string, x: string) => void calls.ping.push([t, x]),
    emit: (dir: string, text: string) => void calls.emit.push([dir, text]),
    restart: async (a: any, pane?: string) => (calls.restart.push([a.name, pane]), true),
    now: () => new Date("2026-12-10T12:00:00Z"),
    log: (m: string) => void calls.log.push(m),
  };
  return { o, deps, calls };
}

test("look: each new problem is an event in the lane's workspace and a ping to the project's overseer, once", async () => {
  const w = world({ agents: [{ name: "qwen4-overseer", pane_id: "w1:p9" }], panes: [{ pane_id: "w1:p2", cwd: "/w/b" }] }, [lane("prof", "/w/b"), overseer]);
  await look(w.o, w.deps);
  assert.deepEqual(w.calls.emit, [["/w/b", "watchdog: loom-pi agent prof (qwen4) exited; its pane w1:p2 is still open in /w/b"]]);
  assert.deepEqual(w.calls.ping.map((p) => p[0]), ["qwen4-overseer"]);
  assert.deepEqual(w.calls.restart, [], "no --restart: report only");
  await look(w.o, w.deps);
  assert.equal(w.calls.emit.length, 1, "not again on the next look");
});

test("look --restart: an exited lane restarts in its pane, a gone one in a new tab; overseers are never restarted; herdr down only alerts", async () => {
  const w = world({ agents: [], panes: [{ pane_id: "w1:p2", cwd: "/w/b" }] }, [lane("prof", "/w/b"), lane("pfx", "/w/c"), overseer]);
  w.o.restart = true;
  await look(w.o, w.deps);
  assert.deepEqual(w.calls.restart, [["prof", "w1:p2"], ["pfx", undefined]]);
  assert.match(w.calls.ping[0][1], /restarting it with --continue/);
  assert.ok(!w.calls.ping.some((p) => /qwen4-overseer \(qwen4\)/.test(p[1])), "the overseer is not told about itself");
  const down = world(new Error("herdr agent.list: connect ECONNREFUSED"), [lane("prof", "/w/b"), lane("pfx", "/w/c"), overseer]);
  down.o.restart = true;
  await look(down.o, down.deps);
  assert.deepEqual(down.calls.restart, []);
  assert.deepEqual(down.calls.ping, []);
  assert.deepEqual(down.calls.emit.map((e) => e[0]), ["/w/b", "/w/c"]);
  assert.match(down.calls.emit[0][1], /herdr's server does not answer/);
});

test("install only prints commands, with the repo's templates", () => {
  const cmds = installCommands("/r").join("\n");
  assert.match(cmds, /\/r\/templates\/systemd\/loom-watchdog\.service > ~\/\.config\/systemd\/user\/loom-watchdog\.service/);
  assert.match(cmds, /systemctl --user enable --now loom-watchdog\.timer/);
  for (const f of ["loom-watchdog.service", "loom-watchdog.timer", "herdr-server.service", "herdr-server.service.d/oom-protect.conf"]) {
    assert.ok(fs.existsSync(path.join(new URL("..", import.meta.url).pathname, "templates", "systemd", f)), f);
  }
  const unit = fs.readFileSync(new URL("../templates/systemd/herdr-server.service.d/oom-protect.conf", import.meta.url), "utf-8");
  assert.match(unit, /OOMScoreAdjust=-500/);
  assert.match(fs.readFileSync(new URL("../templates/systemd/loom-watchdog.timer", import.meta.url), "utf-8"), /OnUnitActiveSec=2min/);
  assert.throws(() => parseWatchArgs(["--every", "0"]), /--every/);
});
