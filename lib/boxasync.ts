/**
 * Detached box async trials (self-contained; directly importable by both loom-distro and loom-lite).
 *
 * Flow:
 *  1. stageBatch(): on the laptop, runs CPU-only build/no-op/lint/kernels/serveCheck for each queued trial,
 *     writes a credential-free `manifest.json` (with hard `stopAt` deadline) and copies `scripts/box-worker.py`.
 *  2. launchBatch(): takes an exclusive detached GPU lock on the laptop, ships the small staged packages + manifest
 *     (never weights, never API keys/HF tokens) to `<boxRoot>/async/<batchId>/`, and starts `box-worker.py`
 *     detached (`setsid nohup ... &`). The laptop can disconnect immediately.
 *  3. pollBatch() / cancelBatch(): inspects or cleanly terminates the remote worker and releases locks.
 *  4. ingestBatch(): on reconnect, pulls raw `samples.jsonl` + `done.json`, computes verdicts with the normal
 *     statistical evaluator (`lib/measure.ts` `decide` + `lib/stats.ts` `comparePaired` on the box's calibrated floors),
 *     marks every ingested ledger row & event with `async: true`, `batchId`, and `box`, and releases the lock.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { findBox, mapPaths } from "./box.ts";
import { deviceKey, floorsFrom, readCalibration } from "./calibrate.ts";
import { sdkVersion } from "./conditions.ts";
import { HARNESS_ROOT, type GuardRegime, type LoomConfig, fillTemplate } from "./config.ts";
import { emitEvent } from "./events.ts";
import { type Runner, tailText } from "./exec.ts";
import type { Git } from "./git.ts";
import { release as releaseGpuLock, tryAcquire as tryAcquireGpuLock } from "./gpulock.ts";
import { type Ledger } from "./ledger.ts";
import { type Round, decide, fmtPct, focusMeasureCfg, meanMetrics } from "./measure.ts";
import { hashDir, runServeCheck } from "./precheck.ts";
import { localEnv, shell } from "./platform.ts";
import { type QueueItem, finish as finishQueueItem } from "./queue.ts";
import { readState } from "./state.ts";
import { comparePaired, higherIsBetter } from "./stats.ts";

const sq = (s: string) => `'${String(s).replace(/'/g, "'\\''")}'`;

export interface AsyncGuardSpec {
  name: string;
  champCmd: string;
  trialCmd: string;
  pairs: number;
  marginPct: number;
  metrics?: string[];
}

export interface AsyncTrialManifest {
  trial: string;
  lever: string;
  focus?: string;
  commit: string;
  champLabel?: string;
  champPkg: string;
  trialPkg: string;
  pairs: number;
  perfChampCmd: string;
  perfTrialCmd: string;
  guards: AsyncGuardSpec[];
  profileCmd?: string;
  env: Record<string, string>;
  envDiff?: { vs?: string; set: Record<string, string>; removed: string[] };
}

export interface AsyncBatchManifest {
  batchId: string;
  box: string;
  workspace: string;
  cwd: string;
  lockFile: string;
  /** Hard stop time (ISO UTC): box-worker.py never runs past this timestamp (lease end / user cutoff). */
  stopAt: string;
  maxStartC: number;
  stepTimeoutS: number;
  createdAt: string;
  trials: AsyncTrialManifest[];
}

export interface AsyncBatchRecord {
  batchId: string;
  box: string;
  stageDir: string;
  remoteDir: string;
  workerPid: number;
  lockId?: string;
  stopAt: string;
  launchedAt: string;
  status: "running" | "ingested" | "cancelled";
  trials: AsyncTrialManifest[];
}

export interface RawSample {
  ts: string;
  kind: "perf" | "guard" | "profile";
  guard?: string;
  pair?: number;
  arm?: "champ" | "trial";
  code: number;
  s: number;
  timedOut?: boolean;
  tempC?: number | null;
  metrics: Record<string, number>;
  log?: string;
}

export interface IngestedTrialVerdict {
  trial: string;
  lever: string;
  batchId: string;
  box: string;
  async: true;
  status: "better" | "worse" | "noise" | "inconclusive" | "failed" | "incomplete";
  verdict: string;
  pairs: number;
  metrics?: Record<string, number>;
  guardVerdicts: Array<{ name: string; ok: boolean; detail: string }>;
}

const batchMetaPath = (stateDir: string, batchId: string) => path.join(stateDir, "async", `${batchId}.json`);

/** Copy a built package directory excluding multi-GB weight files (symlinks or local copies stay on the box). */
function copySmallPkg(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (ent.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(s), d);
    } else if (ent.isDirectory()) {
      copySmallPkg(s, d);
    } else if (ent.isFile() && !ent.name.endsWith(".gguf") && !ent.name.endsWith(".safetensors")) {
      fs.copyFileSync(s, d);
    }
  }
}

/**
 * Build & stage queued trials locally on CPU before laptop disconnect (Item 3 pre-lock CPU phase).
 * Returns a credential-free staging directory with `manifest.json`, `box-worker.py`, and small built packages.
 */
export async function stageBatch(opts: {
  cfg: LoomConfig;
  boxName: string;
  items: QueueItem[];
  git: Git;
  run: Runner;
  /** Hard stop ISO timestamp (UTC). Defaults to `now + maxMinutes` (default 180 min). */
  stopAt?: string;
  maxMinutes?: number;
  pairs?: number;
  includeGuards?: boolean;
  includeProfile?: boolean;
  now?: () => number;
}): Promise<{ batchId: string; stageDir: string; remoteDir: string; manifest: AsyncBatchManifest; skipped: Array<{ trial: string; reason: string }> }> {
  const { cfg, boxName, items, git, run } = opts;
  const now = opts.now ?? Date.now;
  const box = findBox(cfg, boxName);
  const st = readState(cfg.stateDir);
  const champ = st.champion;
  if (!champ?.pkg) throw new Error("cannot stage async batch without an existing champion package");

  const batchId = `b${now().toString(36)}`;
  const stopAt = opts.stopAt ?? new Date(now() + (opts.maxMinutes ?? 180) * 60_000).toISOString();
  if (!Number.isFinite(Date.parse(stopAt))) throw new Error(`invalid stopAt timestamp: ${stopAt}`);

  const stageDir = path.join(cfg.stateDir, "async", batchId, "stage");
  const pkgsStage = path.join(stageDir, "pkgs");
  fs.mkdirSync(pkgsStage, { recursive: true });

  const remoteWs = mapPaths(cfg.workspace, box.pathMap);
  const remoteAsyncRoot = path.join(mapPaths(cfg.stateDir, box.pathMap), "async");
  const remoteDir = path.join(remoteAsyncRoot, batchId);
  const lockFile = path.join(remoteAsyncRoot, "gpu.lock");

  // Stage champion package (small files + symlinks only; box-side weights remain untouched).
  const champPkgName = `champ-${champ.label}`;
  copySmallPkg(champ.pkg, path.join(pkgsStage, champPkgName));
  const remoteChampPkg = path.join(remoteDir, "pkgs", champPkgName);
  const champHash = champ.pkgHash ?? hashDir(champ.pkg);

  const boxVarsBase = {
    workspace: remoteWs,
    python: box.vars.python ?? cfg.python,
    venv: box.vars.venv ?? cfg.venv,
    skills: box.vars.skills ?? cfg.skillsDir,
  };
  const mapCmd = (tpl: string, vars: Record<string, string>) =>
    mapPaths(fillTemplate(tpl, { ...boxVarsBase, ...vars }), box.pathMap);

  const trials: AsyncTrialManifest[] = [];
  const skipped: Array<{ trial: string; reason: string }> = [];

  for (const it of items) {
    const trial = it.frozen.trial;
    const srcDir = path.join(cfg.stateDir, "async", batchId, "trees", trial);
    const localPkg = path.join(pkgsStage, trial);
    try {
      await git.exportTo(it.frozen.commit, srcDir);
      const localVars = {
        label: trial,
        pkg: localPkg,
        src: srcDir,
        workspace: cfg.workspace,
        python: cfg.python,
        venv: cfg.venv,
        skills: cfg.skillsDir,
        hash: it.frozen.hash.slice(0, 10),
      };
      const cmdEnv = { ...localEnv(cfg), ...it.frozen.env };
      if (cfg.commands.build) {
        const br = await run(...shell(fillTemplate(cfg.commands.build, localVars)), {
          cwd: cfg.workspace,
          env: cmdEnv,
          timeoutMs: 600_000,
          reapOnExit: true,
          memoryMax: cfg.jobs?.memoryMaxGB,
        });
        if (br.code !== 0) {
          skipped.push({ trial, reason: `build failed: ${tailText(br.stderr || br.stdout, 200).trim()}` });
          continue;
        }
        const h = hashDir(localPkg);
        if (h && champHash && h === champHash) {
          skipped.push({ trial, reason: "no-op: built package byte-identical to champion" });
          continue;
        }
      }
      if (cfg.commands.serveCheck && cfg.commands.build) {
        const sr = await runServeCheck(run, cfg, localVars, cmdEnv);
        if (!sr.ok) {
          skipped.push({ trial, reason: `serve-check failed: ${sr.detail ?? "failed"}` });
          continue;
        }
      }

      const remoteTrialPkg = path.join(remoteDir, "pkgs", trial);
      const perfTpl = (it.input.focus ? cfg.commands.perfFocus?.[it.input.focus] : undefined) ?? cfg.commands.perf;
      if (!perfTpl) {
        skipped.push({ trial, reason: "no perf command configured" });
        continue;
      }

      const guards: AsyncGuardSpec[] = [];
      if (opts.includeGuards !== false) {
        for (const g of cfg.measure.guards as GuardRegime[]) {
          if (g.when === "nonExact" && it.input.exact) continue;
          guards.push({
            name: g.name,
            champCmd: mapCmd(g.command, { pkg: remoteChampPkg, label: champ.label, src: remoteWs, hash: champ.hash.slice(0, 10) }),
            trialCmd: mapCmd(g.command, { pkg: remoteTrialPkg, label: trial, src: remoteWs, hash: it.frozen.hash.slice(0, 10) }),
            pairs: g.pairs ?? 2,
            marginPct: g.marginPct ?? 2,
            ...(g.metrics ? { metrics: g.metrics } : {}),
          });
        }
      }

      const profileCmd = opts.includeProfile && cfg.commands.profile
        ? mapCmd(cfg.commands.profile, {
            pkg: remoteTrialPkg,
            label: trial,
            src: remoteWs,
            hash: it.frozen.hash.slice(0, 10),
            scenario: cfg.profile.scenarios[it.input.focus ?? "default"] ?? cfg.profile.scenarios.default ?? "dec",
          })
        : undefined;

      trials.push({
        trial,
        lever: it.input.lever,
        ...(it.input.focus ? { focus: it.input.focus } : {}),
        commit: it.frozen.commit,
        champLabel: champ.label,
        champPkg: remoteChampPkg,
        trialPkg: remoteTrialPkg,
        pairs: opts.pairs ?? cfg.measure.looks[0] ?? 3,
        perfChampCmd: mapCmd(perfTpl, { pkg: remoteChampPkg, label: champ.label, src: remoteWs, hash: champ.hash.slice(0, 10) }),
        perfTrialCmd: mapCmd(perfTpl, { pkg: remoteTrialPkg, label: trial, src: remoteWs, hash: it.frozen.hash.slice(0, 10) }),
        guards,
        ...(profileCmd ? { profileCmd } : {}),
        env: it.frozen.env,
        ...(it.frozen.envDiff ? { envDiff: it.frozen.envDiff } : {}),
      });
    } finally {
      fs.rmSync(srcDir, { recursive: true, force: true });
    }
  }

  const workerSrc = path.join(HARNESS_ROOT, "scripts", "box-worker.py");
  fs.copyFileSync(workerSrc, path.join(stageDir, "box-worker.py"));
  fs.chmodSync(path.join(stageDir, "box-worker.py"), 0o755);

  const manifest: AsyncBatchManifest = {
    batchId,
    box: boxName,
    workspace: cfg.workspace,
    cwd: remoteWs,
    lockFile,
    stopAt,
    maxStartC: cfg.thermal.maxStartC ?? 60,
    stepTimeoutS: 1200,
    createdAt: new Date(now()).toISOString(),
    trials,
  };
  fs.writeFileSync(path.join(stageDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return { batchId, stageDir, remoteDir, manifest, skipped };
}

/** Ship staged batch to the box, hold an exclusive detached laptop GPU lock, and start box-worker.py detached. */
export async function launchBatch(opts: {
  cfg: LoomConfig;
  boxName: string;
  stageDir: string;
  remoteDir: string;
  manifest: AsyncBatchManifest;
  run: Runner;
  /** Optional local filesystem sync helper (tests using a local fake box without remote ssh/rsync). */
  localCopy?: boolean;
}): Promise<AsyncBatchRecord> {
  const { cfg, boxName, stageDir, remoteDir, manifest, run } = opts;
  const box = findBox(cfg, boxName);
  const expiresAt = new Date(Date.parse(manifest.stopAt) + 5 * 60_000).toISOString();

  // Acquire exclusive detached GPU lock on the laptop so live runners cannot collide before/after reconnect.
  let lockId: string | undefined;
  if (cfg.gpuLocks.enabled) {
    const got = tryAcquireGpuLock(cfg.stateDir, boxName, {
      who: `async-${manifest.batchId}`,
      purpose: `detached async batch ${manifest.batchId} (${manifest.trials.length} trials, stopAt ${manifest.stopAt})`,
      priority: "trial",
      timing: true,
      detached: true,
      expiresAt,
    }, { share: false });
    if (!got.ok) throw new Error(`cannot launch async batch on ${boxName}: GPU lock busy (${got.why})`);
    lockId = got.id;
  }

  try {
    if (opts.localCopy) {
      fs.mkdirSync(remoteDir, { recursive: true });
      fs.cpSync(stageDir, remoteDir, { recursive: true, verbatimSymlinks: true });
    } else {
      const mk = await run(box.sshBin, [...box.sshArgs, box.host, `mkdir -p ${sq(remoteDir)}`], { timeoutMs: 30_000 });
      if (mk.code !== 0) throw new Error(`mkdir on ${boxName} failed: ${tailText(mk.stderr || mk.stdout, 200)}`);
      const sshCmd = [box.sshBin, ...box.sshArgs].map(sq).join(" ");
      const rs = await run("rsync", ["-az", "--exclude=*.gguf", "--exclude=*.safetensors", "-e", sshCmd, `${stageDir}/`, `${box.host}:${remoteDir}/`], { timeoutMs: 180_000 });
      if (rs.code !== 0) throw new Error(`rsync to ${boxName} failed: ${tailText(rs.stderr || rs.stdout, 200)}`);
    }

    const py = box.vars.python ?? "python3";
    const launchCmd = `mkdir -p ${sq(remoteDir)} && setsid nohup ${sq(py)} ${sq(path.join(remoteDir, "box-worker.py"))} ${sq(remoteDir)} </dev/null >>${sq(path.join(remoteDir, "worker.log"))} 2>&1 & echo $!`;
    const r = await run(box.sshBin, [...box.sshArgs, box.host, `bash -c ${sq(launchCmd)}`], { timeoutMs: 30_000 });
    if (r.code !== 0) throw new Error(`failed to launch detached worker on ${boxName}: ${tailText(r.stderr || r.stdout, 200)}`);
    const pidLine = r.stdout.trim().split("\n").filter((l) => /^\d+$/.test(l.trim())).at(-1);
    const workerPid = Number(pidLine ?? 0);
    if (!workerPid) throw new Error(`detached worker on ${boxName} returned no PID: ${r.stdout}`);

    const rec: AsyncBatchRecord = {
      batchId: manifest.batchId,
      box: boxName,
      stageDir,
      remoteDir,
      workerPid,
      lockId,
      stopAt: manifest.stopAt,
      launchedAt: new Date().toISOString(),
      status: "running",
      trials: manifest.trials,
    };
    const metaFile = batchMetaPath(cfg.stateDir, manifest.batchId);
    fs.mkdirSync(path.dirname(metaFile), { recursive: true });
    fs.writeFileSync(metaFile, JSON.stringify(rec, null, 2) + "\n");
    emitEvent(cfg, "async-launched", `[async:${manifest.batchId}@${boxName}] launched ${manifest.trials.length} trial(s), stopAt ${manifest.stopAt}, pid ${workerPid}`, { async: true, batchId: manifest.batchId, box: boxName, workerPid });
    return rec;
  } catch (e) {
    if (lockId) releaseGpuLock(cfg.stateDir, boxName, lockId);
    throw e;
  }
}

export function readBatchRecord(stateDir: string, batchId: string): AsyncBatchRecord | undefined {
  try {
    return JSON.parse(fs.readFileSync(batchMetaPath(stateDir, batchId), "utf-8"));
  } catch {
    return undefined;
  }
}

export function listBatchRecords(stateDir: string, boxName?: string): AsyncBatchRecord[] {
  const dir = path.join(stateDir, "async");
  try {
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8")) as AsyncBatchRecord)
      .filter((r) => !boxName || r.box === boxName)
      .sort((a, b) => a.launchedAt.localeCompare(b.launchedAt));
  } catch {
    return [];
  }
}

/** Query remote worker status over SSH without disturbing it. */
export async function pollBatch(opts: { cfg: LoomConfig; batchId: string; run: Runner }): Promise<{
  batchId: string;
  box: string;
  alive: boolean;
  done?: { stoppedReason: string; completed: string[]; skipped: string[]; finishedAt: string };
}> {
  const rec = readBatchRecord(opts.cfg.stateDir, opts.batchId);
  if (!rec) throw new Error(`unknown async batch ${opts.batchId}`);
  const box = findBox(opts.cfg, rec.box);
  const script = [
    `kill -0 ${rec.workerPid} 2>/dev/null && echo ALIVE=1 || echo ALIVE=0`,
    `[ -f ${sq(path.join(rec.remoteDir, "batch.done.json"))} ] && cat ${sq(path.join(rec.remoteDir, "batch.done.json"))} || true`,
  ].join("; ");
  const r = await opts.run(box.sshBin, [...box.sshArgs, box.host, `bash -c ${sq(script)}`], { timeoutMs: 30_000 });
  const isAlive = /ALIVE=1/.test(r.stdout);
  let done;
  const idx = r.stdout.indexOf("{");
  if (idx >= 0) {
    try {
      done = JSON.parse(r.stdout.slice(idx));
    } catch {
      // partial
    }
  }
  return { batchId: rec.batchId, box: rec.box, alive: isAlive, ...(done ? { done } : {}) };
}

/** Stop a running remote detached worker cleanly and release the laptop GPU lock. */
export async function cancelBatch(opts: { cfg: LoomConfig; batchId: string; run: Runner }): Promise<void> {
  const rec = readBatchRecord(opts.cfg.stateDir, opts.batchId);
  if (!rec) throw new Error(`unknown async batch ${opts.batchId}`);
  const box = findBox(opts.cfg, rec.box);
  await opts.run(box.sshBin, [...box.sshArgs, box.host, `kill -TERM ${rec.workerPid} 2>/dev/null || true`], { timeoutMs: 15_000 }).catch(() => undefined);
  if (rec.lockId) releaseGpuLock(opts.cfg.stateDir, rec.box, rec.lockId);
  rec.status = "cancelled";
  fs.writeFileSync(batchMetaPath(opts.cfg.stateDir, rec.batchId), JSON.stringify(rec, null, 2) + "\n");
  emitEvent(opts.cfg, "async-cancelled", `[async:${rec.batchId}@${rec.box}] cancelled detached worker pid ${rec.workerPid}`, { async: true, batchId: rec.batchId, box: rec.box });
}

/** Reconstruct ABBA Round[] from raw box-worker samples.jsonl entries. */
export function samplesToRounds(samples: RawSample[], kind: "perf" | "guard", guardName?: string): Round[] {
  const byPair = new Map<number, { champ?: RawSample; trial?: RawSample; order?: "CT" | "TC" }>();
  for (const s of samples) {
    if (s.kind !== kind) continue;
    if (kind === "guard" && s.guard !== guardName) continue;
    if (s.code !== 0 || !s.pair || !s.arm || !Object.keys(s.metrics ?? {}).length) continue;
    const slot = byPair.get(s.pair) ?? {};
    if (!slot.order) slot.order = s.arm === "champ" ? "CT" : "TC";
    slot[s.arm] = s;
    byPair.set(s.pair, slot);
  }
  const rounds: Round[] = [];
  for (const [pair, slot] of [...byPair.entries()].sort((a, b) => a[0] - b[0])) {
    if (!slot.champ || !slot.trial) continue;
    rounds.push({
      order: slot.order ?? (pair % 2 === 1 ? "CT" : "TC"),
      champ: slot.champ.metrics,
      trial: slot.trial.metrics,
      ...(typeof slot.champ.tempC === "number" ? { champTempC: slot.champ.tempC } : {}),
      ...(typeof slot.trial.tempC === "number" ? { trialTempC: slot.trial.tempC } : {}),
    });
  }
  return rounds;
}

/**
 * Pull raw results from the box, run normal statistical verdicts (`decide` + guard comparisons on the box's calibrated
 * floors), mark every ledger row & event as `async: true` with `batchId` and `box` (tweak a), and release the lock.
 */
export async function ingestBatch(opts: {
  cfg: LoomConfig;
  batchId: string;
  ledger: Ledger;
  run: Runner;
  localCopy?: boolean;
}): Promise<{ batchId: string; box: string; done?: any; verdicts: IngestedTrialVerdict[] }> {
  const { cfg, batchId, ledger, run } = opts;
  const rec = readBatchRecord(cfg.stateDir, batchId);
  if (!rec) throw new Error(`unknown async batch ${batchId}`);
  const box = findBox(cfg, rec.box);
  const resDir = path.join(cfg.stateDir, "async", batchId, "results");
  fs.mkdirSync(resDir, { recursive: true });

  if (opts.localCopy) {
    fs.cpSync(rec.remoteDir, resDir, { recursive: true, filter: (src) => !src.includes(`${path.sep}pkgs`) });
  } else {
    const sshCmd = [box.sshBin, ...box.sshArgs].map(sq).join(" ");
    const rs = await run("rsync", ["-az", "--exclude=pkgs/", "-e", sshCmd, `${box.host}:${rec.remoteDir}/`, `${resDir}/`], { timeoutMs: 120_000 });
    if (rs.code !== 0) throw new Error(`rsync results from ${rec.box} failed: ${tailText(rs.stderr || rs.stdout, 200)}`);
  }

  const cal = readCalibration(cfg.stateDir, deviceKey(sdkVersion(cfg.venv), rec.box));
  const floors = floorsFrom(cal, cfg);
  const verdicts: IngestedTrialVerdict[] = [];

  for (const tr of rec.trials) {
    const tdir = path.join(resDir, tr.trial);
    const sfile = path.join(tdir, "samples.jsonl");
    const dfile = path.join(tdir, "done.json");
    const done = fs.existsSync(dfile) ? JSON.parse(fs.readFileSync(dfile, "utf-8")) : undefined;
    const samples: RawSample[] = fs.existsSync(sfile)
      ? fs.readFileSync(sfile, "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
      : [];

    const perfRounds = samplesToRounds(samples, "perf");
    const fCfg = focusMeasureCfg(cfg, tr.focus);
    let status: IngestedTrialVerdict["status"] = "incomplete";
    let verdictText = "incomplete (stopped before perf pairs finished)";
    const guardVerdicts: Array<{ name: string; ok: boolean; detail: string }> = [];
    let trialMetrics: Record<string, number> | undefined;

    if (perfRounds.length > 0) {
      const dec = decide(perfRounds, fCfg, 0.95, floors);
      trialMetrics = meanMetrics(perfRounds, "trial");
      status = dec.verdict;
      verdictText = dec.reason;

      // Evaluate every guard with the same paired comparison stats.
      for (const g of tr.guards) {
        const gRounds = samplesToRounds(samples, "guard", g.name);
        if (!gRounds.length) continue;
        const keys = g.metrics?.length ? g.metrics : Object.keys(gRounds[0].trial);
        const bad: string[] = [];
        for (const k of keys) {
          const baseArr = gRounds.map((r) => r.champ[k]).filter((v) => typeof v === "number");
          const candArr = gRounds.map((r) => r.trial[k]).filter((v) => typeof v === "number");
          if (baseArr.length < 2 || baseArr.length !== candArr.length) continue;
          const cmp = comparePaired(baseArr, candArr, { floorPct: g.marginPct, higherIsBetter: higherIsBetter(k), minPairs: Math.min(2, baseArr.length) });
          if (cmp.verdict === "worse") bad.push(`${k} ${fmtPct(cmp.deltaPct)}`);
        }
        const gOk = bad.length === 0;
        guardVerdicts.push({ name: g.name, ok: gOk, detail: gOk ? `ok (${gRounds.length} pairs)` : `regressed: ${bad.join(", ")}` });
        if (!gOk && status === "better") {
          status = "worse";
          verdictText = `guard ${g.name} regressed (${bad.join(", ")})`;
        }
      }
    } else if (samples.some((s) => s.kind === "perf" && s.code !== 0)) {
      status = "failed";
      verdictText = "perf produced no metrics";
    } else if (done?.status === "deadline") {
      status = "incomplete";
      verdictText = "stopped at batch deadline before measuring";
    }

    const fullVerdict = `${status === "better" ? "better (async)" : `${status}: ${verdictText}`} [async:${batchId}@${rec.box}]`;
    const row = ledger.append({
      kind: "variant",
      label: tr.trial,
      env: tr.env,
      ...(tr.envDiff ? { envDiff: tr.envDiff } : {}),
      vs: tr.champLabel,
      metrics: trialMetrics,
      verdict: fullVerdict,
      conditions: { async: true, batchId, box: rec.box, ...(done?.status ? { asyncStatus: done.status } : {}) },
      ...(guardVerdicts.length ? { guards: guardVerdicts.map((g) => ({ name: g.name, verdict: g.ok ? "ok" : "worse", pairs: tr.guards.find((x) => x.name === g.name)?.pairs ?? 0 })) } : {}),
    } as any);

    emitEvent(cfg, "async-result", `[async:${batchId}@${rec.box}] ${tr.trial} ${tr.lever}: ${fullVerdict}`, {
      async: true,
      batchId,
      box: rec.box,
      trial: tr.trial,
      status,
      ledgerId: row.id,
    });

    // Clear queue item if it is still queued/running locally.
    try {
      finishQueueItem(cfg.stateDir, tr.trial, { trial: tr.trial, status: status === "better" ? "kept" : status === "failed" ? "failed" : "rejected", summary: fullVerdict });
    } catch {
      // not in local running dir
    }

    verdicts.push({ trial: tr.trial, lever: tr.lever, batchId, box: rec.box, async: true, status, verdict: fullVerdict, pairs: perfRounds.length, metrics: trialMetrics, guardVerdicts });
  }

  const batchDoneFile = path.join(resDir, "batch.done.json");
  const batchDone = fs.existsSync(batchDoneFile) ? JSON.parse(fs.readFileSync(batchDoneFile, "utf-8")) : undefined;
  if (batchDone) {
    if (rec.lockId) releaseGpuLock(cfg.stateDir, rec.box, rec.lockId);
    rec.status = "ingested";
    fs.writeFileSync(batchMetaPath(cfg.stateDir, batchId), JSON.stringify(rec, null, 2) + "\n");
  }
  return { batchId, box: rec.box, done: batchDone, verdicts };
}
