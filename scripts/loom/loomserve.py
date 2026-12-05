"""Start one loom-serve for one package, and stop exactly that server.

Shared by the harness's perf, gate and profile scripts. The server runs in its own process group on a free port,
and is stopped by signalling that group only: never by name, so another run's server on the same machine is never
touched (the Inkling session's bench_fast.py killed every loom-serve on the machine). On Windows the server gets its
own process group and is stopped with `taskkill /T` on its own pid, which ends only its own process tree.

Defaults follow the Inkling benchmarks: fixed pool backing, 8 workers, the active-wait device URI (a parked CPU
leaves the memory fabric clocks low on Strix Halo; see loom-setup/scripts/serve.sh).
"""
import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.request

DEVICE = "amdgpu://?completion_spin_ns=4294967295"
DEFAULT_ARGS = ["--pool_backing=fixed"]
PROFILE_ARGS = [
    "--device_profiling_mode=dispatch-events,executable-metadata",
    "--device_profiling_flush_interval_ms=5",
    "--print_device_statistics",
]


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def model_id(pkg):
    with open(os.path.join(pkg, "llm_config.json")) as f:
        return json.load(f)["model_id"]


def long_doc(doc, n):
    """A real-text document of about n tokens, for any n. bench_common.doc() serves 1000-32000 (prefixes of the
    shipped documents); a longer one is the 32k document repeated and cut to length. No nonce, so it is the same in
    both arms of an A/B; no prefix-cache reuse inside one request, so a repeat costs the same as fresh text."""
    if n <= 32000:
        return doc(n)
    base = doc(32000)
    reps = -(-n // 32000)
    text = "\n\n".join([base] * reps)
    return text[: int(len(base) * n / 32000)]


def skills_scripts():
    """The loom-benchmark scripts directory (bench_common, compare.py, c4_steady.py)."""
    d = os.environ.get("LOOM_BENCH_SCRIPTS") or os.path.join(os.environ.get("LOOM_SKILLS", ""), "loom-benchmark", "scripts")
    if not os.path.isfile(os.path.join(d, "bench_common.py")):
        sys.exit(f"loom-benchmark scripts not found at {d!r}: set LOOM_SKILLS (the .agents/skills directory) or LOOM_BENCH_SCRIPTS")
    return d


class Server:
    def __init__(self, pkg, log_path, extra_args=(), venv=None, ready_timeout=900, model_file=None):
        self.pkg = os.path.abspath(pkg)
        self.log_path = log_path
        self.port = free_port()
        self.url = f"http://127.0.0.1:{self.port}"
        venv = venv or os.environ.get("LOOM_VENV") or os.path.expanduser("~/loom/.venv")
        exe = os.path.join(venv, "Scripts", "loom-serve.exe") if os.name == "nt" else os.path.join(venv, "bin", "loom-serve")
        # A different server binary (tests use a fake; its name must not look like a real loom-serve to anyone
        # checking the process list for GPU work).
        exe = os.environ.get("LOOM_SERVE_BIN") or exe
        serve_args = os.environ.get("LOOM_SERVE_ARGS")
        args = serve_args.split() if serve_args else list(DEFAULT_ARGS)
        # model_file: a deployment file that points at the package's model.json (e.g. to pin the draft depth).
        self.cmd = [exe, f"--model={model_file or os.path.join(self.pkg, 'model.json')}", f"--listen=127.0.0.1:{self.port}",
                    "--workers=8", f"--device={DEVICE}", *args, *extra_args]
        self.ready_timeout = ready_timeout
        self.proc = None
        self.log = None

    def __enter__(self):
        # The server runs in its own process group, so a SIGTERM to this script (a stopped trial, a box command whose
        # connection closed) would leave it running: turn the signal into an exit, which stops it in __exit__.
        if threading.current_thread() is threading.main_thread() and signal.getsignal(signal.SIGTERM) is signal.SIG_DFL:
            signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))
        self.log = open(self.log_path, "w")
        if os.name == "nt":
            self.proc = subprocess.Popen(self.cmd, stdout=self.log, stderr=subprocess.STDOUT, creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
        else:
            self.proc = subprocess.Popen(self.cmd, stdout=self.log, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            return self._wait_ready()
        except BaseException:
            # __exit__ does not run when __enter__ raises: stop the server here, or it outlives this script.
            self.__exit__(None, None, None)
            raise

    def _wait_ready(self):
        t0 = time.time()
        while time.time() - t0 < self.ready_timeout:
            if self.proc.poll() is not None:
                raise RuntimeError(f"loom-serve exited with {self.proc.returncode} before it was ready:\n{self.tail()}")
            try:
                st = urllib.request.urlopen(self.url + "/v1/status", timeout=2).read().decode()
                if '"failed"' in st:
                    err_summary = ""
                    try:
                        j = json.loads(st)
                        for m in j.get("data") or []:
                            e = (m.get("loom") or {}).get("error")
                            if isinstance(e, dict) and (e.get("message") or e.get("code") is not None):
                                err_summary = f" [code={e.get('code')}: {e.get('message')}]"
                                break
                    except Exception:
                        pass
                    raise RuntimeError(f"model registration failed{err_summary}:\n{st[:1200]}\nserver log:\n{self.tail(800)}\nregistration error{err_summary}")
                if '"ready"' in st:
                    self.ready_s = time.time() - t0
                    return self
            except (OSError, ValueError):
                pass
            time.sleep(1)
        raise RuntimeError(f"loom-serve was not ready after {self.ready_timeout}s:\n{self.tail()}")

    def tail(self, n=3000):
        try:
            with open(self.log_path, errors="replace") as f:
                return f.read()[-n:]
        except OSError:
            return ""

    def __exit__(self, *exc):
        if self.proc and self.proc.poll() is None and os.name == "nt":
            # CTRL_BREAK first so loom-serve can shut down cleanly and print its statistics; then its own tree only.
            try:
                self.proc.send_signal(signal.CTRL_BREAK_EVENT)
                self.proc.wait(timeout=30)
            except (subprocess.TimeoutExpired, OSError, ValueError):
                subprocess.run(["taskkill", "/PID", str(self.proc.pid), "/T", "/F"], capture_output=True)
                self.proc.wait(timeout=10)
        elif self.proc and self.proc.poll() is None:
            pgid = os.getpgid(self.proc.pid)
            os.killpg(pgid, signal.SIGTERM)
            try:
                self.proc.wait(timeout=30)
            except subprocess.TimeoutExpired:
                os.killpg(pgid, signal.SIGKILL)
                self.proc.wait(timeout=10)
        if self.log:
            self.log.close()
        return False
