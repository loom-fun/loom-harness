import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

// The patched loom-benchmark scripts (patches/loom-benchmark/new, installed into the skill): known-answer cases.
const root = path.join(import.meta.dirname, "..");
const scripts = path.join(root, "patches", "loom-benchmark", "new");

test("spec_check.py and compare.py: sampled outputs judged by distribution, drafting must run, no top-5 is not a near-tie", () => {
  const r = spawnSync("python3", ["-B", path.join(root, "test", "fixtures", "loom_benchmark_patch_cases.py"), scripts], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /^FAIL/m);
});

test("sampling_check.py: the first visible token is compared with llama.cpp after the structural header Loom strips; real shifts still fail", () => {
  const r = spawnSync("python3", ["-B", path.join(root, "test", "fixtures", "sampling_check_cases.py"), scripts], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /^FAIL/m);
});

test("card_lib.py (apply_card_preload.py): no --parameter_mode=preload in the Quick start for hrx-loom >= 0.3; 0.2 packages unchanged", (t) => {
  const skills = path.join(os.homedir(), "Projects", "loom", ".agents", "skills");
  if (!fs.existsSync(path.join(skills, "loom-kb"))) return t.skip("no installed loom-skills (loom-kb registry)");
  const r = spawnSync("python3", ["-B", path.join(root, "test", "fixtures", "card_preload_cases.py"), path.join(scripts, "card"), skills], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /^FAIL/m);
});

test("apply_card_preload.py, apply_card_plain_perf.py then apply_card_decode_code.py turn orig into new", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "card-preload-"));
  const orig = path.join(root, "patches", "loom-benchmark", "orig");
  const files = ["perf.py", "card/card_lib.py", "card/make_info.py", "card/render_card.py"];
  fs.mkdirSync(path.join(dir, "card"));
  for (const f of files) fs.copyFileSync(path.join(orig, f), path.join(dir, f));
  for (const [apply, at] of [["apply_card_preload.py", "card"], ["apply_card_plain_perf.py", "card"], ["apply_card_decode_code.py", "."]]) {
    const r = spawnSync("python3", [path.join(root, "patches", "loom-benchmark", apply), path.join(dir, at)], { encoding: "utf-8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  }
  for (const f of files) assert.equal(fs.readFileSync(path.join(dir, f), "utf-8"), fs.readFileSync(path.join(scripts, f), "utf-8"), f);
});

test("decode_code card row (perf.py both engines, make_info.py, roofline, render) and the DSpark drafter name", (t) => {
  const skills = path.join(os.homedir(), "Projects", "loom", ".agents", "skills");
  if (!fs.existsSync(path.join(skills, "loom-kb"))) return t.skip("no installed loom-skills (loom-kb registry, flint card fixture)");
  const r = spawnSync("python3", ["-B", path.join(root, "test", "fixtures", "card_decode_code_cases.py"), scripts, skills], { encoding: "utf-8", timeout: 300_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /^FAIL/m);
});

test("bench_common.py ref_key: includes --override-kv (per-pass varloop) and multimodal mmproj fingerprint without changing plain text keys", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "refkey-"));
  const gguf = path.join(dir, "model.gguf");
  const mmA = path.join(dir, "mmproj-varloop-BF16.gguf");
  const mmB = path.join(dir, "mmproj-inkling-F16.gguf");
  fs.writeFileSync(gguf, "gguf-bytes");
  fs.writeFileSync(mmA, "varloop-bf16-projector");
  fs.writeFileSync(mmB, "inkling-f16-projector");
  const py = `
import os, sys, json, types
sc = types.ModuleType("shell_command"); sc.bash_command = lambda s: ["bash", "-c", s]; sys.modules["shell_command"] = sc
sys.modules["chat_probe"] = types.ModuleType("chat_probe")
sys.path.insert(0, ${JSON.stringify(scripts)})
import bench_common as bc
os.environ["LLAMA_GGUF"] = ${JSON.stringify(gguf)}
os.environ["LLAMA_CACHE_BUILD"] = "b1386"
for k in ("LLAMA_SPEC", "LLAMA_BASE_SPEC", "LLAMA_FILL_SPEC", "MMPROJ"):
    os.environ.pop(k, None)
text_body = {"prompt": [1, 2, 3], "n_predict": 16}
k_plain = bc.ref_key(text_body)
os.environ["MMPROJ"] = ${JSON.stringify(mmA)}
assert bc.ref_key(text_body) == k_plain, "plain text key unaffected by MMPROJ"
os.environ["LLAMA_SPEC"] = "--override-kv inkling2_loop.loop.count=int:1"
k_p1 = bc.ref_key(text_body)
os.environ["LLAMA_SPEC"] = "--override-kv inkling2_loop.loop.count=int:3"
k_p3 = bc.ref_key(text_body)
assert len({k_plain, k_p1, k_p3}) == 3, "override-kv must separate pass counts"
os.environ.pop("LLAMA_SPEC")
os.environ["LLAMA_BASE_SPEC"] = "--override-kv=inkling2_loop.loop.count=int:3"
assert bc.ref_key(text_body) == k_p3, "--override-kv= syntax normalizes identically"
mm_body = {"prompt": {"prompt_string": "hi", "multimodal_data": ["AAAA"]}, "n_predict": 16}
os.environ["MMPROJ"] = ${JSON.stringify(mmA)}
k_mmA = bc.ref_key(mm_body)
os.environ["MMPROJ"] = ${JSON.stringify(mmB)}
k_mmB = bc.ref_key(mm_body)
assert k_mmA != k_mmB, "different mmproj files must not collide in llama_cache"
print("OK")
`;
  const r = spawnSync("python3", ["-B", "-c", py], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^OK/m);
});

test("gates.sh spec_gate: records drafting at depths 1-3 with --dist, then drafting off, restores, compares each depth", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spec-gate-"));
  const log = path.join(dir, "log");
  const src = fs.readFileSync(path.join(scripts, "gates.sh"), "utf-8");
  const fn = src.slice(src.indexOf("spec_gate() {"), src.indexOf("\n}\n", src.indexOf("spec_gate() {")) + 3);
  const sh = `
set -u
log=${JSON.stringify(log)}
T=t_; S=/s; url=http://x; model=m; pkg=/p; L=http://l; level=dev
# Like _lib.sh: loom_down fills loom_argv from the running server and stops it; loom_up starts loom_argv (nothing when
# it is empty, which is how the first version of this gate left Loom down for every later gate).
loom_argv=(); running=(serve /p/model.json)
t_() { echo "run \${*}" >> "$log"; [ \${#running[@]} -gt 0 ] || { [ "$2" = record ] && return 7; }; return 0; }
loom_up() { [ \${#loom_argv[@]} -gt 0 ] || return 0; running=("\${loom_argv[@]}"); echo "up \${loom_argv[*]}" >> "$log"; }
loom_down() { [ \${#running[@]} -gt 0 ] && loom_argv=("\${running[@]}"); running=(); echo "down" >> "$log"; }
curl() { :; }
${fn}
spec_gate; echo "rc $?" >> "$log"; echo "after \${running[*]}" >> "$log"
`;
  const r = spawnSync("bash", ["-c", sh], { cwd: dir, encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  const lines = fs.readFileSync(log, "utf-8").trim().split("\n");
  const ups = lines.filter((l) => l.startsWith("up "));
  assert.deepEqual(ups, ["up serve /p/model_depth1.json", "up serve /p/model_depth2.json", "up serve /p/model_depth3.json", "up serve /p/model_target.json", "up serve /p/model.json"]);
  for (const d of [1, 2, 3]) {
    assert.ok(lines.includes(`run /s/spec_check.py card /p --depth ${d}`), lines.join("\n"));
    assert.ok(lines.includes(`run /s/spec_check.py record http://x m spec_draft_d${d}.jsonl --lean --dist 32`), lines.join("\n"));
    assert.ok(lines.some((l) => l.startsWith(`run /s/spec_check.py compare spec_target.jsonl spec_draft_d${d}.jsonl --metrics-file spec_metrics_d${d}.txt`)), lines.join("\n"));
  }
  assert.ok(lines.includes("run /s/spec_check.py record http://x m spec_target.jsonl --lean --dist 32"));
  assert.equal(lines.at(-2), "rc 0");
  assert.equal(lines.at(-1), "after serve /p/model.json", "Loom is back up on the original package for the later gates");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("bench_common.stream and scenarios.iter_sse_lines read SSE line-by-line without 512-byte first-token buffering", () => {
  const py = `
import http.server, json, socketserver, sys, threading, time, types, requests
sc = types.ModuleType("shell_command"); sc.bash_command = lambda s: ["bash", "-c", s]; sys.modules["shell_command"] = sc
sys.modules["chat_probe"] = types.ModuleType("chat_probe")
sys.path.insert(0, ${JSON.stringify(scripts)})
import bench_common as bc

class ThreadingServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True

EVENTS = [
    b'data: {"choices":[{"delta":{"content":"first"}}],"usage":null}\\n\\n',
    b'data: {"choices":[{"delta":{"content":" second"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2048,"completion_tokens":2}}\\n\\n',
    b'data: [DONE]\\n\\n',
]
GAP_S = 0.18

class PlainSSE(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"
    def log_message(self, *a): pass
    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        if n: self.rfile.read(n)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(EVENTS[0]); self.wfile.flush()
        time.sleep(GAP_S)
        self.wfile.write(EVENTS[1]); self.wfile.flush()
        self.wfile.write(EVENTS[2]); self.wfile.flush()

class ChunkedSSE(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        if n: self.rfile.read(n)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Connection", "close")
        self.end_headers()
        for i, ev in enumerate(EVENTS):
            self.wfile.write(f"{len(ev):x}\\r\\n".encode() + ev + b"\\r\\n")
            self.wfile.flush()
            if i == 0:
                time.sleep(GAP_S)
        self.wfile.write(b"0\\r\\n\\r\\n"); self.wfile.flush()

# Also extract iter_sse_lines from scripts/loom/scenarios.py cleanly without invoking its CLI top-level.
sc_src = open(${JSON.stringify(path.join(root, "scripts", "loom", "scenarios.py"))}).read()
sc_fn = sc_src[sc_src.index("def iter_sse_lines(r):"):sc_src.index("\\n\\ndef request(")]
sc_ns = {}
exec(sc_fn, sc_ns)
sc_iter = sc_ns["iter_sse_lines"]

for name, Handler in [("plain", PlainSSE), ("chunked", ChunkedSSE)]:
    srv = ThreadingServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        url = f"http://127.0.0.1:{port}"
        tok_times = []
        t0 = time.perf_counter()
        res = bc.stream(url, None, [{"role": "user", "content": "hi"}], 2, on_token=lambda ts: tok_times.append(ts - t0))
        assert res["status"] == 200, res
        assert res["text"] == "first second", res
        assert res["tokens"] == 2 and res["prompt_tokens"] == 2048, res
        assert res["ttft"] < GAP_S * 0.5, f"{name}: first token buffered! ttft={res['ttft']:.3f}s >= {GAP_S*0.5:.3f}s"
        assert len(tok_times) == 2 and (tok_times[1] - tok_times[0]) >= GAP_S * 0.75, f"{name}: token gap collapsed: {tok_times}"

        # Verify scenarios.py iter_sse_lines also yields first event immediately before GAP_S.
        t1 = time.perf_counter()
        sc_times = []
        with requests.post(url + "/v1/chat/completions", json={"stream": True}, stream=True, timeout=5) as r:
            for line in sc_iter(r):
                if line.startswith(b"data: {"):
                    sc_times.append(time.perf_counter() - t1)
        assert len(sc_times) == 2 and sc_times[0] < GAP_S * 0.5, f"{name} scenarios: buffered! {sc_times}"
    finally:
        srv.shutdown()
print("SSE_OK")
`;
  const r = spawnSync("python3", ["-B", "-c", py], { encoding: "utf-8", timeout: 20_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^SSE_OK/m);
});
