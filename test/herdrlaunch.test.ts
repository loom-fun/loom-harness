// loom-pi pane new (lib/herdrlaunch.ts): a named loom-pi agent in herdr, through a fake herdr CLI. No herdr, no pi.
//
//   node --test test/herdrlaunch.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { ensureTrusted, nameAgent, startInHerdr } from "../lib/herdrlaunch.ts";
import { tmp } from "./helpers.ts";

function fakeHerdr(o: { workspaces?: any[]; agents?: any[] } = {}) {
  const calls: string[][] = [];
  const agents = o.agents ?? [];
  const herdr = (args: string[]) => {
    calls.push(args);
    const k = args.slice(0, 2).join(" ");
    if (k === "agent list") return { agents };
    if (k === "workspace list") return { workspaces: o.workspaces ?? [] };
    if (k === "workspace create") return { root_pane: { pane_id: "w2:p1" }, tab: { tab_id: "w2:t1" }, workspace: { workspace_id: "w2" } };
    if (k === "tab create") return { root_pane: { pane_id: "w1:p7" } };
    return {};
  };
  return { herdr, calls, agents };
}

test("a new agent gets a tab in an existing herdr workspace, its mail role, and loom-pi on its directory", () => {
  const f = fakeHerdr({ workspaces: [{ label: "qwen38dual", workspace_id: "w1" }] });
  const r = startInHerdr({ name: "kernels", dir: "/w/q38/mains/kernels", label: "qwen38dual", loomPi: "/h/bin/loom-pi", piArgs: ["--model", "gw/neon"], herdr: f.herdr });
  assert.deepEqual(r, { pane: "w1:p7", workspace: "w1", created: false, named: false });
  assert.deepEqual(f.calls[2], ["tab", "create", "--workspace", "w1", "--cwd", "/w/q38/mains/kernels", "--label", "kernels", "--env", "LOOM_MAIL_ROLE=kernels", "--env", "LOOM_MAIL_PROJECT=qwen38dual", "--no-focus"]);
  assert.deepEqual(f.calls[3], ["pane", "run", "w1:p7", "'/h/bin/loom-pi' '/w/q38/mains/kernels' -- '--model' 'gw/neon'"]);
});

test("with no such herdr workspace it is created and its first tab named; a name already taken is refused", () => {
  const f = fakeHerdr();
  const r = startInHerdr({ name: "system", dir: "/w/sys", label: "qwen38dual", loomPi: "/h/bin/loom-pi", herdr: f.herdr });
  assert.deepEqual(r, { pane: "w2:p1", workspace: "w2", created: true, named: false });
  assert.deepEqual(f.calls.map((c) => c.slice(0, 2).join(" ")), ["agent list", "workspace list", "workspace create", "tab rename", "pane run"]);
  assert.deepEqual(f.calls[3], ["tab", "rename", "w2:t1", "system"]);
  assert.throws(() => startInHerdr({ name: "system", dir: "/w", label: "x", loomPi: "l", herdr: fakeHerdr({ agents: [{ name: "system" }] }).herdr }), /already has an agent named system/);
  assert.throws(() => startInHerdr({ name: "bad name", dir: "/w", label: "x", loomPi: "l", herdr: f.herdr }), /agent name must match/);
  assert.throws(() => startInHerdr({ name: "Kernels", dir: "/w", label: "x", loomPi: "l", herdr: f.herdr }), /\[a-z\]\[a-z0-9_-\]\{0,31\}/, "herdr takes lowercase names only");
});

test("the agent is named once herdr detects it in its pane, or the caller is told it did not appear", async () => {
  const f = fakeHerdr();
  let polls = 0;
  const herdr = (a: string[]) => (a[0] === "agent" && a[1] === "list" && ++polls === 3 && f.agents.push({ pane_id: "w1:p7" }), f.herdr(a));
  assert.equal(await nameAgent({ pane: "w1:p7", name: "kernels", herdr, sleep: async () => {} }), true);
  assert.deepEqual(f.calls.at(-1), ["agent", "rename", "w1:p7", "kernels"]);
  assert.equal(await nameAgent({ pane: "w9:p1", name: "x", herdr: fakeHerdr().herdr, timeoutMs: 30, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))) }), false);
});

test("a workspace is trusted for pi unless the user decided for it or a folder above it", () => {
  const dir = tmp("trust-");
  const file = path.join(dir, "trust.json");
  assert.equal(ensureTrusted(file, "/w/q38/mains/kernels"), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf-8")), { "/w/q38/mains/kernels": true });
  fs.writeFileSync(file, JSON.stringify({ "/home/u/Projects": true, "/srv/x": false }));
  assert.equal(ensureTrusted(file, "/home/u/Projects/loom/work/a"), false, "a trusted folder above it");
  assert.equal(ensureTrusted(file, "/srv/x/y"), false, "the user said no above it: left alone");
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf-8"))), ["/home/u/Projects", "/srv/x"]);
});

test("--kind claude: herdr starts Claude Code in the new tab and names it; the arguments go to claude", () => {
  const f = fakeHerdr({ workspaces: [{ label: "qwen4", workspace_id: "w5" }] });
  const r = startInHerdr({ name: "qwen4-overseer", dir: "/h/Projects/loom", label: "qwen4", loomPi: "/h/bin/loom-pi", kind: "claude", piArgs: ["--dangerously-skip-permissions", "Read OVERSEER.md"], herdr: f.herdr });
  assert.deepEqual(r, { pane: "w1:p7", workspace: "w5", created: false, named: true });
  assert.deepEqual(f.calls.at(-1), ["agent", "start", "qwen4-overseer", "--kind", "claude", "--pane", "w1:p7", "--timeout", "120000", "--", "--dangerously-skip-permissions", "Read OVERSEER.md"]);
  assert.ok(!f.calls.some((c) => c[0] === "pane" && c[1] === "run"), "no loom-pi");
});
