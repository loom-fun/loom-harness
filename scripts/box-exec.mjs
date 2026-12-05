// Run one command template on a box (lib/box.ts): map local paths to the box's, ship the packages it names (once
// each), and run it over ssh. The remote command runs in its own process group, which is terminated when the
// connection closes, so stopping this process (a killed trial, a pause) stops the work on the box too.
//
//   node box-exec.mjs WORKSPACE BOX COMMAND [ARGS...]
//   node box-exec.mjs WORKSPACE BOX --prune-trees      (remove trial trees there whose trial has ended here)
//
// The trial's frozen source ({src} = STATE/trees/tN) is shipped too when a command names it (a gate's --kit {src}/kit),
// each time (rsync sends only what changed; a tree is the source scope, a few MB).
//
// transfer.delta (home data cap, 2026-11-26): a new package goes as a delta against the packages last shipped to that
// box, a new tree against the last tree shipped there (trees/.basis, refreshed box-side): 16 MB -> 0.2-2.6 MB a package.
// transfer.log: each transfer's bytes go to STATE/box/NAME/traffic.jsonl.
//
// LOOM_PERF_URL and LOOM_DISTRO_RUN are passed through (warm A/B; the run marker).

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const [ws, name, ...rest] = process.argv.slice(2);
if (!ws || !name || !rest.length) {
  console.error("usage: box-exec.mjs WORKSPACE BOX COMMAND [ARGS...]");
  process.exit(2);
}
const { HARNESS_ROOT, loadConfig } = await import("../lib/config.ts");
const { TAG_VAR, newTag } = await import("../lib/proctag.ts");
const { clearRemoteTag, existingDirsScript, findBox, inputContent, inputHash, logTraffic, mapPaths, pkgBases, pkgsIn, pruneTreesScript, recordRemoteTag, remoteExecScript, rsyncBytes, stagePkg, treeBasis, treesIn, workspaceInputs } = await import("../lib/box.ts");
const cfg = loadConfig(ws);
const box = findBox(cfg, name);
const cmd = rest.join(" ");
const sq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const ssh = (remote, opts = {}) => spawnSync(box.sshBin, [...box.sshArgs, box.host, remote], { encoding: "utf-8", ...opts });

const boxDir = path.join(cfg.stateDir, "box", name);
if (cmd === "--prune-trees") {
  const r = ssh(pruneTreesScript(cfg.stateDir, box.pathMap));
  if (r.status !== 0) console.error(`box ${name}: removing ended trial trees failed: ${r.stderr || r.stdout}`);
  process.exit(r.status ?? 1);
}
const { delta, log: logBytes } = cfg.transfer;
const stats = logBytes ? ["--stats"] : [];
// what: the traffic log's name for it; extra: rsync options (delta bases).
const rsync = (from, to, what, extra = []) => {
  const r = spawnSync("rsync", ["-a", "--delete", "--exclude", "__pycache__", ...stats, ...extra, "-e", [box.sshBin, ...box.sshArgs].map(sq).join(" "), `${from}/`, `${box.host}:${to}/`], { encoding: "utf-8" });
  if (logBytes && r.status === 0) logTraffic(boxDir, what, "up", rsyncBytes(r.stdout));
  return r;
};
/** The lines of a box command's output that are among WANT (a login banner may come first). */
const among = (out, want) => out.split("\n").filter((l) => want.includes(l));

// The harness's measurement scripts, whenever they changed (the box runs this version of them).
const scripts = path.join(HARNESS_ROOT, "scripts", "loom");
const remoteScripts = mapPaths(scripts, box.pathMap);
if (remoteScripts !== scripts) {
  const h = createHash("sha256");
  for (const f of fs.readdirSync(scripts).filter((f) => f.endsWith(".py")).sort()) h.update(f).update(fs.readFileSync(path.join(scripts, f)));
  const marker = path.join(boxDir, `scripts-${h.digest("hex").slice(0, 12)}`);
  if (!fs.existsSync(marker)) {
    const mk = ssh(`mkdir -p ${sq(remoteScripts)}`);
    const rs = mk.status === 0 ? rsync(scripts, remoteScripts, "scripts") : mk;
    if (rs.status !== 0) {
      console.error(`box ${name}: shipping the harness scripts failed: ${rs.stderr || rs.stdout}`);
      process.exit(1);
    }
    fs.mkdirSync(boxDir, { recursive: true });
    fs.writeFileSync(marker, new Date().toISOString());
  }
}

for (const pkg of pkgsIn(cmd, cfg.stateDir)) {
  const marker = path.join(boxDir, "shipped", path.basename(pkg));
  if (fs.existsSync(marker)) continue;
  const stage = path.join(boxDir, "stage", path.basename(pkg));
  stagePkg(pkg, stage, box.pathMap);
  const dest = mapPaths(pkg, box.pathMap);
  const bases = delta ? pkgBases(boxDir, cfg.stateDir, box.pathMap, path.basename(pkg)) : [];
  const mk = ssh(`mkdir -p ${sq(dest)} && ${existingDirsScript(bases)}`);
  if (mk.status !== 0) {
    console.error(`box ${name}: cannot create ${dest}: ${mk.stderr}`);
    process.exit(1);
  }
  // -c: a file whose content is in a basis is copied there, whatever its time stamp (staging gives every file a new one).
  const extra = among(mk.stdout, bases).flatMap((b) => ["-c", `--copy-dest=${b}`]);
  const rs = rsync(stage, dest, `pkg ${path.basename(pkg)}`, [...new Set(extra)]);
  fs.rmSync(stage, { recursive: true, force: true });
  if (rs.status !== 0) {
    console.error(`box ${name}: shipping ${path.basename(pkg)} failed: ${rs.stderr || rs.stdout}`);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, new Date().toISOString());
}

// Workspace files the command reads (gitignored inputs like bench/golden_dev.json are not on the box otherwise):
// shipped when their content changed since they were last shipped (a sha marker per path).
for (const p of workspaceInputs(cmd, cfg.workspace, cfg.stateDir)) {
  const sha = inputHash(p, box.pathMap);
  const marker = path.join(boxDir, "inputs", createHash("sha256").update(p).digest("hex").slice(0, 16));
  if (fs.existsSync(marker) && fs.readFileSync(marker, "utf-8") === sha) continue;
  const dest = mapPaths(p, box.pathMap);
  const dir = fs.statSync(p).isDirectory();
  const mk = ssh(`mkdir -p ${sq(dir ? dest : path.posix.dirname(dest))}`);
  // A file goes through a staged copy with this machine's paths mapped (.json; lib/box.ts inputContent).
  let from = p;
  if (!dir) {
    from = path.join(boxDir, "stage-inputs", path.basename(marker), path.basename(p));
    fs.mkdirSync(path.dirname(from), { recursive: true });
    fs.writeFileSync(from, inputContent(p, box.pathMap));
  }
  const what = `input ${path.relative(cfg.workspace, p)}`;
  let rs = mk.status !== 0 ? mk : dir ? rsync(p, dest, what) : spawnSync("rsync", ["-c", ...stats, "-e", [box.sshBin, ...box.sshArgs].map(sq).join(" "), from, `${box.host}:${dest}`], { encoding: "utf-8" });
  if (!dir && logBytes && rs.status === 0) logTraffic(boxDir, what, "up", rsyncBytes(rs.stdout));
  if (!dir) fs.rmSync(path.dirname(from), { recursive: true, force: true });
  if (rs.status !== 0) {
    console.error(`box ${name}: shipping the input ${path.relative(cfg.workspace, p)} failed: ${rs.stderr || rs.stdout}`);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, sha);
}

const trees = treesIn(cmd, cfg.stateDir);
const basis = treeBasis(cfg.stateDir, box.pathMap);
if (trees.length) {
  const mk = ssh([pruneTreesScript(cfg.stateDir, box.pathMap), ...trees.map((t) => `mkdir -p ${sq(mapPaths(t, box.pathMap))}`), delta ? existingDirsScript([basis]) : ""].join("\n"));
  if (mk.status !== 0) {
    console.error(`box ${name}: cannot create the trial tree there: ${mk.stderr}`);
    process.exit(1);
  }
  const extra = among(mk.stdout, [basis]).length ? ["-c", `--copy-dest=${basis}`] : [];
  for (const t of trees) {
    const rs = rsync(t, mapPaths(t, box.pathMap), `tree ${path.basename(t)}`, extra);
    if (rs.status !== 0) {
      console.error(`box ${name}: shipping the trial tree ${path.basename(t)} failed: ${rs.stderr || rs.stdout}`);
      process.exit(1);
    }
  }
}

const serve = rest.at(-1) === "--serve";
const pass = ["LOOM_PERF_URL", "LOOM_DISTRO_RUN"].filter((k) => process.env[k]).map((k) => `export ${k}=${sq(process.env[k])}`);
const remoteTag = newTag(`bx-${name}`);
// Box-side enforced GPU flock (opt-in via box.gpuFlock; default off so legacy detached box jobs are undisturbed).
const gpuFlockFile =
  typeof box.gpuFlock === "string"
    ? box.gpuFlock
    : box.gpuFlock === true
      ? path.join(mapPaths(cfg.stateDir, box.pathMap), "async", "gpu.lock")
      : undefined;
const script = remoteExecScript({
  envLines: box.env ?? "",
  passLines: pass,
  preLines: [delta && trees.length ? `rsync -a --delete --exclude __pycache__ ${sq(mapPaths(trees.at(-1), box.pathMap))}/ ${sq(basis)}/ >/dev/null 2>&1 || true` : ""].filter(Boolean),
  cwd: mapPaths(cfg.workspace, box.pathMap),
  tag: remoteTag,
  cmd: mapPaths(cmd, box.pathMap),
  serve,
  ...(gpuFlockFile ? { gpuFlockFile } : {}),
});
recordRemoteTag(cfg.stateDir, {
  box: name,
  host: box.host,
  sshBin: box.sshBin,
  sshArgs: box.sshArgs,
  tag: remoteTag,
  jobTags: process.env[TAG_VAR],
  pid: process.pid,
  startedAt: new Date().toISOString(),
});
const child = spawn(box.sshBin, [...box.sshArgs, box.host, `bash -c ${sq(script)}`], { stdio: ["pipe", "inherit", "inherit"] });
child.stdin.on("error", () => {});
let stopping = false;
const stopRemote = () => {
  if (stopping) return;
  stopping = true;
  // Close stdin FIRST while ssh is still open so the remote setsid watcher receives clean EOF on fd 3 immediately
  // (even through ProxyJump), then escalate to SIGTERM / SIGKILL on ssh if it lingers.
  try {
    child.stdin.end();
  } catch {
    // already closed
  }
  setTimeout(() => {
    try {
      child.kill("SIGTERM");
    } catch {
      // gone
    }
  }, 2500).unref();
  setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // gone
    }
  }, 5500).unref();
};
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, stopRemote);
// A --serve command (warm A/B) is stopped by closing its stdin: pass that on. Other commands get a closed stdin
// from the start, which must not stop them.
if (serve) {
  process.stdin.on("end", () => child.stdin.end());
  process.stdin.on("error", () => {});
  process.stdin.resume();
}
child.on("exit", (code, signal) => {
  // Only remove the active-tag marker when the remote command exited on its own (clean exit already reaped remote
  // orphans). On signal-stop, leave the marker briefly if ssh was killed abruptly so JobStore.stop's fallback can reap.
  if (!stopping || code !== null) clearRemoteTag(cfg.stateDir, name, remoteTag);
  process.exit(code ?? (signal ? 1 : 0));
});
