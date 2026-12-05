// scripts/loom/serve_run.py (loom_finish gates-full): serve a package, run a gates.sh-like command against it, pass its
// exit code through, and always stop the server it started, including the copy gates.sh restarts on the same port.
// No GPU: test/fixtures/fake_server.py stands in for loom-serve and test/fixtures/fake_gates.py for gates.sh.
//
//   node --test test/serve-run.test.ts

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { tmp } from "./helpers.ts";

const FIX = path.join(import.meta.dirname, "fixtures");
const SCRIPT = path.join(import.meta.dirname, "..", "scripts", "loom", "serve_run.py");

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    const state = fs.readFileSync(`/proc/${pid}/stat`, "utf-8").split(") ")[1]?.[0];
    return state !== "Z";
  } catch {
    return false;
  }
};

function run(env: Record<string, string>) {
  const dir = tmp("serve-run-");
  const pkg = path.join(dir, "pkg");
  fs.mkdirSync(pkg);
  const out = path.join(dir, "seen.json");
  const r = spawnSync("python3", ["-B", SCRIPT, pkg, "--log", path.join(dir, "serve.log"), "--ready-timeout", "60", "--", "python3", "-B", path.join(FIX, "fake_gates.py"), pkg, "@URL@", out], {
    encoding: "utf-8",
    timeout: 120_000,
    env: { ...process.env, LOOM_SERVE_BIN: path.join(FIX, "fake_server.py"), LLAMACPP_DIR: "/opt/llamacpp-b1386", ...env },
  });
  return { r, seen: fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf-8")) : undefined };
}

test("serve_run: the command gets the ready server's URL and LLAMACPP_DIR, and its exit code; the server is stopped", () => {
  const { r, seen } = run({ FAKE_GATES_EXIT: "0" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(seen.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(seen.env_url, seen.url);
  assert.equal(seen.llamacpp, "/opt/llamacpp-b1386");
  assert.equal(seen.status, "ready");
  assert.ok(seen.first_pid > 0);
  assert.ok(!alive(seen.first_pid), "the server it started is stopped");
});

test("serve_run: a failing gates run's exit code passes through, and the server copy gates.sh restarted is stopped too", () => {
  const { r, seen } = run({ FAKE_GATES_EXIT: "3", FAKE_GATES_RESTART: "1" });
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.ok(seen.restarted_pid > 0 && seen.restarted_pid !== seen.first_pid, JSON.stringify(seen));
  assert.match(r.stdout, /stopping the restarted server copy/);
  assert.ok(!alive(seen.first_pid), "the original server is stopped");
  assert.ok(!alive(seen.restarted_pid), "the restarted copy is stopped");
});

test("serve_run: stopped mid-run (SIGTERM, as loom-pi gpu run forwards it), it stops the command and the server", async () => {
  const dir = tmp("serve-run-");
  const pkg = path.join(dir, "pkg");
  fs.mkdirSync(pkg);
  const out = path.join(dir, "seen.json");
  const child = spawn("python3", ["-B", SCRIPT, pkg, "--log", path.join(dir, "serve.log"), "--", "python3", "-B", path.join(FIX, "fake_gates.py"), pkg, "@URL@", out], {
    stdio: "ignore",
    env: { ...process.env, LOOM_SERVE_BIN: path.join(FIX, "fake_server.py"), FAKE_GATES_SLEEP: "300" },
  });
  for (let i = 0; i < 300 && !fs.existsSync(out); i++) await new Promise((r) => setTimeout(r, 100));
  const seen = JSON.parse(fs.readFileSync(out, "utf-8"));
  const gates = fs.readdirSync("/proc").filter((p) => /^\d+$/.test(p)).map(Number).filter((p) => {
    try {
      return fs.readFileSync(`/proc/${p}/cmdline`, "utf-8").includes(out);
    } catch {
      return false;
    }
  });
  assert.ok(gates.length >= 1, "the fake gates run is running");
  const exited = new Promise((r) => child.on("exit", r));
  child.kill("SIGTERM");
  await exited;
  for (let i = 0; i < 100 && (alive(seen.first_pid) || gates.some(alive)); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(!alive(seen.first_pid), "the server is stopped");
  assert.ok(!gates.some(alive), "the gates command is stopped");
});
