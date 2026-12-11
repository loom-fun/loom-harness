#!/usr/bin/env node
// Automatic dev -> main promotion (auto-main 2/3; harness_tasks/auto_main_20261126.md): for the last dev release of
// this workspace, run the three checks on that exact package and write the evidence (lib/mainpromote.ts):
//   1. full gates: the finish run's gates (LEVEL=full) on the released package;
//   2. self-consistency (T=1 drafted == undrafted 100/100, logits bitwise) on autoRelease.main.box;
//   3. perf vs the CURRENT main package (fetched by sha) on the same box: a primary resolved better, CI clear of zero.
// PROMOTE: run commands.release.main ({evidence}, {devsha}, {mainsha}: hf_push_main.py) and emit promoted-main;
// HOLD: emit promote-main-failed with the reasons. usage: main-promote.mjs WS [--no-push]
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const H = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ws = process.argv[2];
const noPush = process.argv.includes("--no-push");
const { loadConfig, fillTemplate } = await import(path.join(H, "lib/config.ts"));
const { readAr } = await import(path.join(H, "lib/autorelease.ts"));
const { finishDirOf } = await import(path.join(H, "lib/hfmessage.ts"));
const { sdkIdentity } = await import(path.join(H, "lib/sdkcheck.ts"));
const { boxConfig, findBox, stripBoxNoise } = await import(path.join(H, "lib/box.ts"));
const { acquire } = await import(path.join(H, "lib/gpulock.ts"));
const { commandEnv, shell } = await import(path.join(H, "lib/platform.ts"));
const { readState } = await import(path.join(H, "lib/state.ts"));
const { emitEvent } = await import(path.join(H, "lib/events.ts"));
const { runRounds, decide } = await import(path.join(H, "lib/measure.ts"));
const { deviceKey, floorsFrom, readCalibration } = await import(path.join(H, "lib/calibrate.ts"));
const { sdkVersion } = await import(path.join(H, "lib/conditions.ts"));
const { higherIsBetter } = await import(path.join(H, "lib/stats.ts"));
const { lastJson } = await import(path.join(H, "lib/exec.ts"));
const M = await import(path.join(H, "lib/mainpromote.ts"));

const local = loadConfig(ws);
const main = local.autoRelease.main ?? {};
const boxName = main.box;
if (!boxName) throw new Error("autoRelease.main.box is not set: name the box the main is measured on");
const cfg = boxConfig(local, findBox(local, boxName));
const log = (m) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);
const fail = (why) => {
  emitEvent(local, "promote-main-failed", why.slice(0, 600));
  console.error(why);
  process.exit(1);
};

// The candidate: this workspace's last dev release (its sha, champion and package).
// Its own package and commit, not the current champion's: with frequent keeps the champion has usually moved on (qwen35:
// t48 was champion when t42 was the last dev release).
const last = readAr(local.stateDir).last;
if (!last?.sha) fail("no dev release recorded (autorelease.json last.sha)");
const pkg = last.pkg ? path.join(local.stateDir, "pkgs", last.pkg) : "";
if (!pkg || !fs.existsSync(pkg)) fail(`the last dev release's package (${last.label} ${last.pkg ?? "?"}) is no longer in ${path.join(local.stateDir, "pkgs")}`);
const live = readState(local.stateDir).champion;
const commit = live?.label === last.label && live.commit ? live.commit : execFileSync("git", ["-C", local.workspace, "log", "--format=%H", "-1", `--grep=^champion ${last.label}:`], { encoding: "utf-8" }).trim();
if (!commit) fail(`no "champion ${last.label}:" commit in ${local.workspace}`);
const champ = { label: last.label, pkg, commit };
const info = JSON.parse(fs.readFileSync(path.join(local.workspace, "pub", "info.json"), "utf-8"));
const repo = String(info.repo ?? "");
if (!repo) fail("pub/info.json names no repo");
const programs = (p) =>
  execFileSync(local.python, ["-c", `import sys; sys.path.insert(0, ${JSON.stringify(path.join(local.skillsDir, "loom-benchmark", "scripts", "card"))}); import card_lib; print(card_lib.programs_sha256(${JSON.stringify(p)}))`], { encoding: "utf-8" }).trim();
const sdkNow = sdkIdentity(local.venv) ?? null;

// The current main head and its package, fetched by sha.
const mainSha = execFileSync(path.join(local.venv, "bin", "python"), ["-c", `from huggingface_hub import HfApi; print([b.target_commit for b in HfApi().list_repo_refs(${JSON.stringify(repo)}).branches if b.name == "main"][0])`], { encoding: "utf-8" }).trim();
// autoRelease.main.standIn (lib/config.ts MainStandIn): while main is still that commit, its stand-in package is measured.
const standIn = M.standInFor(main.standIn, mainSha);
const mainDir = standIn ? path.resolve(local.workspace, standIn.pkg) : path.join(local.stateDir, "main", mainSha.slice(0, 12));
if (standIn) {
  if (!fs.existsSync(path.join(mainDir, "model.json"))) fail(`autoRelease.main.standIn: no package at ${mainDir}`);
  log(`main ${mainSha.slice(0, 12)} is measured through its stand-in ${standIn.label} (${mainDir})`);
} else if (!fs.existsSync(path.join(mainDir, "model.json"))) {
  log(`fetching main ${mainSha.slice(0, 12)} of ${repo}`);
  fs.mkdirSync(mainDir, { recursive: true });
  const r = spawnSync(path.join(local.venv, "bin", "loom-fetch"), [`huggingface:${repo}@${mainSha}`, `--output=${mainDir}`, "--no-input", ...M.fetchOriginArgs(local.workspace)], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 4 * 3600_000 });
  if (r.status !== 0) fail(`fetching main ${mainSha.slice(0, 12)} failed: ${(r.stderr || r.stdout).slice(-400)}`);
}

// Staged like a built package under pkgs/<10 hex> (box-exec ships only those; the weights are symlinks to the local
// model files, mapped to the box's), and kept from package cleanup while this runs.
const { modelFiles } = await import(path.join(H, "lib/boxsetup.ts"));
const { updateState } = await import(path.join(H, "lib/state.ts"));
const mainPkg = path.join(local.stateDir, "pkgs", mainSha.slice(0, 10));
const twins = [...modelFiles(JSON.parse(fs.readFileSync(path.join(local.workspace, "cfg.json"), "utf-8"))), ...fs.readdirSync(path.join(pkg, "parameter")).map((f) => fs.realpathSync(path.join(pkg, "parameter", f)))];
const staged = M.stageFetchedPackage(mainDir, mainPkg, twins);
log(`main package staged as ${path.basename(mainPkg)} (${staged.linked} weights linked to local models, ${staged.copied} hard-linked)`);
updateState(local.stateDir, (s) => {
  s.pkgsInUse = { ...(s.pkgsInUse ?? {}), automain: [path.basename(mainPkg), path.basename(pkg)] };
});
process.on("exit", () => updateState(local.stateDir, (s) => void delete s.pkgsInUse?.automain));

// 1. Full gates: the finish run on this package.
const fd = finishDirOf(local, champ.label, pkg);
if (!fd) fail(`no passing finish of ${champ.label} on ${path.basename(pkg)}`);
let gateSdk = sdkNow;
try {
  gateSdk = JSON.parse(fs.readFileSync(path.join(fd, "stages-sdk.json"), "utf-8"))["gates-full"] ?? sdkNow;
} catch {
  // an older finish: the venv's
}
const gates_full = M.gatesFromFinish(fd, "local", gateSdk);
log(`gates_full: ${gates_full.pass ? "pass" : "FAIL"}`);

// The strict quality gate (quality.numericGate; lib/numericgate.ts gateForMain): the dev head against the exact build of
// its own tree and the current main, before main moves. A failure bisects the dev releases since the last main, holds
// main (the event and a revert-or-fix item are gateForMain's) and ends this run; so does a check that cannot run.
let strict_gate;
if (local.quality.numericGate?.enabled) {
  const NG = await import(path.join(H, "lib/numericgate.ts"));
  const { Ledger } = await import(path.join(H, "lib/ledger.ts"));
  const { Git } = await import(path.join(H, "lib/git.ts"));
  const { defaultRunner } = await import(path.join(H, "lib/exec.ts"));
  const ledger = new Ledger(local.ledgerPath);
  const git = new Git(defaultRunner, local.workspace, local.source);
  const since = NG.devReleasesSinceMain(ledger);
  const releases = [];
  for (const r of since.pending) {
    const rel = await NG.releaseOf(local, git, ledger, r, defaultRunner);
    if (!rel) fail(`strict gate: no commit or env for dev release ${r.label}`);
    releases.push(rel);
  }
  if (releases.at(-1)?.label !== champ.label) fail(`strict gate: the dev releases since the last main (${releases.map((r) => r.label).join(", ") || "none"}) do not end at ${champ.label}`);
  const mainRel = since.lastMain ? await NG.releaseOf(local, git, ledger, since.lastMain, defaultRunner) : undefined;
  if (since.lastMain && !mainRel) fail(`strict gate: no commit or env for the current main ${since.lastMain.label}`);
  const ng = local.quality.numericGate;
  const gpu = local.gpuLocks.enabled
    ? async (purpose) => {
        const held = await acquire(local.stateDir, ng.gpu, { who: "auto-main strict gate", purpose, priority: "release", timing: true, pid: process.pid }, { share: local.gpuLocks.share, maxWaitMin: local.gpuLocks.maxWaitMin, pollMs: 5000, onWait: (w) => log(`waiting: ${w}`) });
        return () => held.release();
      }
    : undefined;
  const res = await NG.gateForMain({ cfg: local, git, ledger, run: defaultRunner, gpu, log }, releases, mainRel);
  log(res.text.split("\n").slice(0, 4).join(" | "));
  if (res.status !== "pass") {
    console.error(res.text);
    process.exit(1);
  }
  strict_gate = { pass: true, head: champ.label, main: mainRel?.label ?? null, releases: releases.map((r) => r.label), checks: res.gate.tiers.map((t) => ({ check: t.vs ? `${t.tier}/${t.vs}` : t.tier, status: t.status, detail: t.detail })), gpu_min: Number(NG.totalGpuMin(res.cost).toFixed(1)), cost: NG.costLine(res.cost) };
}

// 2 and 3 on the box, under its GPU lock.
const lock = await acquire(local.stateDir, boxName, { who: "auto-main", purpose: `main checks of ${champ.label} (${last.sha.slice(0, 12)})`, priority: "release", timing: true }, { pollMs: 5000, onWait: (w) => log(`waiting: ${w}`) });
let self_consistency;
let perf_vs_main;
try {
  const src = path.join(local.stateDir, "trees", `${champ.label}-main`);
  fs.rmSync(src, { recursive: true, force: true });
  fs.mkdirSync(src, { recursive: true });
  execFileSync("bash", ["-c", `git -C ${JSON.stringify(ws)} archive ${champ.commit} kit | tar -x -C ${JSON.stringify(src)}`]);
  const vars = { label: `${champ.label}-main`, pkg, src, workspace: local.workspace, python: cfg.python, venv: cfg.venv, skills: cfg.skillsDir, hash: "main" };
  const scTpl = main.selfConsistency ?? "{python} {workspace}/scripts/gate_self_consistency.py {pkg} --kit {src}/kit";
  const wrapped = boxConfig({ ...local, commands: { ...local.commands, gate: scTpl } }, findBox(local, boxName)).commands.gate;
  const [prog, args] = shell(fillTemplate(wrapped, vars));
  const r = spawnSync(prog, args, { cwd: local.workspace, env: { ...process.env, ...commandEnv() }, encoding: "utf-8", timeout: 3 * 3600_000 });
  const scOut = stripBoxNoise(r.stdout + r.stderr);
  // The raw output beside the evidence (its source_sha256): a parse can be checked, or redone, without the GPU.
  fs.mkdirSync(path.join(local.workspace, "bench", "main", last.sha), { recursive: true });
  fs.writeFileSync(path.join(local.workspace, "bench", "main", last.sha, "self_consistency.log"), scOut);
  self_consistency = M.selfConsistencyFrom(scOut, boxName, sdkNow);
  log(`self_consistency: ${self_consistency.pass ? "pass" : "FAIL"} (T1 ${self_consistency.t1_identical}, bitwise ${self_consistency.logits_bitwise})`);
  fs.rmSync(src, { recursive: true, force: true });

  // Perf: candidate (trial arm) vs main (champion arm), paired, on this box with its floors.
  // commands.perf, then autoRelease.main.perfExtra (the long-context run), on the box; one round's metrics merged.
  const perfCmds = [cfg.commands.perf, ...(main.perfExtra ?? []).map((t) => boxConfig({ ...local, commands: { ...local.commands, perf: t } }, findBox(local, boxName)).commands.perf)];
  const runPerf = async (p) => {
    const metrics = {};
    for (const tpl of perfCmds) {
      const [pp, aa] = shell(fillTemplate(tpl, { ...vars, pkg: p }));
      const x = spawnSync(pp, aa, { cwd: local.workspace, env: { ...process.env, ...commandEnv() }, encoding: "utf-8", timeout: 3600_000 });
      const j = lastJson(x.stdout);
      if (x.status !== 0 || !j) return { ok: false, detail: stripBoxNoise(x.stderr || x.stdout).slice(-300) };
      Object.assign(metrics, Object.fromEntries(Object.entries(j).filter(([, v]) => typeof v === "number")));
    }
    return { ok: true, metrics };
  };
  const probe = { procs: async () => [], busy: () => [], tempC: () => undefined, exists: () => false, memAvailableBytes: () => undefined };
  const pairs = Number(main.pairs ?? 6);
  const rr = await runRounds({ cfg, probe, sleep: (ms) => new Promise((res) => setTimeout(res, ms)), runPerf }, mainPkg, pkg, pairs, 0);
  if (!rr.ok) fail(`perf vs main could not measure: ${rr.detail}`);
  const floors = floorsFrom(readCalibration(local.stateDir, deviceKey(sdkVersion(cfg.venv), boxName)), local);
  // autoRelease.main.primary / anyPrimaryWins (lib/mainpromote.ts mainMeasure): a long-context win can promote.
  const mcfg = M.mainMeasure(local);
  const d = decide(rr.rounds, mcfg, 0.95, floors);
  perf_vs_main = M.perfVsMain(d, { primary: mcfg.measure.primary, machine: boxName, sdk: sdkNow, minGainPct: Number(main.minGainPct ?? 0), candidate: { sha: last.sha, programs_sha256: programs(pkg) }, baseline: { sha: mainSha, programs_sha256: programs(mainPkg), ...(standIn ? { stand_in: standIn.label } : {}) }, higherIsBetter });
  log(`perf_vs_main: ${perf_vs_main.pass ? "pass" : "FAIL"} (${d.verdict}: ${d.reason})`);
} finally {
  lock.release();
}

const harness = execFileSync("git", ["-C", H, "rev-parse", "--short=12", "HEAD"], { encoding: "utf-8" }).trim();
const ev = M.buildEvidence({ workspace: path.basename(local.workspace), model: local.model, repo, dev_sha: last.sha, main_sha_before: mainSha, package: { programs_sha256: programs(pkg), dir: pkg }, sdk: sdkNow, checks: { gates_full, self_consistency, perf_vs_main, ...(strict_gate ? { strict_gate } : {}) }, harness });
const file = M.writeEvidence(local.workspace, ev);
log(`evidence: ${file} -> ${ev.verdict}${ev.reasons.length ? `: ${ev.reasons.join("; ")}` : ""}`);
if (ev.verdict !== "PROMOTE") fail(`main promotion of ${champ.label} (${last.sha.slice(0, 12)}) held: ${ev.reasons.join("; ")} (evidence ${file})`);
const tpl = local.commands.release?.main;
if (noPush || !tpl) {
  emitEvent(local, "ready-for-release", `main promotion of ${champ.label} (${last.sha.slice(0, 12)}) passed all checks; evidence ${file}${tpl ? "" : " (no commands.release.main configured: not pushed)"}`);
  process.exit(0);
}
// The commit message: the checks with their numbers, then the release notes since the previous main.
const { clearCorrections, hfMessage, finishDirOf: fdOf } = await import(path.join(H, "lib/hfmessage.ts"));
const { Ledger } = await import(path.join(H, "lib/ledger.ts"));
const notes = hfMessage({ cfg: local, ledger: new Ledger(local.ledgerPath), champion: champ.label, target: "main", pubDir: path.join(local.workspace, "pub"), finishdir: fdOf(local, champ.label, pkg) });
const message = path.join(path.dirname(file), "hf_commit_main.md");
fs.writeFileSync(message, M.mainMessage(ev, notes));
const [pp, aa] = shell(fillTemplate(tpl, { evidence: file, devsha: last.sha, mainsha: mainSha, message, workspace: local.workspace, python: local.python, venv: local.venv, skills: local.skillsDir, champion: champ.label, label: champ.label, pkg, tree: local.workspace }));
const push = spawnSync(pp, aa, { cwd: local.workspace, env: { ...process.env, ...commandEnv() }, encoding: "utf-8", timeout: 3 * 3600_000 });
if (push.status !== 0) fail(`main promotion of ${champ.label} (${last.sha.slice(0, 12)}): the push failed: ${stripBoxNoise(push.stderr || push.stdout).slice(-500)}`);
// The release row the next main message chains from (lib/hfmessage.ts releaseChanges: since the previous main release).
new Ledger(local.ledgerPath).append({ kind: "task", label: "release-main", verdict: "PASS", evidence: champ.label, text: `promoted dev ${last.sha} to main (main was ${mainSha}); evidence ${file}`, pkg: path.basename(pkg), sha: last.sha });
clearCorrections(local, "main");
emitEvent(local, "promoted-main", `champion ${champ.label} promoted to main from dev ${last.sha.slice(0, 12)} (evidence ${file})`);
log("promoted");
