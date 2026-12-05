#!/usr/bin/env python3
"""A deterministic stand-in for loom-serve, for testing the harness's scenario script without a GPU.

Answers /v1/status and streamed /v1/chat/completions. The reply is a function of the prompt only, so a correct
server gives the same text alone and concurrently. FAKE_SERVE_MODE injects the failures the scenarios must catch:
  ok                  correct
  corrupt-concurrent  a request that overlaps another is garbled from its first token
  hang-concurrent     a request that overlaps another stops sending (a GPU hang)
  late-tie            requests overlapping another differ only after 60 characters (a legitimate near-tie flip)
  die-after-cancel    the server exits when a client disconnects mid-stream
  crash-concurrent    a request arriving while another decodes logs a device failure and the server stops serving
                      (what the Inkling champion did on the Windows lab machine)
  failed-registration /v1/status reports the model's registration failed (the server keeps running: the qwen35 t68
                      audit's start_srv leaked such servers)
"""
import hashlib
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

listen = next(a.split("=", 1)[1] for a in sys.argv if a.startswith("--listen="))
host, port = listen.rsplit(":", 1)
mode = os.environ.get("FAKE_SERVE_MODE", "ok")
active = 0
overlapped = set()
lock = threading.Lock()


def words(prompt, n):
    h = hashlib.sha256(prompt.encode()).hexdigest()
    return [f"w{h[i % 60:i % 60 + 4]}" for i in range(n)]


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        body = json.dumps({"status": "failed" if mode == "failed-registration" else "ready"}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        global active
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if mode == "crash-concurrent" and active > 0:
            print("IREE HAL device event: type=driver_failure severity=error sequence=0", flush=True)
            print(' driver_failure: status=DATA_LOSS(15) backend_result=0x9 message="kernel_queue_refresh_status"', flush=True)
            os._exit(1)
        prompt = req["messages"][-1]["content"]
        if req.get("stream") is False:   # a plain JSON reply (the numeric gate's driver asks for one)
            out = " ".join(words(prompt, req.get("max_tokens", 16)))
            body = json.dumps({"choices": [{"message": {"content": out}, "finish_reason": "length"}], "usage": {"prompt_tokens": len(prompt.split())}}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        me = object()
        with lock:
            active += 1
            if active > 1:
                overlapped.update(t for t in list(overlapped) + [me])
                overlapped.add(me)
                overlapped.add("any")
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        out = words(prompt, req.get("max_tokens", 16))
        try:
            for i, w in enumerate(out):
                time.sleep(0.02)
                together = active > 1 or me in overlapped
                if together and mode == "hang-concurrent":
                    time.sleep(3600)
                if together and mode == "corrupt-concurrent":
                    w = "XX"
                if together and mode == "late-tie" and i >= 12:
                    w = "tie"
                piece = (" " if i else "") + w
                self.wfile.write(b"data: " + json.dumps({"choices": [{"delta": {"content": piece}}]}).encode() + b"\n\n")
                self.wfile.flush()
            self.wfile.write(b"data: " + json.dumps({"choices": [{"delta": {}, "finish_reason": "length"}]}).encode() + b"\n\n")
            self.wfile.write(b"data: [DONE]\n\n")
        except (BrokenPipeError, ConnectionResetError):
            if mode == "die-after-cancel":
                os._exit(3)
        finally:
            with lock:
                active -= 1


ThreadingHTTPServer((host, int(port)), H).serve_forever()
