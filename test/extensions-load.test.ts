// Every extension module must import, and register what the design promises.
// A module no test imports can hide a syntax error (one did: a "*/" inside a
// doc comment), so this loads them all against a fake pi.
//
//   node --test test/extensions-load.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const dir = new URL("../extensions/", import.meta.url).pathname;

function fakePi() {
  const reg = { tools: [] as string[], commands: [] as string[], events: new Set<string>() };
  const pi: any = {
    on: (e: string) => reg.events.add(e),
    registerTool: (t: any) => reg.tools.push(t.name),
    registerCommand: (n: string) => reg.commands.push(n),
    registerShortcut() {},
    sendMessage() {},
    sendUserMessage() {},
    appendEntry() {},
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  };
  return { pi, reg };
}

const manifest = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf-8"));

test("every extension in the manifest exists, imports, and has a default export", async () => {
  for (const rel of manifest.pi.extensions as string[]) {
    const file = path.join(dir, path.basename(rel));
    assert.ok(fs.existsSync(file), `missing ${rel}`);
    const mod = await import(file);
    assert.equal(typeof mod.default, "function", `${rel} has no default export function`);
  }
});

test("every file in extensions/ is in the manifest", () => {
  const listed = new Set((manifest.pi.extensions as string[]).map((r) => path.basename(r)));
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".ts"))) assert.ok(listed.has(f), `${f} is not in package.json pi.extensions`);
});

test("together the extensions register the promised tools and commands", async () => {
  const all = { tools: new Set<string>(), commands: new Set<string>() };
  for (const rel of manifest.pi.extensions as string[]) {
    const { pi, reg } = fakePi();
    (await import(path.join(dir, path.basename(rel)))).default(pi);
    reg.tools.forEach((t) => all.tools.add(t));
    reg.commands.forEach((c) => all.commands.add(c));
  }
  for (const t of ["loom_try", "loom_status", "loom_revert", "loom_finish", "loom_note", "loom_map", "loom_symbol", "clone_block", "replace_range", "job_start", "job_status", "job_stop", "companion"]) {
    assert.ok(all.tools.has(t), `tool ${t} is not registered`);
  }
  for (const c of ["loom-trace", "loom-compact", "loom-mem", "budget", "targets", "companion"]) assert.ok(all.commands.has(c), `command ${c} is not registered`);
});

test("the public API seam imports and exposes what plugins rely on", async () => {
  const api = await import("../lib/plugin-api.ts");
  for (const name of ["loadConfig", "resolveConfig", "defaultRunner", "Ledger", "Trace", "redact", "traceEmit", "getTrace"]) {
    assert.ok(name in api, `api is missing ${name}`);
  }
});

test("nothing in the repo names a private network or the internal terms listed outside it", () => {
  // The repo is public. Internal names (machines, tools, services) are listed outside it, one regex per line, in
  // $LOOM_INTERNAL_TERMS (default ~/.config/loom-harness/internal-terms.txt); private IPv4 addresses are always checked.
  const list = process.env.LOOM_INTERNAL_TERMS ?? path.join(os.homedir(), ".config", "loom-harness", "internal-terms.txt");
  const terms = fs.existsSync(list) ? fs.readFileSync(list, "utf-8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => new RegExp(l, "i")) : [];
  const checks = [/\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, ...terms];
  const root = new URL("../", import.meta.url);
  const files = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf-8" }).split("\n").filter((f) => f && !f.endsWith(".png"));
  for (const f of files) {
    const text = fs.readFileSync(new URL(f, root), "utf-8");
    for (const re of checks) assert.ok(!re.test(text), `${f} matches ${terms.includes(re) ? "an internal term" : re}`);
  }
});
