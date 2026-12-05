// Local job hygiene tests:
//   (1) LOOM_PROC_TAGS reaper runs at local job end: a setsid/new-session background survivor spawned inside a local
//       job is automatically reaped when the job finishes cleanly (never survives as an orphan under systemd).
//   (2) checkTmpSpace refuses when /tmp < 8 GiB free, warns when < 16 GiB, passes when >= 16 GiB.
//   (3) scratchDir creates the disk-backed directory and exports TMPDIR & LOOM_SCRATCH_DIR to local jobs.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/local-job-hygiene.test.ts

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { JobStore, checkTmpSpace } from "../lib/jobs.ts";

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e.code === "EPERM";
  }
}

test("local job reaps setsid/new-session orphan survivors via LOOM_PROC_TAGS at normal job exit", async () => {
  if (process.platform !== "linux") return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "loom-local-reap-"));
  const pidFile = path.join(tmp, "orphan.pid");
  const scratchDir = path.join(tmp, "disk-scratch");
  const envFile = path.join(tmp, "env.txt");
  try {
    const store = new JobStore(path.join(tmp, "jobs"), Date.now, false);
    store.start({
      name: "leak-test",
      cwd: tmp,
      systemdRun: false,
      scratchDir,
      // Spawn a new-session survivor (like loom-serve started with start_new_session=True) and exit immediately!
      cmd: `printf "%s|%s\n" "$TMPDIR" "$LOOM_SCRATCH_DIR" > ${JSON.stringify(envFile)}; setsid sleep 120 </dev/null >/dev/null 2>&1 & echo $! > ${JSON.stringify(pidFile)}; sleep 0.2`,
    });

    const until = Date.now() + 15_000;
    while (Date.now() < until) {
      const st = store.status("leak-test");
      if (st && st.state !== "running") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const finalSt = store.status("leak-test");
    assert.equal(finalSt?.state, "done", `expected done, got ${finalSt?.state}: ${store.tail("leak-test")}`);

    const orphanPid = Number(fs.readFileSync(pidFile, "utf-8").trim());
    assert.ok(Number.isFinite(orphanPid) && orphanPid > 1, "orphan pid should have been recorded");
    assert.equal(pidAlive(orphanPid), false, `setsid orphan pid ${orphanPid} MUST be reaped at job end`);

    // Verify disk-backed scratchDir was created and exported as TMPDIR & LOOM_SCRATCH_DIR
    assert.equal(fs.existsSync(scratchDir), true);
    assert.equal(fs.readFileSync(envFile, "utf-8").trim(), `${scratchDir}|${scratchDir}`);
  } finally {
    // Safety cleanup in case of failure
    try {
      const p = Number(fs.readFileSync(pidFile, "utf-8").trim());
      if (p > 1) process.kill(p, "SIGKILL");
    } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("checkTmpSpace refuses below 8 GiB, warns below 16 GiB, and passes above 16 GiB", () => {
  const mk = (freeGiB: number, totalGiB = 63) => () => ({
    bsize: 4096,
    bavail: Math.round((freeGiB * 2 ** 30) / 4096),
    blocks: Math.round((totalGiB * 2 ** 30) / 4096),
  });
  const low = checkTmpSpace({ dir: "/tmp", minFreeGiB: 8, statfs: mk(4.2) });
  assert.equal(low.ok, false);
  assert.match(low.error ?? "", /4\.2 GiB free \(< 8 GiB/);

  const warn = checkTmpSpace({ dir: "/tmp", minFreeGiB: 8, warnFreeGiB: 16, statfs: mk(11.5) });
  assert.equal(warn.ok, true);
  assert.match(warn.warn ?? "", /WARNING.*11\.5 GiB/);

  const ok = checkTmpSpace({ dir: "/tmp", minFreeGiB: 8, warnFreeGiB: 16, statfs: mk(45.0) });
  assert.equal(ok.ok, true);
  assert.equal(ok.warn, undefined);

  // resolveConfig sets disk-backed default scratchDir outside /tmp
  const cfg = resolveConfig({}, { cwd: "/tmp/ws", home: "/home/tester" });
  assert.equal(cfg.jobs.scratchDir, "/home/tester/.cache/loom-scratch");
  assert.equal(cfg.jobs.minTmpFreeGiB, 8);
});
