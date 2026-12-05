/**
 * A second measurement machine ("box"). Its trial runner (scripts/trial-run.mjs --box NAME) takes trials from the same
 * queue as the local one. Packages are built here (the build needs this machine's files) and shipped without weights:
 * a package is ~20 MB of program and config whose parameter files are symlinks to the weights, which the box has at
 * its own paths. The GPU stages run on the box over ssh, through scripts/box-exec.mjs, which maps paths, ships the
 * packages a command names, and runs it so that it dies with the connection (a pause or a killed runner leaves no
 * server behind there).
 *
 * Each trial compares the candidate with the champion on the box itself, against the box's own calibration, so
 * numbers from two machines are never compared. Building here while the local runner measures would put CPU load on
 * the local measurement, so builds take the CPU lock (cpuLock) and the local runner waits for it before each run.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { lockRootFor } from "./lockroot.ts";
import { REAP_SH, TAG_VAR } from "./proctag.ts";
import { type BoxConfig, HARNESS_ROOT, type LoomConfig } from "./config.ts";
import type { Probe } from "./gpu.ts";

export function findBox(cfg: LoomConfig, name: string, opts: { allowDisabled?: boolean } = {}): BoxConfig {
  const b = cfg.boxes.find((x) => x.name === name);
  if (!b) throw new Error(`no box named ${name} in loom-distro.json "boxes"`);
  if (!opts.allowDisabled && !b.enabled) throw new Error(`box ${name} is disabled (enabled: false) in loom-distro.json; refusing to connect`);
  return b;
}

/** Replace local path prefixes with the box's, longest first, in one pass (a mapped path is never mapped again). */
export function mapPaths(text: string, map: Record<string, string>): string {
  const keys = Object.keys(map).sort((a, b) => b.length - a.length);
  if (!keys.length) return text;
  const re = new RegExp(keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  return text.replace(re, (m) => map[m]);
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The configuration a box runner uses: the remote command templates become box-exec calls (their placeholders
 * are still filled by the trial, with local paths, which box-exec maps). Template variables that differ on the box
 * are substituted first.
 */
export function boxConfig(cfg: LoomConfig, box: BoxConfig): LoomConfig {
  const wrap = (tpl: string) => {
    const pre = tpl.replace(/\{(\w+)\}/g, (m, k) => (k in box.vars ? box.vars[k] : m));
    return `node --disable-warning=ExperimentalWarning ${sq(path.join(HARNESS_ROOT, "scripts", "box-exec.mjs"))} ${sq(cfg.workspace)} ${sq(box.name)} ${sq(pre)}`;
  };
  const on = (k: string) => box.remote.includes(k);
  const c = cfg.commands;
  const commands = { ...c };
  for (const k of ["perf", "gate", "profile", "scenarios", "unit"] as const) if (c[k] && on(k)) (commands as any)[k] = wrap(c[k]!);
  // Only meaningful on the box: always wrapped, with its scratch directory created there first.
  if (c.boxPreflight) commands.boxPreflight = wrap(`mkdir -p {out} && ${c.boxPreflight}`);
  if (c.perfFocus && on("perfFocus")) commands.perfFocus = Object.fromEntries(Object.entries(c.perfFocus).map(([k, v]) => [k, wrap(v)]));
  const guards = on("guards") ? cfg.measure.guards.map((g) => ({ ...g, command: wrap(g.command) })) : cfg.measure.guards;
  return { ...cfg, commands, measure: { ...cfg.measure, guards } };
}

/**
 * Box command templates that would still carry a path of this machine after the box's vars and pathMap: a {venv}
 * placeholder the box's vars did not set was filled with the local venv, so t93's scenarios on rig2 started
 * ~/loom/.venv03/bin/loom-serve there (2026-11-25). Only the run-wide placeholders are filled here.
 */
export function unmappedLocalPaths(cfg: LoomConfig, box: BoxConfig, home = process.env.HOME ?? ""): Array<{ command: string; path: string }> {
  if (!home) return [];
  const fixed: Record<string, string> = { workspace: cfg.workspace, harness: HARNESS_ROOT, skills: cfg.skillsDir, python: cfg.python, venv: cfg.venv };
  const c = cfg.commands;
  const on = (k: string) => box.remote.includes(k);
  const tpls: Array<[string, string | undefined]> = [
    ...(["perf", "gate", "profile", "scenarios", "unit", "boxPreflight"] as const).filter((k) => k === "boxPreflight" || on(k)).map((k) => [k, c[k]] as [string, string | undefined]),
    ...(on("perfFocus") ? Object.entries(c.perfFocus ?? {}).map(([k, v]) => [`perfFocus.${k}`, v] as [string, string]) : []),
    ...(on("guards") ? cfg.measure.guards.map((g) => [`guard ${g.name}`, g.command] as [string, string]) : []),
  ];
  const out: Array<{ command: string; path: string }> = [];
  for (const [name, tpl] of tpls) {
    if (!tpl) continue;
    const filled = mapPaths(tpl.replace(/\{(\w+)\}/g, (m, k) => (k in box.vars ? box.vars[k] : k in fixed ? fixed[k] : m)), box.pathMap);
    const hit = filled.match(new RegExp(`${home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(/[^\\s'";]*)?`));
    if (hit) out.push({ command: name, path: hit[0] });
  }
  return out;
}

/** The box has no local probe: no temperature (cool starts and thermal drops are off) and no GPU process list. */
export const boxProbe: Probe = { procs: async () => [], busy: () => [], tempC: () => undefined, exists: () => false, memAvailableBytes: () => undefined };

/** Package directories (in the harness's package store) a command names. */
export function pkgsIn(cmd: string, stateDir: string): string[] {
  const root = path.join(stateDir, "pkgs");
  const re = new RegExp(`${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/[0-9a-f]{10}(?![0-9a-zA-Z._-])`, "g");
  return [...new Set(cmd.match(re) ?? [])].filter((p) => fs.existsSync(p) && fs.statSync(p).isDirectory());
}

/**
 * Trial source trees (the trial's frozen source, {src} = STATE/trees/NAME) a command names, e.g. a gate's
 * `--kit {src}/kit`. Existing directories only.
 */
export function treesIn(cmd: string, stateDir: string): string[] {
  const root = path.join(stateDir, "trees");
  const re = new RegExp(`${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/[A-Za-z0-9][A-Za-z0-9._-]*`, "g");
  return [...new Set(cmd.match(re) ?? [])].filter((p) => fs.existsSync(p) && fs.statSync(p).isDirectory());
}

/**
 * Workspace files a box command reads (its {workspace}/... arguments that exist here and are not harness state):
 * bench/golden_dev.json, scripts/gate_self_consistency.py, cfg.json, tok/... The box has its own copy of the workspace,
 * and gitignored inputs (bench/) were never there: t95 won perf on rig3 and was rejected by the gate's
 * FileNotFoundError on bench/golden_dev.json (2026-11-26). box-exec ships them (sha-checked) before every command.
 */
export function workspaceInputs(cmd: string, workspace: string, stateDir: string): string[] {
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`${esc(workspace)}/[A-Za-z0-9._/@+-]+`, "g");
  const out = new Set<string>();
  for (let p of cmd.match(re) ?? []) {
    p = p.replace(/[/.]+$/, "");
    if (p === stateDir || p.startsWith(`${stateDir}/`) || p.includes("..")) continue;
    // Model weights are box-setup's (it checks they are on the box): never shipped with a command (22 GB).
    if (/\.(gguf|safetensors)$/i.test(p)) continue;
    try {
      const st = fs.statSync(p);
      if (st.isFile() || st.isDirectory()) out.add(p);
    } catch {
      // an output path, or not there: nothing to ship
    }
  }
  return [...out].sort();
}

/**
 * A workspace input file as the box gets it: a .json file with this machine's paths mapped to the box's (as stagePkg
 * does for packages: cfg.json names the GGUF and mmproj by absolute path), any other file as it is. Shipping cfg.json
 * unmapped broke rig2's preflight (FileNotFoundError on the local GGUF path, 2026-11-26 01:25).
 */
export function inputContent(file: string, map: Record<string, string>): Buffer {
  return file.endsWith(".json") ? Buffer.from(mapPaths(fs.readFileSync(file, "utf-8"), map)) : fs.readFileSync(file);
}

/** A content hash of a workspace input (a file, or every file of a directory) as the box gets it. */
export function inputHash(p: string, map: Record<string, string> = {}): string {
  const h = createHash("sha256");
  const walk = (q: string) => {
    const st = fs.statSync(q);
    if (st.isDirectory()) for (const f of fs.readdirSync(q).sort()) walk(path.join(q, f));
    else h.update(path.relative(p, q)).update(inputContent(q, map));
  };
  walk(p);
  return h.digest("hex");
}

/**
 * A shell script for the box: remove the trial trees there whose tree here is gone (the trial ended; a trial removes
 * its tree when it finishes). Trees of trials still running here are kept, whichever runner they belong to.
 */
export function pruneTreesScript(stateDir: string, map: Record<string, string>): string {
  const root = path.join(stateDir, "trees");
  const keep = fs.existsSync(root) ? fs.readdirSync(root) : [];
  const remote = mapPaths(root, map);
  if (remote === root) return "true"; // the box would see this machine's own trees: nothing of its own to remove
  return `if cd ${sq(remote)} 2>/dev/null; then for d in *; do [ -e "$d" ] || continue; case "$d" in ${keep.length ? `${keep.map(sq).join("|")}) ;; ` : ""}*) rm -rf -- "$d" ;; esac; done; fi`;
}

/**
 * Delta bases for a package shipped to a box (transfer.delta): the packages last shipped there (newest first, from
 * box-exec's markers), as the box's paths. The shipping ssh keeps those that still exist there (existingDirsScript).
 */
export function pkgBases(boxDir: string, stateDir: string, map: Record<string, string>, self: string, n = 4): string[] {
  const dir = path.join(boxDir, "shipped");
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((f) => f !== self && /^[0-9a-f]{10}$/.test(f));
  } catch {
    return [];
  }
  const mt = (f: string) => fs.statSync(path.join(dir, f)).mtimeMs;
  return names
    .sort((a, b) => mt(b) - mt(a))
    .slice(0, n)
    .map((f) => mapPaths(path.join(stateDir, "pkgs", f), map));
}

/** A shell snippet printing those of DIRS that exist (one per line). */
export function existingDirsScript(dirs: string[]): string {
  return dirs.length ? `for b in ${dirs.map(sq).join(" ")}; do [ -d "$b" ] && printf '%s\n' "$b"; done; true` : "true";
}

/** The box-side copy of the last trial tree shipped there, the delta basis of the next (dot-named: pruning skips it). */
export function treeBasis(stateDir: string, map: Record<string, string>): string {
  return mapPaths(path.join(stateDir, "trees", ".basis"), map);
}

/** rsync's byte counts from its --stats output (sent: this side to the other), for STATE/box/NAME/traffic.jsonl. */
export function rsyncBytes(stdout: string): { sent: number; received: number } | undefined {
  const n = (k: string) => Number(stdout.match(new RegExp(`Total bytes ${k}: ([\\d,.]+)`))?.[1].replace(/[,.]/g, ""));
  const sent = n("sent");
  const received = n("received");
  return Number.isFinite(sent) && Number.isFinite(received) ? { sent, received } : undefined;
}

/** Appends one transfer to STATE/box/NAME/traffic.jsonl (transfer.log). */
export function logTraffic(boxDir: string, what: string, dir: "up" | "down", bytes: { sent: number; received: number } | undefined): void {
  if (!bytes) return;
  fs.mkdirSync(boxDir, { recursive: true });
  fs.appendFileSync(path.join(boxDir, "traffic.jsonl"), `${JSON.stringify({ ts: new Date().toISOString(), what, dir, ...bytes })}\n`);
}

/**
 * A copy of a package for the box: symlinks point at the box's paths, and JSON files name the box's paths (a
 * package records where its weights came from). Everything else is copied as is.
 */
export function stagePkg(pkg: string, dest: string, map: Record<string, string>): void {
  fs.rmSync(dest, { recursive: true, force: true });
  const walk = (from: string, to: string) => {
    fs.mkdirSync(to, { recursive: true });
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      const a = path.join(from, e.name);
      const b = path.join(to, e.name);
      if (e.isSymbolicLink()) fs.symlinkSync(mapPaths(fs.readlinkSync(a), map), b);
      else if (e.isDirectory()) walk(a, b);
      else if (e.name.endsWith(".json")) fs.writeFileSync(b, mapPaths(fs.readFileSync(a, "utf-8"), map));
      else fs.copyFileSync(a, b);
    }
  };
  walk(pkg, dest);
}

/* ------------------------------------------------------------------------------------------ */
/* the CPU lock: a build here must not run while the local runner measures                    */

const lockFile = (stateDir: string) => path.join(lockRootFor(stateDir), "cpu.lock");

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Who holds the lock, if a live process does (a dead holder's lock is removed). */
export function cpuLockHolder(stateDir: string): { pid: number; who: string; since: string } | undefined {
  try {
    const h = JSON.parse(fs.readFileSync(lockFile(stateDir), "utf-8"));
    if (alive(h.pid)) return h;
    fs.rmSync(lockFile(stateDir), { force: true });
  } catch {
    // no lock
  }
  return undefined;
}

/**
 * Take the lock once `mayStart()` allows (the local runner is not measuring), polling. Returns the release.
 * Gives up waiting after `timeoutMs` and runs anyway (a stuck local trial must not stop the box forever).
 */
export async function cpuLock(stateDir: string, who: string, mayStart: () => boolean, sleep: (ms: number) => Promise<void>, timeoutMs = 30 * 60_000, pollMs = 5000): Promise<() => void> {
  const t0 = Date.now();
  for (;;) {
    if (mayStart() || Date.now() - t0 > timeoutMs) {
      try {
        fs.mkdirSync(stateDir, { recursive: true });
        fs.writeFileSync(lockFile(stateDir), JSON.stringify({ pid: process.pid, who, since: new Date().toISOString() }), { flag: "wx" });
        return () => {
          if (cpuLockHolder(stateDir)?.pid === process.pid) fs.rmSync(lockFile(stateDir), { force: true });
        };
      } catch {
        if (!cpuLockHolder(stateDir)) continue; // a dead holder's lock was just removed
      }
    }
    await sleep(pollMs);
  }
}

/** For the local runner, before each measured run: wait while a box build holds the CPU (at most `timeoutMs`). */
export async function waitCpuQuiet(stateDir: string, sleep: (ms: number) => Promise<void>, timeoutMs = 10 * 60_000, pollMs = 2000): Promise<void> {
  const t0 = Date.now();
  while (cpuLockHolder(stateDir) && Date.now() - t0 < timeoutMs) await sleep(pollMs);
}

/* ------------------------------------------------------------------------------------------ */
/* holding a box for other work                                                                */

const holdFile = (stateDir: string, box: string) => path.join(lockRootFor(stateDir), "box", box, "hold.json");

/** Hold a box for work outside the queue (an A/A, a debug run): its runner takes no trial until released. */
export function holdBox(stateDir: string, box: string, reason: string, pid = process.pid): void {
  fs.mkdirSync(path.dirname(holdFile(stateDir, box)), { recursive: true });
  fs.writeFileSync(holdFile(stateDir, box), JSON.stringify({ pid, reason, since: new Date().toISOString() }));
}

export function releaseBox(stateDir: string, box: string): void {
  fs.rmSync(holdFile(stateDir, box), { force: true });
}

/** Who holds a box, if a live process does (a dead holder's hold is removed). */
export function boxHeld(stateDir: string, box: string): { pid: number; reason: string; since: string } | undefined {
  try {
    const h = JSON.parse(fs.readFileSync(holdFile(stateDir, box), "utf-8"));
    if (alive(h.pid)) return h;
    releaseBox(stateDir, box);
  } catch {
    // not held
  }
  return undefined;
}

/** The lab boxes' ssh login banner (sent on every connection, to stderr). */
export const BOX_BANNER = /restricted to authorized persons only|prosecuted to the full extent of the law/i;

/**
 * A box command's output without the ssh login banner: it was the last line of t105's gate output, so the verdict text
 * showed the banner and hid the gate's own FAIL line.
 */
export function stripBoxNoise(text: string, banner: RegExp = BOX_BANNER): string {
  return text.split("\n").filter((l) => !banner.test(l)).join("\n");
}

/* ------------------------------------------------------------------------------------------ */
/* remote execution & leftover-server cleanup (box-exec + JobStore.stop)                       */

export interface RemoteTagRecord {
  box: string;
  host: string;
  sshBin: string;
  sshArgs: string[];
  tag: string;
  jobTags?: string;
  pid: number;
  startedAt: string;
}

const remoteTagFile = (stateDir: string, box: string, tag: string) => path.join(stateDir, "box", box, "active", `${tag}.json`);

export function recordRemoteTag(stateDir: string, rec: RemoteTagRecord): void {
  const f = remoteTagFile(stateDir, rec.box, rec.tag);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(rec));
}

export function clearRemoteTag(stateDir: string, box: string, tag: string): void {
  fs.rmSync(remoteTagFile(stateDir, box, tag), { force: true });
}

/**
 * Remote bash wrapper for box-exec.mjs:
 *  - Workload runs in its own `setsid` session carrying $LOOM_REAP_TAG in LOOM_PROC_TAGS.
 *  - Connection-drop watcher ALSO runs in its own `setsid` session with `trap '' HUP INT TERM` so sshd teardown
 *    SIGHUP cannot kill the watcher before it finishes `reap TERM; sleep 3; reap KILL` (a qwen35 finish on rig2
 *    survived when ssh died and SIGHUP killed the unprotected watcher before it could reap the setsid workload).
 *  - On normal exit of the workload, if any tagged orphan (e.g. a start_new_session server) survived, reap it too.
 */
export function remoteExecScript(opts: {
  envLines?: string;
  passLines?: string[];
  preLines?: string[];
  cwd: string;
  tag: string;
  cmd: string;
  serve?: boolean;
  /** Optional box-side flock path (e.g. `<boxState>/async/gpu.lock`) to enforce exclusive GPU access on the box itself. */
  gpuFlockFile?: string;
}): string {
  const watcherBody = [
    `trap '' HUP INT TERM`,
    `LOOM_REAP_TAG=${sq(opts.tag)}`,
    REAP_SH,
    `while read -r _ <&3; do :; done`,
    `kill -TERM -- -"$1" 2>/dev/null; reap TERM`,
    `if kill -0 "$1" 2>/dev/null || reap_any; then sleep 3; kill -KILL -- -"$1" 2>/dev/null; reap KILL; fi`,
  ].join("\n");
  const lockPre = opts.gpuFlockFile
    ? [
        `mkdir -p ${sq(path.dirname(opts.gpuFlockFile))}`,
        `exec 9>${sq(opts.gpuFlockFile)}`,
        `flock -n 9 || { echo "box-exec: GPU lock ${opts.gpuFlockFile} is busy" >&2; exit 11; }`,
      ]
    : [];
  return [
    opts.envLines ?? "",
    ...(opts.passLines ?? []),
    ...(opts.preLines ?? []),
    `cd ${sq(opts.cwd)} || exit 1`,
    ...lockPre,
    "exec 3<&0",
    `LOOM_REAP_TAG=${sq(opts.tag)}`,
    REAP_SH,
    `setsid env ${TAG_VAR}="\${${TAG_VAR}:+\$${TAG_VAR}:}$LOOM_REAP_TAG" bash -c ${sq(opts.cmd)} ${opts.serve ? "<&3" : "</dev/null"} & p=$!`,
    `setsid bash -c ${sq(watcherBody)} _ "$p" >/dev/null 2>&1 & w=$!`,
    `wait $p; rc=$?; kill -KILL -- -$w 2>/dev/null; kill -KILL $w 2>/dev/null`,
    `if reap_any; then reap TERM; sleep 2; reap KILL; fi`,
    `exit $rc`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Backup remote reap when a local job is stopped (JobStore.stop): if the stopped job had active box-exec commands
 * whose local process died before clean exit, ssh to each box and reap its remote $LOOM_REAP_TAG.
 */
export function reapRemoteTagsForJob(stateDir: string, jobTag: string | undefined, opts: { timeoutMs?: number } = {}): string[] {
  if (!jobTag) return [];
  const boxRoot = path.join(stateDir, "box");
  let boxes: string[] = [];
  try {
    boxes = fs.readdirSync(boxRoot);
  } catch {
    return [];
  }
  const reaped: string[] = [];
  for (const b of boxes) {
    const dir = path.join(boxRoot, b, "active");
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
    } catch {
      continue;
    }
    for (const f of files) {
      const full = path.join(dir, f);
      let rec: RemoteTagRecord | undefined;
      try {
        rec = JSON.parse(fs.readFileSync(full, "utf-8"));
      } catch {
        continue;
      }
      if (!rec?.tag || !rec.jobTags?.split(":").includes(jobTag)) continue;
      // Under test mode, never dial a real remote ssh binary; fake-ssh shims in tests have paths with "/".
      if (process.env.LOOM_DISTRO_TEST && !rec.sshBin.includes("/")) {
        fs.rmSync(full, { force: true });
        continue;
      }
      const script = [
        `LOOM_REAP_TAG=${sq(rec.tag)}`,
        REAP_SH,
        `if reap_any; then reap TERM; sleep 2; reap KILL; fi`,
      ].join("\n");
      try {
        spawnSync(rec.sshBin, [...rec.sshArgs, rec.host, `bash -c ${sq(script)}`], {
          encoding: "utf-8",
          timeout: opts.timeoutMs ?? 20_000,
          stdio: "ignore",
        });
        reaped.push(`${rec.box}:${rec.tag}`);
      } catch {
        // best-effort fallback; the remote setsid watcher handles the common case
      }
      fs.rmSync(full, { force: true });
    }
  }
  return reaped;
}

/**
 * Acquire the GPU lock (when `gpuLocks.enabled`) and box hold without AB-BA deadlock against the box trial runner:
 *   1. Wait until `boxes[name].trial` is empty AND no `boxHeld` exists BEFORE calling `acquireGpu()` (never hold the
 *      GPU lock while waiting for a running trial; also never hold `holdBox` before `acquireGpu` because `gpulock`
 *      treats `boxHeld` as an active GPU holder).
 *   2. Acquire the GPU lock once the box is trial-free.
 *   3. Deadlock-avoidance guard: immediately re-check `boxes[name].trial` and `boxHeld` after acquiring the GPU lock.
 *      If a trial raced onto the box while we waited in the GPU lock queue, IMMEDIATELY release the GPU lock, sleep,
 *      and retry — a GPU-lock holder that has to wait for a trial MUST release the GPU lock first.
 *   4. Only once we hold the GPU lock AND the box is still trial-free, write `holdBox` (and re-check once more).
 */
export async function acquireBoxJobLocks(opts: {
  stateDir: string;
  box: string;
  pid: number;
  reason: string;
  gpuLocksEnabled: boolean;
  acquireGpu: () => Promise<{ release: () => void }>;
  readTrial: () => string | undefined;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
}): Promise<{ release: () => void }> {
  const pollMs = opts.pollMs ?? 15_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const log = opts.log ?? (() => {});
  let said = "";

  for (;;) {
    const trial = opts.readTrial();
    const held = boxHeld(opts.stateDir, opts.box);
    if (trial || held) {
      const why = trial ? `box ${opts.box} runs trial ${trial}` : `box ${opts.box} is held (${held!.reason})`;
      if (why !== said) log(`waiting: ${why}`);
      said = why;
      await sleep(pollMs);
      continue;
    }

    // Step 1: acquire the GPU lock only when the box is currently trial-free and unheld.
    let gpu: { release: () => void } | undefined;
    if (opts.gpuLocksEnabled) {
      gpu = await opts.acquireGpu();
    }

    // Step 2: deadlock-avoidance check — a GPU-lock holder that would have to wait for a trial MUST release immediately!
    const racedTrial = opts.readTrial();
    const racedHold = boxHeld(opts.stateDir, opts.box);
    if (racedTrial || racedHold) {
      gpu?.release();
      const why = racedTrial ? `box ${opts.box} runs trial ${racedTrial}` : `box ${opts.box} is held (${racedHold!.reason})`;
      log(`deadlock-avoidance: ${why}; released GPU lock to retry`);
      await sleep(pollMs);
      continue;
    }

    // Step 3: write box hold now that we own the GPU lock and verify no trial slipped in.
    holdBox(opts.stateDir, opts.box, opts.reason, opts.pid);
    const finalTrial = opts.readTrial();
    if (finalTrial) {
      if (boxHeld(opts.stateDir, opts.box)?.pid === opts.pid) releaseBox(opts.stateDir, opts.box);
      gpu?.release();
      log(`deadlock-avoidance: box ${opts.box} started trial ${finalTrial} during hold; released GPU lock and hold to retry`);
      await sleep(pollMs);
      continue;
    }

    return {
      release: () => {
        if (boxHeld(opts.stateDir, opts.box)?.pid === opts.pid) releaseBox(opts.stateDir, opts.box);
        gpu?.release();
      },
    };
  }
}
