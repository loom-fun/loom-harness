// L4: offline unit & mock-server tests for scripts/loom/gate_long32k.py (32k drafted==undrafted + needle gate).
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/gate-long32k.test.ts

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const SCRIPT = path.resolve("scripts/loom/gate_long32k.py");

function startMockServer(
  handler: (body: any) => { content: string; prompt_tokens?: number; cached_tokens?: number },
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let buf = "";
      req.on("data", (c) => (buf += c));
      req.on("end", () => {
        const body = JSON.parse(buf || "{}");
        const out = handler(body);
        res.writeHead(200, { "Content-Type": "application/json", Connection: "close" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: out.content, reasoning_content: "" }, finish_reason: "stop" }],
            usage: {
              prompt_tokens: out.prompt_tokens ?? 32100,
              completion_tokens: 12,
              prompt_tokens_details: { cached_tokens: out.cached_tokens ?? 0 },
            },
          }),
        );
      });
    });
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((r) => srv.close(() => r())),
      });
    });
  });
}

function runGate(args: string[]): Promise<{ code: number; stdout: string; stderr: string; json: any }> {
  return new Promise((resolve) => {
    execFile("python3", [SCRIPT, ...args], { encoding: "utf8", timeout: 15000 }, (err: any, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
      const lines = (stdout || "").trim().split("\n").filter(Boolean);
      let json: any;
      if (lines.length) {
        try {
          json = JSON.parse(lines.at(-1)!);
        } catch {}
      }
      resolve({ code, stdout: stdout || "", stderr: stderr || "", json });
    });
  });
}

test("L4 gate_long32k PASSES when d0==d3 bitwise on both seeds, prompt_tokens>=30k, and needle recalled", async () => {
  let seenD0 = 0;
  let seenD3 = 0;
  const s0 = await startMockServer((b) => ({
    content: `Recovery passcode: AMBER-FALCON-7391 (seed=${b.seed}).`,
    prompt_tokens: 32410,
    cached_tokens: ++seenD0 > 1 ? 32400 : 0,
  }));
  const s3 = await startMockServer((b) => ({
    content: `Recovery passcode: AMBER-FALCON-7391 (seed=${b.seed}).`,
    prompt_tokens: 32410,
    cached_tokens: ++seenD3 > 1 ? 32400 : 0,
  }));
  try {
    const r = await runGate(["-", "--url-d0", s0.url, "--url-d3", s3.url, "--sections", "20"]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.verdict, "PASS");
    assert.equal(r.json.d0_eq_d3, true);
    assert.equal(r.json.needle_recalled, true);
    assert.equal(r.json.cached_tokens_seed2.d0, 32400);
  } finally {
    await s0.close();
    await s3.close();
  }
});

test("L4 gate_long32k FAILS on d0!=d3 divergence at 32k", async () => {
  const s0 = await startMockServer(() => ({ content: "Recovery passcode: AMBER-FALCON-7391." }));
  const s3 = await startMockServer((b) => ({
    content: b.seed === 1338 ? "Recovery passcode: AMBER-FALCON-7391 (drifted)." : "Recovery passcode: AMBER-FALCON-7391.",
  }));
  try {
    const r = await runGate(["-", "--url-d0", s0.url, "--url-d3", s3.url, "--sections", "20"]);
    assert.equal(r.code, 1);
    assert.equal(r.json.verdict, "FAIL");
    assert.equal(r.json.d0_eq_d3, false);
  } finally {
    await s0.close();
    await s3.close();
  }
});

test("L4 gate_long32k FAILS when needle is missed even if d0==d3 agree", async () => {
  const s0 = await startMockServer(() => ({ content: "I could not find any passcode in the log." }));
  const s3 = await startMockServer(() => ({ content: "I could not find any passcode in the log." }));
  try {
    const r = await runGate(["-", "--url-d0", s0.url, "--url-d3", s3.url, "--sections", "20"]);
    assert.equal(r.code, 1);
    assert.equal(r.json.verdict, "FAIL");
    assert.equal(r.json.d0_eq_d3, true);
    assert.equal(r.json.needle_recalled, false);
  } finally {
    await s0.close();
    await s3.close();
  }
});

test("L4 gate_long32k FAILS when prompt_tokens < min-prompt-tokens", async () => {
  const s0 = await startMockServer(() => ({ content: "AMBER-FALCON-7391", prompt_tokens: 4096 }));
  const s3 = await startMockServer(() => ({ content: "AMBER-FALCON-7391", prompt_tokens: 4096 }));
  try {
    const r = await runGate(["-", "--url-d0", s0.url, "--url-d3", s3.url, "--sections", "20"]);
    assert.equal(r.code, 1);
    assert.equal(r.json.verdict, "FAIL");
    assert.ok(r.json.diffs.some((d: string) => d.includes("prompt_tokens")));
  } finally {
    await s0.close();
    await s3.close();
  }
});

test("L4 gate_long32k reports INFRA_ERROR (rc=2) when server is unreachable & --check passes without GPU", async () => {
  const r = await runGate(["-", "--url-d0", "http://127.0.0.1:1", "--url-d3", "http://127.0.0.1:1", "--sections", "20"]);
  assert.equal(r.code, 2);
  assert.equal(r.json.verdict, "INFRA_ERROR");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "loom-g32k-check-"));
  try {
    fs.writeFileSync(path.join(tmp, "model.json"), "{}");
    fs.writeFileSync(path.join(tmp, "llm_config.json"), JSON.stringify({ model_id: "Inkling-2-Mini" }));
    const chk = await runGate([tmp, "--check"]);
    assert.equal(chk.code, 0);
    assert.equal(chk.json.check, "ok");
    assert.equal(chk.json.model, "Inkling-2-Mini");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
