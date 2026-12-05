"""Serve a package, run a command against it, and stop the server: for commands that expect a running loom-serve, such as
the loom-benchmark skill's gates.sh (loom_finish's gates-full).

    serve_run.py PKG [--log FILE] [--ready-timeout S] -- CMD [ARGS...]

loom-serve starts on PKG on a free port with the trial runner's flags (loomserve.Server: fixed pool backing, 8 workers,
the active-wait device URI, LOOM_SERVE_ARGS, LOOM_VENV), and CMD runs once it is ready. "@URL@" in CMD's arguments
becomes the server's URL (not {url}: a harness command template would take that for a placeholder), which is also
exported as LOOM_URL. The exit code is CMD's. Whatever happens, the server this
script started is stopped: its own process group, and a copy of it that CMD restarted (gates.sh stops the server on
its port and starts the same command line again, one model at a time: that copy is no child of this script). A
restarted copy is recognised by its command line, which names this script's own port. Nothing else is touched.
Hold the GPU around it: loom-pi gpu run local --priority quality --timing -- python3 serve_run.py ...
"""
import argparse
import os
import signal
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from loomserve import Server  # noqa: E402


def restarted_copies(args):
    """Live processes of this user whose command line ends with `args` (a server's arguments after its executable)."""
    out = []
    for p in os.listdir("/proc"):
        if not p.isdigit() or int(p) == os.getpid():
            continue
        try:
            if os.stat(f"/proc/{p}").st_uid != os.getuid():
                continue
            with open(f"/proc/{p}/cmdline", "rb") as f:
                cl = [x.decode(errors="replace") for x in f.read().split(b"\0") if x]
        except OSError:
            continue
        if len(cl) >= len(args) and cl[-len(args):] == args:
            out.append(int(p))
    return out


def stop(pids, grace_s=30):
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    t0 = time.time()
    while time.time() - t0 < grace_s and any(alive(p) for p in pids):
        time.sleep(0.2)
    for pid in pids:
        if alive(pid):
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass


def alive(pid):
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    try:  # a zombie (an exited child of someone else) holds no server
        with open(f"/proc/{pid}/stat") as f:
            return f.read().rsplit(")", 1)[1].split()[0] != "Z"
    except OSError:
        return False


def main():
    argv = sys.argv[1:]
    if "--" not in argv:
        sys.exit(__doc__)
    i = argv.index("--")
    ap = argparse.ArgumentParser()
    ap.add_argument("pkg")
    ap.add_argument("--log", default=None)
    ap.add_argument("--ready-timeout", type=int, default=900)
    a = ap.parse_args(argv[:i])
    cmd = argv[i + 1:]
    if not cmd:
        sys.exit(__doc__)
    log = a.log or os.path.join(os.path.dirname(os.path.abspath(a.pkg)), f"serve_run-{os.path.basename(os.path.abspath(a.pkg))}.log")
    server = Server(a.pkg, log, ready_timeout=a.ready_timeout)
    server_args = server.cmd[1:]
    code = 1
    try:
        with server as s:
            print(f"serve_run: loom-serve ready on {s.url} (pid {s.proc.pid}, {s.ready_s:.0f} s); running {' '.join(cmd)[:200]}", flush=True)
            env = {**os.environ, "LOOM_URL": s.url}
            # Its own process group: if this script is stopped (a SIGTERM becomes an exit in loomserve.Server), the
            # command and everything it started stop too, instead of running on against a stopped server.
            child = subprocess.Popen([x.replace("@URL@", s.url) for x in cmd], env=env, start_new_session=True)
            try:
                code = child.wait()
            finally:
                if child.poll() is None:
                    os.killpg(child.pid, signal.SIGTERM)
                    try:
                        child.wait(timeout=30)
                    except subprocess.TimeoutExpired:
                        os.killpg(child.pid, signal.SIGKILL)
    finally:
        copies = restarted_copies(server_args)
        if copies:
            print(f"serve_run: stopping the restarted server copy {copies}", flush=True)
            stop(copies)
    print(f"serve_run: exit {code}", flush=True)
    sys.exit(code if code >= 0 else 128 - code)


if __name__ == "__main__":
    main()
