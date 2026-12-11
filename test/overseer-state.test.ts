// The overseer's state across compaction (lib/overseerstate.ts): the SessionStart hook that prints OVERSEER_STATE.md back,
// and `loom-pi overseer install-hooks DIR`, which prints it and writes nothing. Files only.
//
//   node --test test/overseer-state.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { hookCommand, hookSnippet, mergeHooks } from "../lib/overseerstate.ts";
import { tmp } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

test("the hook runs on compact and resume and prints the state files that exist, $LOOM_OVERSEER_STATE first", () => {
  const dir = tmp("ov-");
  fs.writeFileSync(path.join(dir, "OVERSEER_STATE.md"), "## User rules\n- 12-10: never merge on a Friday\n");
  const snip = hookSnippet([path.join(dir, "OVERSEER.md"), path.join(dir, "OVERSEER_STATE.md")]);
  assert.equal(snip.hooks.SessionStart[0].matcher, "compact|resume");
  const cmd = snip.hooks.SessionStart[0].hooks[0].command;
  const run = (env: Record<string, string> = {}) => spawnSync("sh", ["-c", cmd], { encoding: "utf-8", env: { PATH: process.env.PATH!, ...env } });
  const r = run();
  assert.equal(r.status, 0);
  assert.equal(r.stdout, `=== ${dir}/OVERSEER_STATE.md (re-read after compaction or resume)\n## User rules\n- 12-10: never merge on a Friday\n`, "a missing OVERSEER.md is skipped");
  const other = path.join(dir, "Q6_STATE.md");
  fs.writeFileSync(other, "q6 only\n");
  assert.equal(run({ LOOM_OVERSEER_STATE: `${other}:${dir}/nope.md` }).stdout, `=== ${other} (re-read after compaction or resume)\nq6 only\n`);
  assert.equal(spawnSync("sh", ["-c", hookCommand([path.join(dir, "none.md")])]).status, 0, "nothing to print is not a hook error");
});

test("mergeHooks keeps every other setting and hook, and replaces its own earlier hook instead of adding a second", () => {
  const before = { model: "opus", hooks: { SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "echo hi" }] }], Stop: [{ hooks: [] }] } };
  const once = mergeHooks(before, ["/w/OVERSEER_STATE.md"]);
  assert.equal(once.model, "opus");
  assert.deepEqual(once.hooks.Stop, [{ hooks: [] }]);
  assert.equal(once.hooks.SessionStart.length, 2);
  const twice = mergeHooks(once, ["/w/OTHER.md"]);
  assert.equal(twice.hooks.SessionStart.length, 2);
  assert.match(twice.hooks.SessionStart[1].hooks[0].command, /\/w\/OTHER\.md/);
  assert.deepEqual(before.hooks.SessionStart.length, 1, "the input is not changed");
});

test("loom-pi overseer install-hooks prints the fragment and the merged file, and writes nothing", () => {
  const dir = tmp("ovi-");
  const run = () => spawnSync("node", ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/launch.mjs`, "overseer", "install-hooks", dir], { encoding: "utf-8" });
  const r1 = run();
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /nothing was written/);
  assert.match(r1.stdout, /"matcher": "compact\|resume"/);
  assert.match(r1.stdout, /does not exist yet: the fragment above is the whole file/);
  assert.match(r1.stdout, /OVERSEER_STATE\.md does not exist yet: start it from .*templates\/overseer\/OVERSEER_STATE\.md/);
  assert.equal(fs.existsSync(path.join(dir, ".claude")), false);
  fs.mkdirSync(path.join(dir, ".claude"));
  const settings = JSON.stringify({ permissions: { allow: ["Bash(ls)"] } });
  fs.writeFileSync(path.join(dir, ".claude", "settings.json"), settings);
  const r2 = run();
  assert.match(r2.stdout, /exists; merged, it would read:\n\{\n  "permissions"/);
  assert.equal(fs.readFileSync(path.join(dir, ".claude", "settings.json"), "utf-8"), settings);
});

test("the shipped snippet and state template parse and name the hook's variable", () => {
  const snip = JSON.parse(fs.readFileSync(`${ROOT}/templates/overseer/claude-hooks.json`, "utf-8"));
  assert.equal(snip.hooks.SessionStart[0].matcher, "compact|resume");
  assert.match(snip.hooks.SessionStart[0].hooks[0].command, /LOOM_OVERSEER_STATE/);
  assert.match(fs.readFileSync(`${ROOT}/templates/overseer/OVERSEER_STATE.md`, "utf-8"), /## Open questions and pending approvals/);
});
