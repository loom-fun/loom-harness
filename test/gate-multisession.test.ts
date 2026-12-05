import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SCRIPT = path.resolve(import.meta.dirname, "..", "scripts", "loom", "gate_multisession.py");

function startMockServer(opts: { corruptWhenConcurrent: boolean }) {
  let inflight = 0;
  let sawConcurrent = false;
  const server = http.createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-model" }] }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      inflight++;
      const concurrent = inflight > 1;
      if (concurrent) sawConcurrent = true;
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const seed = body.seed ?? 0;
      const prompt: string = body.messages?.[0]?.content ?? "";
      setTimeout(() => {
        inflight--;
        const tag = opts.corruptWhenConcurrent && concurrent ? "CORRUPTED_MIXED_EPOCH" : "EXACT";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          choices: [{ message: { content: `${tag}:seed=${seed}:len=${prompt.length}` } }],
          usage: { prompt_tokens: Math.max(16, Math.floor(prompt.length / 4)), completion_tokens: 32 },
        }));
      }, 25);
    });
  });
  return new Promise<{ url: string; close: () => Promise<void>; sawConcurrent: () => boolean }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
        sawConcurrent: () => sawConcurrent,
      });
    });
  });
}

test("gate_multisession.py PASSES when solo and concurrent outputs match across N=2/4/8 (8k & 32k)", async () => {
  const srv = await startMockServer({ corruptWhenConcurrent: false });
  try {
    const { stdout } = await execFileAsync("python3", [
      SCRIPT, "--base-url", srv.url, "--model", "mock-model", "--quick", "--stagger-s", "0.01",
    ]);
    const lines = stdout.trim().split("\n");
    const last = JSON.parse(lines[lines.length - 1]);
    assert.equal(last.ok, true);
    assert.equal(last.matched, 16); // 2 + 4 + 8 + 2 = 16 sessions across N=2/4/8 (8k) & N=2 (32k)
    assert.equal(last.total, 16);
    assert.equal(srv.sawConcurrent(), true);
  } finally {
    await srv.close();
  }
});

test("gate_multisession.py FAILS loudly when concurrent mixed epochs diverge from solo", async () => {
  const srv = await startMockServer({ corruptWhenConcurrent: true });
  try {
    let failed = false;
    let stderr = "";
    try {
      await execFileAsync("python3", [
        SCRIPT, "--base-url", srv.url, "--model", "mock-model", "--quick", "--stagger-s", "0.01",
      ]);
    } catch (e: any) {
      failed = true;
      stderr = String(e.stderr || "");
      assert.equal(e.code, 1);
    }
    assert.equal(failed, true);
    assert.match(stderr, /gate_multisession FAIL: solo-vs-concurrent mismatch/);
  } finally {
    await srv.close();
  }
});

import * as fs from "node:fs";
import * as os from "node:os";
import { runChampionCheck } from "../lib/championcheck.ts";
import { resolveConfig } from "../lib/config.ts";
import { readState, updateState } from "../lib/state.ts";

test("gate_multisession.py reports INFRA_ERROR (rc=75) when loom-serve crashes on startup instead of model FAIL", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gm-infra-"));
  try {
    fs.writeFileSync(path.join(dir, "model.json"), JSON.stringify({ model: { id: "m" } }));
    const fakeServe = path.join(dir, "fake-serve");
    fs.writeFileSync(fakeServe, "#!/bin/sh\necho 'missing --device flag' >&2\nexit 1\n", { mode: 0o755 });
    let code = 0;
    let stdout = "";
    try {
      await execFileAsync("python3", [SCRIPT, "--pkg", dir, "--serve", fakeServe, "--quick"]);
    } catch (e: any) {
      code = e.code;
      stdout = String(e.stdout || "");
    }
    assert.equal(code, 75, "startup crash must exit 75 (INFRA_ERROR)");
    const lines = stdout.trim().split("\n");
    const last = JSON.parse(lines[lines.length - 1]);
    assert.equal(last.infra_error, true);
    assert.equal(last.verdict, "INFRA_ERROR");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runChampionCheck treats gate INFRA_ERROR (rc=75 / verdict=INFRA_ERROR) as skipped/unmeasured without marking champion failed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-infra-"));
  try {
    const cfg = resolveConfig({
      commands: { gate: "echo gate" },
      quality: { championCheck: true },
    }, { cwd: dir });
    fs.mkdirSync(cfg.stateDir, { recursive: true });
    updateState(cfg.stateDir, (s) => {
      s.champion = { label: "t247", commit: "deadbeef", pkg: dir, metrics: {}, at: new Date().toISOString() };
    });
    const res = await runChampionCheck({
      cfg,
      run: async () => ({
        code: 75,
        stdout: '{"ok": false, "infra_error": true, "verdict": "INFRA_ERROR", "reason": "loom-serve exited rc=1"}\n',
        stderr: "gate_multisession INFRA_ERROR: loom-serve exited early with rc=1\n",
      }),
      git: { exportTo: async () => {} } as any,
      probe: { procs: async () => [], busy: () => [0], tempC: () => 45, exists: () => false, memAvailableBytes: () => 64 * 1024 ** 3 } as any,
    });
    assert.equal(res.status, "skipped");
    assert.match(res.detail, /INFRA_ERROR/);
    assert.equal(readState(cfg.stateDir).championCheck, undefined, "championCheck must stay unmeasured on INFRA_ERROR");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
