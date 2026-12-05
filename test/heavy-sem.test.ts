import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const SEM_SCRIPT = path.resolve(import.meta.dirname, "..", "scripts", "heavy-sem.sh");

test("heavy-sem.sh strictly enforces max 2 concurrent slots across 4 simultaneous heavy commands", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-sem-test-"));
  const logFile = path.join(dir, "events.log");
  try {
    const workerCmd = `
      echo "START $$" >> "${logFile}"
      sleep 0.35
      echo "END $$" >> "${logFile}"
    `;
    const procs = [0, 1, 2, 3].map(() =>
      spawn("bash", [SEM_SCRIPT, "--slots", "2", "--min-free-gib", "1", "--", "bash", "-c", workerCmd], {
        env: { ...process.env, LOOM_HEAVY_SEM_DIR: dir, LOOM_HEAVY_SEM_HELD: "0" },
        stdio: "pipe",
      }),
    );
    const codes = await Promise.all(procs.map((p) => new Promise<number>((res) => p.on("close", (c) => res(c ?? 1)))));
    assert.deepEqual(codes, [0, 0, 0, 0]);

    const lines = fs.readFileSync(logFile, "utf-8").trim().split("\n");
    let active = 0;
    let maxActive = 0;
    for (const ln of lines) {
      if (ln.startsWith("START ")) active++;
      else if (ln.startsWith("END ")) active--;
      if (active > maxActive) maxActive = active;
    }
    assert.equal(lines.length, 8);
    assert.ok(maxActive <= 2, `Expected max concurrency <= 2, observed ${maxActive}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("heavy-sem.sh enforces MemAvailable floor (waits/times out when MemAvailable < min_free_gib)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-sem-ram-"));
  try {
    const r = spawnSync("bash", [SEM_SCRIPT, "--slots", "2", "--min-free-gib", "999999", "--timeout-sec", "1", "--", "echo", "should_not_run"], {
      env: { ...process.env, LOOM_HEAVY_SEM_DIR: dir, LOOM_HEAVY_SEM_HELD: "0" },
      encoding: "utf-8",
    });
    assert.equal(r.status, 124);
    assert.doesNotMatch(r.stdout, /should_not_run/);
    assert.match(r.stderr, /TIMEOUT.*min_free=999999GiB/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
