// Lane extension isolation (lib/laneisolation.ts, scripts/launch.mjs ensureLaneIsolation): the user's interactive
// global pi extensions off in a lane's project settings, merged without touching what others wrote.
//
//   node --test test/laneisolation.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { laneArgs, laneCfg, laneConflicts, laneSettings, packageIdentity, packageName } from "../lib/laneisolation.ts";
import { laneExtensionsCheck } from "../lib/doctor.ts";
import { resolveConfig } from "../lib/config.ts";
import { ensureLaneIsolation, parseArgs, plan } from "../scripts/launch.mjs";
import { tmp } from "./helpers.ts";

const GLOBAL = {
  packages: [
    "npm:pi-deep-research@0.4.1",
    { source: "npm:@ian-pascoe/pi-lsp@0.15.5", skills: [] },
    "npm:pi-cached-compaction@0.2.0",
    "../../Projects/pi-distro",
  ],
};
const o = { agentDir: "/h/.pi/agent", projectPiDir: "/w/.pi", home: "/h" };

test("package names and identities match pi's: npm name, local folder resolved from the settings' directory", () => {
  assert.equal(packageName("npm:pi-cached-compaction@0.2.0"), "pi-cached-compaction");
  assert.equal(packageName("npm:@ian-pascoe/pi-lsp@0.15.5"), "@ian-pascoe/pi-lsp");
  assert.equal(packageName("../../Projects/pi-distro"), "pi-distro");
  assert.equal(packageName("git:github.com/x/pi-tools@v1"), "pi-tools");
  assert.equal(packageIdentity("../../Projects/pi-distro", "/h/.pi/agent"), packageIdentity("/h/Projects/pi-distro", "/w/.pi"));
  assert.equal(packageIdentity("npm:a@1", "/x"), packageIdentity("npm:a@2", "/y"));
});

test("default: pi-distro's memory capture and pi-cached-compaction off as autoload:false deltas; other packages untouched", () => {
  const r = laneSettings(GLOBAL, undefined, laneCfg(undefined), o);
  assert.deepEqual(r.settings.packages, [
    { source: "npm:pi-cached-compaction@0.2.0", autoload: false, extensions: ["!**"] },
    { source: "/h/Projects/pi-distro", autoload: false, extensions: ["-extensions/memory.ts"] },
  ]);
  assert.deepEqual(r.owned, ["npm:pi-cached-compaction@0.2.0", "/h/Projects/pi-distro"]);
  assert.equal(r.changed, true);
});

test("merge: other keys and entries stay, an entry someone else wrote for a denied package is left alone, reruns are idempotent", () => {
  const existing = { theme: "dark", extensions: ["/h/x/extensions/mail.ts"], packages: [{ source: "npm:pi-cached-compaction@0.2.0", extensions: ["!**"] }, "npm:x@1"] };
  const r = laneSettings(GLOBAL, existing, laneCfg(undefined), o);
  assert.deepEqual(r.settings, { ...existing, packages: [...existing.packages, { source: "/h/Projects/pi-distro", autoload: false, extensions: ["-extensions/memory.ts"] }] });
  assert.deepEqual(r.skipped, ["npm:pi-cached-compaction@0.2.0"]);
  const again = laneSettings(GLOBAL, r.settings, laneCfg(undefined), { ...o, owned: r.owned });
  assert.equal(again.changed, false);
  assert.deepEqual(again.settings, r.settings);
  // A user's own autoload:false entry for pi-distro that the harness did not write is never replaced.
  const user = { packages: [{ source: "../../Projects/pi-distro", autoload: false, skills: [] }] };
  const u = laneSettings(GLOBAL, user, laneCfg({ deny: ["pi-distro:extensions/memory.ts"] }), { ...o, projectPiDir: "/h/a/.pi" });
  assert.deepEqual(u.settings, user);
  assert.deepEqual(u.skipped, ["/h/Projects/pi-distro"]);
});

test("allow takes a deny entry back, 'all' removes the harness's own entries, 'none' is -ne plus the allowed paths", () => {
  const first = laneSettings(GLOBAL, { theme: "x" }, laneCfg(undefined), o);
  const allowed = laneSettings(GLOBAL, first.settings, laneCfg({ allow: ["pi-distro:extensions/memory.ts"] }), { ...o, owned: first.owned });
  assert.deepEqual(allowed.settings.packages, [{ source: "npm:pi-cached-compaction@0.2.0", autoload: false, extensions: ["!**"] }]);
  const all = laneSettings(GLOBAL, first.settings, laneCfg({ globalExtensions: "all" }), { ...o, owned: first.owned });
  assert.deepEqual(all.settings, { theme: "x" });
  assert.deepEqual(all.owned, []);
  assert.deepEqual(laneArgs(laneCfg({ globalExtensions: "none", allow: ["~/ext/a.ts", "b.ts"] }), "/w", "/h"), ["-ne", "-e", "/h/ext/a.ts", "-e", "/w/b.ts"]);
  assert.deepEqual(laneArgs(laneCfg(undefined), "/w"), []);
});

test("plan: lane.globalExtensions none puts -ne before the harness's -e", () => {
  const files: Record<string, string> = { "/w/loom-distro.json": JSON.stringify({ lane: { globalExtensions: "none" } }) };
  const p = plan(parseArgs([]), { PATH: "/usr/bin" }, "/w", { exists: (x: string) => x === "/usr/bin/pi" || x in files, home: "/h", read: (f: string) => files[f] });
  assert.equal(p.args[0], "-ne");
  assert.equal(p.args[1], "-e");
});

test("ensureLaneIsolation writes the merged .pi/settings.json and remembers what it owns", () => {
  const base = tmp("lane-");
  const agentDir = path.join(base, "agent");
  const ws = path.join(base, "ws");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(path.join(ws, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [path.join(base, "pi-distro")] }));
  fs.writeFileSync(path.join(ws, ".pi", "settings.json"), JSON.stringify({ theme: "dark" }));
  const logs: string[] = [];
  ensureLaneIsolation(ws, agentDir, laneCfg(undefined), { log: (m: string) => logs.push(m) });
  const s = JSON.parse(fs.readFileSync(path.join(ws, ".pi", "settings.json"), "utf-8"));
  assert.deepEqual(s, { theme: "dark", packages: [{ source: path.join(base, "pi-distro"), autoload: false, extensions: ["-extensions/memory.ts"] }] });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ws, ".loom-distro", "lane-pi-settings.json"), "utf-8")).owned, [path.join(base, "pi-distro")]);
  assert.match(logs[0], /global extensions off for this lane/);
  ensureLaneIsolation(ws, agentDir, laneCfg({ globalExtensions: "all" }), { log: (m: string) => logs.push(m) });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ws, ".pi", "settings.json"), "utf-8")), { theme: "dark" });
});

test("conflicts: none by default (the harness pin or its own delta), named under 'all', an allow entry or a foreign entry that leaves it on", () => {
  assert.deepEqual(laneConflicts(GLOBAL, undefined, laneCfg(undefined), o), []);
  assert.deepEqual(laneConflicts(GLOBAL, { packages: [{ source: "npm:pi-cached-compaction@0.2.0", extensions: ["!**"] }] }, laneCfg(undefined), o), []);
  const all = laneConflicts(GLOBAL, undefined, laneCfg({ globalExtensions: "all" }), o);
  assert.equal(all.length, 2);
  assert.match(all[0], /pi-cached-compaction \(a compaction extension/);
  assert.match(all[1], /pi-distro:extensions\/memory\.ts \(an interactive dialog/);
  assert.deepEqual(laneConflicts(GLOBAL, undefined, laneCfg({ allow: ["pi-distro:extensions/memory.ts"] }), o).length, 1);
  // Someone's own pi-distro entry in the project that loads everything: the launcher leaves it, the check names it.
  assert.match(laneConflicts(GLOBAL, { packages: ["/h/Projects/pi-distro"] }, laneCfg(undefined), o).join(), /memory\.ts/);
  assert.deepEqual(laneConflicts(GLOBAL, undefined, laneCfg({ globalExtensions: "none" }), o), []);
  assert.deepEqual(laneConflicts({ packages: ["npm:x@1"] }, undefined, laneCfg({ globalExtensions: "all" }), o), [], "not installed: nothing to warn about");
});

test("doctor: lane extensions warns with the fix, ok by default", () => {
  const base = tmp("lanedoc-");
  const agentDir = path.join(base, "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-cached-compaction@0.2.0"] }));
  const ws = path.join(base, "ws");
  fs.mkdirSync(ws);
  assert.equal(laneExtensionsCheck(resolveConfig({}, { cwd: ws }), agentDir).level, "ok");
  const c = laneExtensionsCheck(resolveConfig({ lane: { globalExtensions: "all" } }, { cwd: ws }), agentDir);
  assert.equal(c.level, "warn");
  assert.match(c.detail, /pi-cached-compaction/);
  assert.match(c.fix ?? "", /deny-interactive/);
});
