// autoRelease's finish on a box (autoRelease.finishBoxes, lib/finishbox.ts, lib/status.ts runOnBox): t23's finish waited
// for the local GPU behind 40-min trials while rig3 sat idle (qwen35, 2026-11-26).
//
//   node --test test/finishbox.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { acquireFinishGpu } from "../lib/finishbox.ts";
import { gpuStatus, tryAcquire } from "../lib/gpulock.ts";
import { Ledger } from "../lib/ledger.ts";
import { loomFinish } from "../lib/status.ts";
import { writeState } from "../lib/state.ts";
import { tmp } from "./helpers.ts";

const FAKE_SSH = new URL("./fixtures/fake-ssh.sh", import.meta.url).pathname;
const req = { who: "finish", purpose: "finish t23", priority: "release" as const, timing: true };

function world(extra: Record<string, any> = {}) {
  const ws = tmp("ws-");
  const remote = tmp("box-");
  const raw = {
    trial: { foreignServers: "" },
    gpuLocks: { enabled: true },
    boxes: [{ name: "rig3", host: "u@rig3", sshBin: FAKE_SSH, pathMap: { [ws]: remote }, vars: { python: "python3" } }],
    autoRelease: { enabled: true, finishBoxes: { boxes: ["rig3"], afterMin: 0, stages: { "gates-full": "mkdir -p {finishdir} && echo '{\"verdict\": \"PASS\"}' > {finishdir}/gates.json && echo '{}' > {pkg}/model_depth1.json && echo ran-on-box" } } },
    ...extra,
  };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
  return { ws, remote, cfg: resolveConfig(raw, { cwd: ws }) };
}

test("the finish takes a free box once the local GPU has been held afterMin, keeps waiting while the box is busy, and gives up when stale", async () => {
  const { cfg } = world();
  const trial = tryAcquire(cfg.stateDir, "local", { who: "runner", purpose: "t27", priority: "trial", timing: true });
  assert.ok(trial.ok);
  // rig3 busy: keeps waiting (stopped by stale after a few polls).
  const box = tryAcquire(cfg.stateDir, "rig3", { who: "runner", purpose: "t28", priority: "trial", timing: true });
  let polls = 0;
  const none = await acquireFinishGpu(cfg, req, { run: defaultRunner, stale: () => ++polls > 3, sleep: async () => {}, pollMs: 1 });
  assert.equal(none, undefined);
  assert.equal(gpuStatus(cfg.stateDir, "local").waiters.length, 0, "its place in the local queue is given up");
  assert.equal(gpuStatus(cfg.stateDir, "rig3").waiters.length, 0, "no waiter left on the box");
  // rig3 free: taken, at release priority, and the local place is given up.
  (await import("../lib/gpulock.ts")).release(cfg.stateDir, "rig3", box.id);
  const g = await acquireFinishGpu(cfg, req, { run: defaultRunner, sleep: async () => {}, pollMs: 1 });
  assert.equal(g?.gpu, "rig3");
  assert.equal(gpuStatus(cfg.stateDir, "rig3").holders[0].priority, "release");
  assert.equal(gpuStatus(cfg.stateDir, "local").waiters.length, 0);
  g!.release();
  assert.equal(gpuStatus(cfg.stateDir, "rig3").holders.length, 0);
  // Not before afterMin: with the local GPU held and afterMin 20, it waits.
  const { cfg: late } = world({ autoRelease: { enabled: true, finishBoxes: { boxes: ["rig3"], stages: { "gates-full": "true" } } } });
  tryAcquire(late.stateDir, "local", { who: "runner", purpose: "t27", priority: "trial", timing: true });
  let n = 0;
  assert.equal(await acquireFinishGpu(late, req, { run: defaultRunner, stale: () => ++n > 3, sleep: async () => {}, pollMs: 1 }), undefined);
});

test("a finish on a box: the named stage runs there with the box's variables, its finishdir comes back, the next stage runs here", async () => {
  const { ws, remote, cfg } = world();
  const finishCfg = { ...cfg, commands: { ...cfg.commands, finish: { "gates-full": "echo local-gates-must-not-run; exit 1", "card-evidence": "test -f {finishdir}/gates.json && grep -q PASS {finishdir}/gates.json" } } };
  writeState(cfg.stateDir, { champion: { label: "t23", hash: "h", pkg: path.join(cfg.stateDir, "pkgs", "43eb5251c2"), metrics: {}, ts: "" } } as any);
  fs.mkdirSync(path.join(cfg.stateDir, "pkgs", "43eb5251c2"), { recursive: true });
  const r = await loomFinish(finishCfg, defaultRunner, new Ledger(cfg.ledgerPath), Date.now, undefined, { box: "rig3" });
  assert.equal(r.ok, true, r.summary);
  const fd = fs.readdirSync(path.join(ws, "bench", "finish")).find((d) => d.startsWith("t23-"))!;
  assert.ok(fs.existsSync(path.join(remote, "bench", "finish", fd, "gates.json")), "written on the box");
  assert.ok(fs.existsSync(path.join(ws, "bench", "finish", fd, "gates.json")), "copied back");
  assert.ok(!fs.existsSync(path.join(cfg.stateDir, "pkgs", "43eb5251c2", "model_depth1.json")), "the gates' files in the box's package stay there (gate artifacts, never shipped)");
  const sdk = JSON.parse(fs.readFileSync(path.join(ws, "bench", "finish", fd, "stages-sdk.json"), "utf-8"));
  assert.equal(sdk["gates-full.machine"], "rig3");
  void os;
});

test("a box stage's failure detail keeps the cause, not the box's login banner", async () => {
  const { cfg } = world();
  const stages = { "fails-on-box": "echo 'The use of this system is restricted to authorized persons only.  All others will be prosecuted to the full extent of the law.' >&2; echo 'gates.sh: /home/user/loom/.tools/bin/python: No such file or directory' >&2; exit 2" };
  const finishCfg = { ...cfg, autoRelease: { ...cfg.autoRelease, finishBoxes: { ...cfg.autoRelease.finishBoxes!, stages } }, commands: { ...cfg.commands, finish: { "fails-on-box": "true" } } };
  writeState(cfg.stateDir, { champion: { label: "t37", hash: "h", pkg: path.join(cfg.stateDir, "pkgs", "d0efb13d76"), metrics: {}, ts: "" } } as any);
  fs.mkdirSync(path.join(cfg.stateDir, "pkgs", "d0efb13d76"), { recursive: true });
  const r = await loomFinish(finishCfg, defaultRunner, new Ledger(cfg.ledgerPath), Date.now, undefined, { box: "rig3" });
  assert.equal(r.ok, false);
  assert.match(r.summary, /gates\.sh: \/home\/user\/loom\/\.tools\/bin\/python: No such file or directory/);
  assert.doesNotMatch(r.summary, /authorized persons/);
});
