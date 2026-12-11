// The lease keeper (lib/leases.ts, loom-pi lease keep): extend held leases on machines the fleet uses before they run
// out, with the user's own list/extend commands. A fake lab tool (a shell script in a temp dir) and an injected clock.
//
//   node --test test/leases.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { fleetMachines, keepLeases, parseLeases, sameMachine } from "../lib/leases.ts";
import { tmp } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const NOW = Date.parse("2026-12-10T12:00:00Z");
const L = (o: Record<string, unknown> = {}) => ({ list: "mylab leases", extend: "mylab extend {machine} --hours {hours}", marginMin: 45, extendHours: 2, machines: [], ...o });

/** A fake lab tool: `list` prints `out`; extend records its command and exits with `extendCode`. */
function fakeRun(out: string, extendCode = 0, listCode = 0) {
  const calls: string[] = [];
  const run = async (cmd: string) => {
    calls.push(cmd);
    if (cmd.includes("extend")) return { code: extendCode, stdout: "", stderr: extendCode ? "dashboard said no" : "" };
    return { code: listCode, stdout: out, stderr: listCode ? "cannot reach the dashboard" : "" };
  };
  return { run, calls };
}

test("parseLeases: JSON, MACHINE EXPIRES lines (a time without a zone is UTC), or a pattern with named groups", () => {
  assert.deepEqual(parseLeases('[{"machine":"box-a","expires":"2026-12-10T12:30:00Z"},{"machine":"x"}]'), [{ machine: "box-a", expires: NOW + 30 * 60_000 }]);
  assert.deepEqual(parseLeases("box-a 2026-12-10T12:30:00\nheader line\nbox-b 2026-12-10 13:00:00.5\n"), [
    { machine: "box-a", expires: NOW + 30 * 60_000 },
    { machine: "box-b", expires: NOW + 60 * 60_000 + 500 },
  ]);
  const status = "leases:\n  rack1-box-a   192.0.2.5  linux  local=leased  dashboard=dev by me until 2026-12-10T12:20:00.123\n";
  assert.deepEqual(parseLeases(status, "^\\s+(?<machine>\\S+)\\s.*local=leased.*until (?<expires>\\S+)$"), [{ machine: "rack1-box-a", expires: NOW + 20 * 60_000 + 123 }]);
});

test("sameMachine: equal, or a suffix after a separator, any case; never a bare substring", () => {
  assert.ok(sameMachine("rack1-box-02", "box-02"));
  assert.ok(sameMachine("BOX-02", "box-02"));
  assert.ok(!sameMachine("bigbox-02", "box-02"));
  assert.ok(!sameMachine("box-02", "rack1-box-02"));
});

test("keepLeases extends a fleet machine's lease under the margin, leaves the rest, never touches others", async () => {
  const f = fakeRun(["rack1-box-a 2026-12-10T12:30:00Z", "box-b 2026-12-10T18:00:00Z", "box-c 2026-12-10T11:00:00Z", "somebody-else 2026-12-10T12:01:00Z"].join("\n"));
  const r = await keepLeases({ leases: L(), fleet: ["box-a", "box-b", "box-c", "box-d"], run: f.run, now: () => NOW });
  assert.deepEqual(f.calls, ["mylab leases", "mylab extend 'rack1-box-a' --hours 2"]);
  assert.deepEqual(r.extended, ["rack1-box-a"]);
  assert.deepEqual(r.lines, [
    "box-a (rack1-box-a): 30 min left, extended by 2 h",
    "box-b: 6.0 h left",
    "box-c: lease ran out 60 min ago; not extended (that is a new lease)",
    "box-d: no lease held (none is taken)",
  ]);
});

test("keepLeases: a failed extend or list is reported and counted; nothing configured does nothing at all", async () => {
  const bad = fakeRun("box-a 2026-12-10T12:10:00Z", 3);
  const r = await keepLeases({ leases: L(), fleet: ["box-a"], run: bad.run, now: () => NOW });
  assert.deepEqual(r.failed, ["box-a"]);
  assert.match(r.lines[0], /^box-a: 10 min left, EXTEND FAILED \(exit 3\): dashboard said no$/);
  const down = await keepLeases({ leases: L(), fleet: ["box-a"], run: fakeRun("", 0, 2).run, now: () => NOW });
  assert.deepEqual([down.failed, down.lines], [["list"], ["leases: the list command failed (exit 2): cannot reach the dashboard"]]);
  const none = fakeRun("box-a 2026-12-10T12:10:00Z");
  const off = await keepLeases({ leases: L({ list: undefined }), fleet: ["box-a"], run: none.run, now: () => NOW });
  assert.equal(off.configured, false);
  assert.deepEqual(none.calls, [], "no command runs");
});

test("fleetMachines: lockOnly machines, leases.machines, and lock names held or waited for; local never", () => {
  const dir = tmp("lk-");
  fs.writeFileSync(path.join(dir, "loom-distro.json"), "{}");
  const cfg = resolveConfig({ workspace: ".", gpuLocks: { lockOnly: ["box-w1", "box-w2"] }, leases: { machines: ["box-x"] }, boxes: [{ name: "box-y", host: "h" }, { name: "box-z", host: "h" }] } as any, { cwd: dir });
  const status = (_: string, g: string) => ({ holders: g === "box-y" ? [{} as any] : [], waiters: g === "local" ? [{} as any] : [] });
  assert.deepEqual(fleetMachines([cfg], status as any), ["box-w1", "box-w2", "box-x", "box-y"]);
});

test("loom-pi lease keep --once runs the configured fake tool end to end; unconfigured it says so and exits 0", () => {
  const dir = tmp("lkc-");
  const bin = tmp("lkbin-");
  const log = path.join(bin, "calls.log");
  const exp = new Date(Date.now() + 10 * 60_000).toISOString();
  fs.writeFileSync(path.join(bin, "mylab"), `#!/bin/sh\necho "$@" >> ${log}\n[ "$1" = leases ] && echo "rack1-box-a ${exp}"\nexit 0\n`, );
  // Run through sh: temp directories may be mounted noexec.
  const tool = `sh ${path.join(bin, "mylab")}`;
  fs.writeFileSync(path.join(dir, "loom-distro.json"), JSON.stringify({ workspace: ".", gpuLocks: { lockOnly: ["box-a"] }, leases: { list: `${tool} leases`, extend: `${tool} extend {machine} {hours}` } }));
  const env = { ...process.env, LOOM_AGENTS_FILE: path.join(bin, "none.json") };
  const run = () => spawnSync("node", ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/launch.mjs`, "lease", "keep", "--once"], { encoding: "utf-8", env, cwd: dir });
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /box-a \(rack1-box-a\): 10 min left, extended by 2 h/);
  assert.deepEqual(fs.readFileSync(log, "utf-8").trim().split("\n"), ["leases", "extend rack1-box-a 2"]);
  fs.writeFileSync(path.join(dir, "loom-distro.json"), JSON.stringify({ workspace: ".", gpuLocks: { lockOnly: ["box-a"] } }));
  const off = run();
  assert.equal(off.status, 0, off.stderr);
  assert.match(off.stdout, /leases: nothing configured/);
});

test("loom-pi lease install only prints commands, with the repo's templates", () => {
  const r = spawnSync("node", ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/launch.mjs`, "lease", "install"], { encoding: "utf-8", cwd: tmp("lki-") });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /nothing was installed/);
  assert.match(r.stdout, /templates\/systemd\/loom-lease-keeper\.service > ~\/\.config\/systemd\/user\/loom-lease-keeper\.service/);
  for (const f of ["loom-lease-keeper.service", "loom-lease-keeper.timer"]) assert.ok(fs.existsSync(path.join(ROOT, "templates", "systemd", f)), f);
  assert.match(fs.readFileSync(path.join(ROOT, "templates", "systemd", "loom-lease-keeper.service"), "utf-8"), /ExecStart=@ROOT@\/bin\/loom-pi lease keep --once/);
});
