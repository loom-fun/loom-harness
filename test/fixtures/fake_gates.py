#!/usr/bin/env python3
"""A stand-in for the loom-benchmark skill's gates.sh, for scripts/loom/serve_run.py's test: it checks the server it was
given, then (FAKE_GATES_RESTART=1) does what gates.sh's spec gate does, one model at a time: stops the loom-serve on the
URL's port and starts the same command line again in the background, which outlives this script. It writes what it saw
to OUT (JSON) and exits with FAKE_GATES_EXIT.

usage: fake_gates.py PKG URL OUT
"""
import json
import os
import signal
import subprocess
import sys
import time
import urllib.request

pkg, url, out = sys.argv[1:4]
port = url.rsplit(":", 1)[1]
seen = {"url": url, "env_url": os.environ.get("LOOM_URL"), "llamacpp": os.environ.get("LLAMACPP_DIR"), "pkg": pkg}
seen["status"] = json.loads(urllib.request.urlopen(url + "/v1/status", timeout=5).read())["status"]   # the fake server's status


def server_pid():
    for p in os.listdir("/proc"):
        if p.isdigit():
            try:
                cl = open(f"/proc/{p}/cmdline", "rb").read().split(b"\0")
            except OSError:
                continue
            if f"--listen=127.0.0.1:{port}".encode() in cl and open(f"/proc/{p}/stat").read().rsplit(")", 1)[1].split()[0] != "Z":
                return int(p), [x.decode() for x in cl if x]
    return None, None


pid, argv = server_pid()
seen["first_pid"] = pid
if os.environ.get("FAKE_GATES_RESTART") == "1":
    os.kill(pid, signal.SIGTERM)
    for _ in range(100):
        if server_pid()[0] is None:
            break
        time.sleep(0.1)
    p = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    seen["restarted_pid"] = p.pid
    for _ in range(100):
        try:
            urllib.request.urlopen(url + "/v1/status", timeout=1)
            break
        except OSError:
            time.sleep(0.1)
json.dump(seen, open(out, "w"))
if os.environ.get("FAKE_GATES_SLEEP"):   # a long gate: the wrapper is stopped meanwhile
    time.sleep(float(os.environ["FAKE_GATES_SLEEP"]))
sys.exit(int(os.environ.get("FAKE_GATES_EXIT", "0")))
