// Item 1: Verify once per promotion instead of per keep (lib/promotion.ts).
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/promotion.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { Ledger } from "../lib/ledger.ts";
import { bisectProvisionalBatch, promotionBatchDue, releaseGateError, selectTrialGuards, shouldDeferGate, type ProvisionalKeep } from "../lib/promotion.ts";
import { release } from "../lib/release.ts";
import { readState } from "../lib/state.ts";
import { loomTry } from "../lib/trial.ts";
import { tmp } from "./helpers.ts";

const quiet = { procs: async () => [], busy: () => [0], tempC: () => 45, exists: () => false, memAvailableBytes: () => 100 * 2 ** 30 };
const BUILD = 'mkdir -p {pkg} && cp {src}/kernel.py {pkg}/kernel.py && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json';

async function workspace(extra: Record<string, any> = {}) {
  const ws = tmp("promo-");
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  await defaultRunner("git", ["config", "user.email", "t@t"], { cwd: ws });
  await defaultRunner("git", ["config", "user.name", "t"], { cwd: ws });
  fs.writeFileSync(path.join(ws, "kernel.py"), "v = 0\n");
  const raw = {
    workspace: ".",
    ...extra,
    commands: { build: BUILD, perf: "cat {pkg}/m.json", ...(extra.commands ?? {}) },
  };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
  const cfg = resolveConfig(raw, { cwd: ws });
  const git = new Git(defaultRunner, ws, cfg.source);
  await git.commitAll("init");
  await git.excludeLocally(".loom-distro");
  fs.appendFileSync(path.join(ws, ".git", "info", "exclude"), "loom-distro.json\n");
  return { ws, cfg, git, ledger: new Ledger(cfg.ledgerPath) };
}

test("selectTrialGuards keeps only tripwires per trial when verifyOnPromotion is enabled, and runs all guards when off or fix", () => {
  const guards = [
    { name: "heldout", command: "true", marginPct: 2, pairs: 2 },
    { name: "long", command: "true", marginPct: 2, pairs: 2 },
    { name: "c4", command: "true", marginPct: 2, pairs: 2 },
    { name: "tripwire-greedy", command: "true", marginPct: 2, pairs: 2 },
  ];
  const cfgOff = resolveConfig({}, { cwd: tmp("poff-") });
  assert.equal(selectTrialGuards(cfgOff, guards, {}).run.length, 4);
  assert.equal(shouldDeferGate(cfgOff, {}, true), false);

  const cfgOn = resolveConfig({ measure: { verifyOnPromotion: { enabled: true, batchKeeps: 3, maxHours: 2, tripwireGuards: ["heldout", "tripwire-greedy"] } } }, { cwd: tmp("pon-") });
  const sel = selectTrialGuards(cfgOn, guards, {});
  assert.deepEqual(sel.run.map((g) => g.name), ["heldout", "tripwire-greedy"]);
  assert.deepEqual(sel.deferred.map((g) => g.name), ["long", "c4"]);
  assert.equal(shouldDeferGate(cfgOn, {}, true), true);
  // Correctness fixes always run all guards and the gate.
  assert.equal(selectTrialGuards(cfgOn, guards, { fix: true }).run.length, 4);
  assert.equal(shouldDeferGate(cfgOn, { fix: true }, true), false);
});

test("bisectProvisionalBatch verifies tip once on pass, and binary-searches to exact culprit on fail", async () => {
  const confirmed = { label: "t1", commit: "c1", hash: "h1", metrics: {}, ts: "2026-11-30T00:00:00Z" };
  const keeps: ProvisionalKeep[] = [
    { trial: "t2", commit: "c2", lever: "k2", keptAt: "2026-11-30T01:00:00Z" },
    { trial: "t3", commit: "c3", lever: "k3", keptAt: "2026-11-30T02:00:00Z" },
    { trial: "t4", commit: "c4", lever: "k4", keptAt: "2026-11-30T03:00:00Z" },
  ];
  // All pass -> 1 single check on tip t4!
  const passRes = await bisectProvisionalBatch(confirmed, keeps, async () => ({ ok: true }));
  assert.equal(passRes.ok, true);
  assert.equal(passRes.checks, 1);
  assert.equal((passRes.promoted as ProvisionalKeep).trial, "t4");

  // t3 introduced regression (t2 passes, t3 and t4 fail) -> finds t3, promotes t2, rolls back t4!
  const seen: string[] = [];
  const failRes = await bisectProvisionalBatch(confirmed, keeps, async (k) => {
    seen.push(k.trial);
    return k.trial === "t2" ? { ok: true } : { ok: false, detail: `broken in ${k.trial}` };
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.culprit?.keep.trial, "t3");
  assert.equal((failRes.promoted as ProvisionalKeep).trial, "t2");
  assert.deepEqual(failRes.rolledBack.map((k) => k.trial), ["t4"]);
  assert.ok(failRes.checks <= 3, `expected <= 3 checks, got ${failRes.checks} (${seen.join(",")})`);
});

test("promotionBatchDue triggers at batchKeeps or maxHours", () => {
  const cfg = resolveConfig({ measure: { verifyOnPromotion: { enabled: true, batchKeeps: 3, maxHours: 2, tripwireGuards: [] } } }, { cwd: tmp("pdue-") });
  const now = Date.parse("2026-11-30T05:00:00Z");
  const k = (trial: string, keptAt: string): ProvisionalKeep => ({ trial, commit: trial, lever: trial, keptAt });
  assert.equal(promotionBatchDue(cfg, { provisional: [k("t2", "2026-11-30T04:00:00Z")] }, now).due, false);
  assert.equal(promotionBatchDue(cfg, { provisional: [k("t2", "2026-11-30T04:00:00Z"), k("t3", "2026-11-30T04:10:00Z"), k("t4", "2026-11-30T04:20:00Z")] }, now).due, true);
  assert.equal(promotionBatchDue(cfg, { provisional: [k("t2", "2026-11-30T02:30:00Z")] }, now).due, true);
});

test("end-to-end verifyOnPromotion: defers gate for keeps 1-2, refuses provisional release, runs gate ONCE at batchKeeps=3, and bisects failures", async () => {
  const gateLog = tmp("glog-");
  const countFile = path.join(gateLog, "gates.txt");
  const w = await workspace({
    measure: {
      verifyOnPromotion: { enabled: true, batchKeeps: 3, maxHours: 2, tripwireGuards: ["heldout"] },
      guards: [
        { name: "heldout", command: "cat {pkg}/m.json", marginPct: 2, pairs: 1 },
        { name: "long", command: `bash -c 'echo long >> ${countFile}; cat {pkg}/m.json'`, marginPct: 2, pairs: 1 },
      ],
    },
    commands: {
      gate: `bash -c 'echo {label} >> ${countFile}; grep -q BAD_GATE {pkg}/kernel.py && { echo "{\\"verdict\\": \\"FAIL\\"}"; exit 1; } || echo "{\\"verdict\\": \\"PASS\\"}"'`,
      release: { dev: "echo pushed" },
    },
  });
  const deps = { cfg: w.cfg, run: defaultRunner, ledger: w.ledger, git: w.git, probe: quiet, sleep: async () => {} };

  // Baseline t1 runs full gate once.
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });
  const gatesAfterBase = fs.readFileSync(countFile, "utf-8").trim().split("\n");
  assert.deepEqual(gatesAfterBase, ["t1"]);

  // Keep 1 (t2): heavy guard 'long' and full gate are DEFERRED; release refuses provisional t2!
  fs.writeFileSync(path.join(w.ws, "kernel.py"), "v = 2\n");
  const r2 = await loomTry(deps, { lever: "keep 1", env: { TPS: "55" } });
  assert.equal(r2.status, "kept", r2.summary);
  assert.match(r2.summary, /provisional keep \(1\/3/);
  assert.equal(fs.readFileSync(countFile, "utf-8").trim().split("\n").length, 1, "neither heavy guard nor gate ran on provisional keep 1");
  assert.ok(releaseGateError(w.cfg, readState(w.cfg.stateDir)), "releaseGateError blocks provisional t2");
  const relBlocked = await release(w.cfg, "dev");
  assert.equal(relBlocked.ok, false);
  assert.match(relBlocked.text, /provisional/);

  // Keep 2 (t3): introduces BAD_GATE, deferred for now.
  fs.writeFileSync(path.join(w.ws, "kernel.py"), "v = 3\nBAD_GATE = 1\n");
  const r3 = await loomTry(deps, { lever: "keep 2 bad", env: { TPS: "60" } });
  assert.equal(r3.status, "kept", r3.summary);
  assert.match(r3.summary, /provisional keep \(2\/3/);

  // Keep 3 (t4): triggers promotion batch -> fails on tip t4, bisects to culprit t3, restores confirmed t2!
  fs.writeFileSync(path.join(w.ws, "kernel.py"), "v = 4\nBAD_GATE = 1\n");
  const r4 = await loomTry(deps, { lever: "keep 3 on bad", env: { TPS: "65" } });
  assert.equal(r4.status, "kept", r4.summary);
  assert.match(r4.summary, /promotion batch FAILED.*demoted culprit t3.*confirmed champion is now t2/);
  const stAfter = readState(w.cfg.stateDir);
  assert.equal(stAfter.champion?.label, "t2", "confirmed champion restored to t2 after bisecting t3");
  assert.deepEqual(stAfter.promotion?.provisional, [], "provisional list cleared after bisect");
  assert.equal(releaseGateError(w.cfg, stAfter), undefined, "confirmed t2 is now releasable");
});
