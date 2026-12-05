// Package GC protection tests (t240/t241 root-cause fix):
//   1. pinPackage / unpinPackage + dead-PID / TTL auto-expiry.
//   2. referencedPackageNames protects packages referenced by running jobs or active GPU lock holders.
//   3. End-to-end loomTry: when an older champion's package is pinned (in-flight card/release job) and a newer
//      champion is kept, gc() keeps the pinned package on disk; once unpinned, the next gc() prunes it cleanly.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/pkgpin.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner, type Runner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import type { Probe } from "../lib/gpu.ts";
import { Ledger } from "../lib/ledger.ts";
import { pinPackage, pinnedPackageNames, protectedPackageNames, referencedPackageNames, unpinPackage } from "../lib/pkgpin.ts";
import { loomTry, type TrialDeps } from "../lib/trial.ts";

const quiet: Probe = {
  procs: async () => [],
  busy: () => [2],
  tempC: () => 50,
  exists: () => false,
  memAvailableBytes: () => 90 * 2 ** 30,
};

test("pinPackage protects until unpinned, dead-PID, or TTL expiry; referencedPackageNames tracks running jobs & GPU holders", () => {
  const sd = fs.mkdtempSync(path.join(os.tmpdir(), "loom-pkgpin-"));
  try {
    // 1. Live pin protects ca9650535a; dead-PID pin is auto-cleaned
    pinPackage(sd, "/ws/.loom-distro/pkgs/ca9650535a", "card-t240", { pid: 1001 });
    pinPackage(sd, "/ws/.loom-distro/pkgs/deadpkg123", "stale-job", { pid: 9999 });
    const alive = (pid: number) => pid === 1001;
    assert.deepEqual(pinnedPackageNames(sd, { alive }), ["ca9650535a"]);
    assert.equal(fs.existsSync(path.join(sd, "pkg-pins", "stale-job.json")), false, "dead-PID pin should be auto-removed");

    // TTL expiry also auto-cleans
    const now0 = 1_700_000_000_000;
    pinPackage(sd, "ttlpkg", "ttl-owner", { pid: 1001, ttlMs: 5000, now: () => now0 });
    assert.ok(pinnedPackageNames(sd, { alive, now: () => now0 + 1000 }).includes("ttlpkg"));
    assert.equal(pinnedPackageNames(sd, { alive, now: () => now0 + 6000 }).includes("ttlpkg"), false);

    // unpin removes explicitly
    unpinPackage(sd, "card-t240");
    assert.deepEqual(pinnedPackageNames(sd, { alive }), []);

    // 2. Running job (no .exit file, live pid) referencing pkgs/refjobpkg1 protects it automatically!
    const jobsDir = path.join(sd, "jobs");
    fs.mkdirSync(jobsDir, { recursive: true });
    fs.writeFileSync(path.join(jobsDir, "card-job.meta"), JSON.stringify({ pid: 1001, cmd: "python card.py .loom-distro/pkgs/refjobpkg1" }));
    fs.writeFileSync(path.join(jobsDir, "done-job.meta"), JSON.stringify({ pid: 1001, cmd: "python card.py .loom-distro/pkgs/donepkg999" }));
    fs.writeFileSync(path.join(jobsDir, "done-job.exit"), "0\n");
    // Active GPU holder referencing pkgs/holderpkg2 also protects it!
    const holders = path.join(sd, "gpu", "rig3", "holders");
    fs.mkdirSync(holders, { recursive: true });
    fs.writeFileSync(path.join(holders, "h1.json"), JSON.stringify({ pid: 1001, purpose: "card on pkgs/holderpkg2" }));

    const refs = referencedPackageNames(sd, { alive }).sort();
    assert.deepEqual(refs, ["holderpkg2", "refjobpkg1"]);
    assert.deepEqual(protectedPackageNames(sd, { alive }).sort(), ["holderpkg2", "refjobpkg1"]);
  } finally {
    fs.rmSync(sd, { recursive: true, force: true });
  }
});

test("loomTry gc() preserves an older champion's package while pinned by an in-flight release, then prunes after unpin", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "loom-gc-pin-e2e-"));
  try {
    const ws = path.join(tmp, "ws");
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, "kernel.loom"), "v0\n");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: ws, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "t@t"], { cwd: ws, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "t"], { cwd: ws, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: ws, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: ws, stdio: "ignore" });

    const cfg = resolveConfig(
      {
        noiseFloorPct: 1.0,
        commands: { build: "BUILD_CMD PKG={pkg}", perf: "PERF_CMD PKG={pkg}", gate: "GATE PKG={pkg}" },
        measure: { primary: ["dec_tps"], higherIsBetter: ["dec_tps"], minPairs: 3, maxPairs: 3, warm: false },
        rules: { loopLimit: 0 },
      },
      { cwd: ws },
    );

    let seq = 0;
    const speedByPkg = new Map<string, number>();
    const run: Runner = async (file, args) => {
      const full = `${file} ${args.join(" ")}`;
      if (full.includes("BUILD_CMD")) {
        const m = full.match(/PKG=([^\s'"]+)/);
        if (m) {
          fs.mkdirSync(m[1], { recursive: true });
          const id = ++seq;
          fs.writeFileSync(path.join(m[1], "model.json"), JSON.stringify({ seq: id }));
          speedByPkg.set(m[1], 50 + id * 10); // every build strictly faster: 60 -> 70 -> 80 -> 90!
        }
        return { code: 0, stdout: "built\n", stderr: "", timedOut: false, seconds: 0.01 };
      }
      if (full.includes("PERF_CMD")) {
        const m = full.match(/PKG=([^\s'"]+)/);
        const tps = (m && speedByPkg.get(m[1])) ?? 60;
        return { code: 0, stdout: JSON.stringify({ dec_tps: tps }) + "\n", stderr: "", timedOut: false, seconds: 0.01 };
      }
      return { code: 0, stdout: JSON.stringify({ ok: 1 }) + "\n", stderr: "", timedOut: false, seconds: 0.01 };
    };
    const deps: TrialDeps = {
      cfg,
      run,
      ledger: new Ledger(path.join(cfg.stateDir, "ledger.jsonl")),
      git: new Git(defaultRunner, ws),
      probe: quiet,
      sleep: async () => {},
    };

    // Baseline t1
    const r1 = await loomTry(deps, { lever: "base", exact: true, hypothesis: "base" });
    assert.equal(r1.status, "baseline");

    // Champion t2 (analog of t240): keep it, then PIN it for an in-flight card/dev release!
    fs.writeFileSync(path.join(ws, "kernel.loom"), "v2_t240\n");
    const r2 = await loomTry(deps, { lever: "t240", exact: true, hypothesis: "win 1" });
    assert.equal(r2.status, "kept");
    const pkgT2 = JSON.parse(fs.readFileSync(path.join(cfg.stateDir, "state.json"), "utf8")).champion.pkg as string;
    assert.equal(fs.existsSync(pkgT2), true);
    pinPackage(cfg.stateDir, pkgT2, "release-t240");

    // Newer champion t3 (analog of t241): kept -> runs gc() -> MUST NOT prune pinned pkgT2!
    fs.writeFileSync(path.join(ws, "kernel.loom"), "v3_t241\n");
    const r3 = await loomTry(deps, { lever: "t241", exact: true, hypothesis: "win 2" });
    assert.equal(r3.status, "kept");
    assert.equal(fs.existsSync(pkgT2), true, "pinned older champion pkg MUST survive newer champion gc()");

    // Once release finishes & unpins pkgT2, the next trial's gc() prunes pkgT2 cleanly!
    unpinPackage(cfg.stateDir, "release-t240");
    fs.writeFileSync(path.join(ws, "kernel.loom"), "v4_t242\n");
    const r4 = await loomTry(deps, { lever: "t242", exact: true, hypothesis: "win 3" });
    assert.equal(r4.status, "kept");
    assert.equal(fs.existsSync(pkgT2), false, "unpinned old champion pkg should be pruned on next gc()");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
