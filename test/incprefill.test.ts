import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SCRIPT = path.resolve(import.meta.dirname, "..", "scripts", "loom", "perf_incprefill.py");

function startMockSseServer(opts: { forceCacheMiss?: boolean }) {
  const seenPrefixes: string[] = [];
  const server = http.createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "mock-model" }] }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const content: string = body.messages?.[0]?.content ?? "";
      const promptTok = Math.max(8, Math.round(content.length / 3.85));
      let cachedTok = 0;
      if (!opts.forceCacheMiss) {
        for (const prev of seenPrefixes) {
          if (content.startsWith(prev)) {
            cachedTok = Math.max(cachedTok, Math.round(prev.length / 3.85));
          }
        }
      }
      if (content.endsWith("\nReady?")) {
        seenPrefixes.push(content.slice(0, -"\nReady?".length));
      }
      const deltaTok = Math.max(1, promptTok - cachedTok);
      const delayMs = Math.min(80, Math.max(8, Math.round(deltaTok / 20)));
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "OK" } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({
          choices: [],
          usage: {
            prompt_tokens: promptTok,
            completion_tokens: 1,
            prompt_tokens_details: { cached_tokens: cachedTok },
          },
        })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      }, delayMs);
    });
  });
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ url: `http://127.0.0.1:${addr.port}`, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

test("perf_incprefill.py verifies prefix hits and emits TTFT (ms) + tok/s for S={32,128,1024} on 32k & 128k", async () => {
  const srv = await startMockSseServer({ forceCacheMiss: false });
  try {
    const { stdout } = await execFileAsync("python3", [
      SCRIPT, "--base-url", srv.url, "--model", "mock-model", "--depths", "32k,128k", "--spans", "32,128,1024", "--reps", "1",
    ]);
    const res = JSON.parse(stdout.trim());
    for (const d of ["32k", "128k"]) {
      assert.ok(res[`inc${d}_tps`] > 0, `inc${d}_tps must be positive`);
      assert.ok(res[`inc${d}_hit_ratio`] >= 0.85, `inc${d}_hit_ratio must be >= 0.85`);
      for (const s of [32, 128, 1024]) {
        assert.ok(res[`inc${d}_s${s}_ttft_ms`] > 0, `inc${d}_s${s}_ttft_ms positive`);
        assert.ok(res[`inc${d}_s${s}_tps`] > 0, `inc${d}_s${s}_tps positive`);
      }
    }
  } finally {
    await srv.close();
  }
});

test("perf_incprefill.py fails closed if prefix cache misses", async () => {
  const srv = await startMockSseServer({ forceCacheMiss: true });
  try {
    let failed = false;
    let stderr = "";
    try {
      await execFileAsync("python3", [
        SCRIPT, "--base-url", srv.url, "--model", "mock-model", "--depths", "32k", "--spans", "32", "--reps", "1",
      ]);
    } catch (e: any) {
      failed = true;
      stderr = String(e.stderr || "");
    }
    assert.equal(failed, true);
    assert.match(stderr, /PREFIX HIT VERIFICATION FAILED/);
  } finally {
    await srv.close();
  }
});
