#!/usr/bin/env python3
"""Detached box-side trial runner (stdlib Python 3 only; zero credentials, zero decisions).

Launched via `setsid nohup python3 box-worker.py <batchDir> </dev/null >>worker.log 2>&1 &`.
Holds an exclusive flock on `<lockFile>` for the duration of the batch, executes perf ABBA pairs,
guards, and optional profiles for each trial in `manifest.json`, writes raw samples/logs/done
markers atomically to disk, enforces a hard stop time (`stopAt`), and reaps every process group
and `LOOM_PROC_TAGS`-tagged server it starts on step exit, timeout, deadline, or SIGTERM.
"""

from __future__ import annotations

import datetime
import fcntl
import glob
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

TAG_VAR = "LOOM_PROC_TAGS"
STOPPING = False
ACTIVE_PROC: subprocess.Popen | None = None
ACTIVE_TAG: str | None = None


def utc_now() -> str:
    return datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")


def parse_iso_ts(s: str | None) -> float | None:
    if not s:
        return None
    s = s.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    return datetime.datetime.fromisoformat(s).timestamp()


def atomic_write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def tagged_pids(tag: str) -> list[int]:
    me = os.getpid()
    pids: list[int] = []
    for env_file in glob.glob("/proc/[0-9]*/environ"):
        try:
            pid = int(env_file.split("/")[2])
            if pid == me:
                continue
            raw = Path(env_file).read_bytes()
            for entry in raw.split(b"\x00"):
                if entry.startswith((TAG_VAR + "=").encode()):
                    vals = entry.split(b"=", 1)[1].decode("utf-8", "ignore").split(":")
                    if tag in vals:
                        pids.append(pid)
                    break
        except OSError:
            continue
    return pids


def reap_tag(tag: str, grace_s: float = 2.0) -> None:
    pids = tagged_pids(tag)
    if not pids:
        return
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    deadline = time.time() + grace_s
    while time.time() < deadline:
        if not tagged_pids(tag):
            return
        time.sleep(0.1)
    for pid in tagged_pids(tag):
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass


def kill_proc_and_tag(proc: subprocess.Popen | None, tag: str | None) -> None:
    if proc is not None and proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except OSError:
            pass
        try:
            proc.wait(timeout=2.5)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                pass
            try:
                proc.wait(timeout=2.0)
            except subprocess.TimeoutExpired:
                pass
    if tag:
        reap_tag(tag)


def handle_signal(signum: int, _frame) -> None:
    global STOPPING
    STOPPING = True
    kill_proc_and_tag(ACTIVE_PROC, ACTIVE_TAG)


def read_gpu_temp_c() -> float | None:
    for p in sorted(glob.glob("/sys/class/drm/card*/device/hwmon/hwmon*/temp1_input")):
        try:
            return int(Path(p).read_text().strip()) / 1000.0
        except OSError:
            continue
    return None


def wait_cool(max_c: float, stop_ts: float | None) -> float | None:
    if max_c <= 0:
        return None
    for _ in range(18):
        if STOPPING:
            return None
        if stop_ts is not None and time.time() >= stop_ts:
            return None
        t = read_gpu_temp_c()
        if t is None or t < max_c:
            return t
        time.sleep(5)
    return read_gpu_temp_c()


def parse_last_json(text: str) -> dict | None:
    for line in reversed(text.splitlines()):
        s = line.strip()
        if s.startswith("{") and s.endswith("}"):
            try:
                obj = json.loads(s)
                if isinstance(obj, dict):
                    return obj
            except json.JSONDecodeError:
                continue
    return None


def run_step(cmd: str, cwd: str, env_extra: dict, tag: str, timeout_s: float, log_path: Path) -> tuple[int, dict, float, bool]:
    global ACTIVE_PROC, ACTIVE_TAG
    env = dict(os.environ)
    # Strip any accidental credentials; box worker runs completely credential-free.
    for k in list(env.keys()):
        if any(tok in k.upper() for tok in ("API_KEY", "HF_TOKEN", "HUGGING_FACE", "AUTH_TOKEN", "GATEWAY")):
            env.pop(k, None)
    for k, v in (env_extra or {}).items():
        if v is not None:
            env[str(k)] = str(v)
    prev_tags = env.get(TAG_VAR, "")
    env[TAG_VAR] = f"{prev_tags}:{tag}" if prev_tags else tag

    t0 = time.time()
    timed_out = False
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with open(log_path, "wb") as lf:
        ACTIVE_TAG = tag
        proc = subprocess.Popen(
            ["bash", "-c", cmd],
            cwd=cwd,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=lf,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        ACTIVE_PROC = proc
        try:
            rc = proc.wait(timeout=max(1.0, timeout_s))
        except subprocess.TimeoutExpired:
            timed_out = True
            kill_proc_and_tag(proc, tag)
            rc = 124
        finally:
            kill_proc_and_tag(proc, tag)
            ACTIVE_PROC = None
            ACTIVE_TAG = None

    elapsed = round(time.time() - t0, 2)
    out_text = log_path.read_text(encoding="utf-8", errors="replace")
    parsed = parse_last_json(out_text) or {}
    metrics = {k: v for k, v in parsed.items() if isinstance(v, (int, float)) and not isinstance(v, bool)}
    return rc, metrics, elapsed, timed_out


def main() -> int:
    if len(sys.argv) < 2:
        print("usage: box-worker.py <batchDir>", file=sys.stderr)
        return 2
    batch_dir = Path(sys.argv[1]).resolve()
    manifest_path = batch_dir / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    batch_id = manifest["batchId"]
    lock_file = Path(manifest.get("lockFile") or (batch_dir.parent / "gpu.lock"))
    lock_file.parent.mkdir(parents=True, exist_ok=True)
    stop_ts = parse_iso_ts(manifest.get("stopAt"))
    max_start_c = float(manifest.get("maxStartC", 60))
    step_timeout_s = float(manifest.get("stepTimeoutS", 1200))
    cwd = manifest.get("cwd") or str(batch_dir)

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    # Exclusive box-side GPU lock: refuse to start if another worker owns this box.
    lock_fd = open(lock_file, "a+", encoding="utf-8")
    try:
        fcntl.flock(lock_fd.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print(f"box-worker: {lock_file} is already locked by another worker", file=sys.stderr)
        lock_fd.close()
        return 11

    lock_fd.seek(0)
    lock_fd.truncate()
    lock_fd.write(json.dumps({"batchId": batch_id, "pid": os.getpid(), "startedAt": utc_now(), "stopAt": manifest.get("stopAt")}) + "\n")
    lock_fd.flush()
    atomic_write_json(batch_dir / "worker.state.json", {"batchId": batch_id, "pid": os.getpid(), "startedAt": utc_now(), "stopAt": manifest.get("stopAt")})

    completed: list[str] = []
    skipped: list[str] = []
    stopped_reason = "completed"

    def remaining_s() -> float:
        if stop_ts is None:
            return step_timeout_s
        return stop_ts - time.time()

    try:
        for tr in manifest.get("trials", []):
            trial = tr["trial"]
            tdir = batch_dir / trial
            tdir.mkdir(parents=True, exist_ok=True)
            samples_path = tdir / "samples.jsonl"
            done_path = tdir / "done.json"

            if done_path.exists():
                completed.append(trial)
                continue
            if STOPPING:
                stopped_reason = "cancelled"
                skipped.append(trial)
                continue
            if stop_ts is not None and remaining_s() <= 1.0:
                stopped_reason = "deadline"
                skipped.append(trial)
                continue

            trial_status = "done"
            step_idx = 0

            def record_sample(rec: dict) -> None:
                with open(samples_path, "a", encoding="utf-8") as sf:
                    sf.write(json.dumps(rec) + "\n")

            def check_stop() -> bool:
                nonlocal stopped_reason, trial_status
                if STOPPING:
                    stopped_reason = "cancelled"
                    trial_status = "cancelled"
                    return True
                if stop_ts is not None and remaining_s() <= 1.0:
                    stopped_reason = "deadline"
                    trial_status = "deadline"
                    return True
                return False

            # 1. Perf ABBA pairs (raw samples only; no keep/reject decisions on the box).
            pairs = int(tr.get("pairs", 3))
            perf_champ = tr.get("perfChampCmd")
            perf_trial = tr.get("perfTrialCmd")
            if perf_champ and perf_trial:
                for pair in range(1, pairs + 1):
                    if check_stop():
                        break
                    order = [("champ", perf_champ), ("trial", perf_trial)] if pair % 2 == 1 else [("trial", perf_trial), ("champ", perf_champ)]
                    for arm, cmd in order:
                        if check_stop():
                            break
                        temp_c = wait_cool(max_start_c, stop_ts)
                        if check_stop():
                            break
                        step_idx += 1
                        tag = f"async-{batch_id}-{trial}-p{pair}-{arm}"
                        eff_timeout = min(step_timeout_s, max(1.0, remaining_s()))
                        log_file = tdir / f"perf_p{pair}_{arm}.log"
                        rc, metrics, elapsed, timed_out = run_step(cmd, cwd, tr.get("env") or {}, tag, eff_timeout, log_file)
                        record_sample({
                            "ts": utc_now(),
                            "kind": "perf",
                            "pair": pair,
                            "arm": arm,
                            "code": rc,
                            "s": elapsed,
                            "timedOut": timed_out,
                            "tempC": temp_c,
                            "metrics": metrics,
                            "log": log_file.name,
                        })
                        if timed_out and stop_ts is not None and remaining_s() <= 1.0:
                            stopped_reason = "deadline"
                            trial_status = "deadline"
                            break

            # 2. Guards (ABBA pairs per guard).
            for g in tr.get("guards") or []:
                if check_stop():
                    break
                gname = g["name"]
                gpairs = int(g.get("pairs", 2))
                for pair in range(1, gpairs + 1):
                    if check_stop():
                        break
                    order = [("champ", g["champCmd"]), ("trial", g["trialCmd"])] if pair % 2 == 1 else [("trial", g["trialCmd"]), ("champ", g["champCmd"])]
                    for arm, cmd in order:
                        if check_stop():
                            break
                        temp_c = wait_cool(max_start_c, stop_ts)
                        if check_stop():
                            break
                        step_idx += 1
                        tag = f"async-{batch_id}-{trial}-g{gname}-p{pair}-{arm}"
                        eff_timeout = min(step_timeout_s, max(1.0, remaining_s()))
                        log_file = tdir / f"guard_{gname}_p{pair}_{arm}.log"
                        rc, metrics, elapsed, timed_out = run_step(cmd, cwd, tr.get("env") or {}, tag, eff_timeout, log_file)
                        record_sample({
                            "ts": utc_now(),
                            "kind": "guard",
                            "guard": gname,
                            "pair": pair,
                            "arm": arm,
                            "code": rc,
                            "s": elapsed,
                            "timedOut": timed_out,
                            "tempC": temp_c,
                            "metrics": metrics,
                            "log": log_file.name,
                        })

            # 3. Optional profile command.
            prof_cmd = tr.get("profileCmd")
            if prof_cmd and not check_stop():
                temp_c = wait_cool(max_start_c, stop_ts)
                if not check_stop():
                    tag = f"async-{batch_id}-{trial}-profile"
                    eff_timeout = min(step_timeout_s, max(1.0, remaining_s()))
                    log_file = tdir / "profile.log"
                    rc, metrics, elapsed, timed_out = run_step(prof_cmd, cwd, tr.get("env") or {}, tag, eff_timeout, log_file)
                    record_sample({
                        "ts": utc_now(),
                        "kind": "profile",
                        "code": rc,
                        "s": elapsed,
                        "timedOut": timed_out,
                        "tempC": temp_c,
                        "metrics": metrics,
                        "log": log_file.name,
                    })

            atomic_write_json(done_path, {
                "batchId": batch_id,
                "trial": trial,
                "status": trial_status,
                "finishedAt": utc_now(),
            })
            if trial_status == "done":
                completed.append(trial)
            else:
                skipped.append(trial)
    finally:
        atomic_write_json(batch_dir / "batch.done.json", {
            "batchId": batch_id,
            "pid": os.getpid(),
            "stoppedReason": stopped_reason,
            "completed": completed,
            "skipped": skipped,
            "finishedAt": utc_now(),
        })
        try:
            fcntl.flock(lock_fd.fileno(), fcntl.LOCK_UN)
        except OSError:
            pass
        lock_fd.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
