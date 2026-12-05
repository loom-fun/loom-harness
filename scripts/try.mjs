// Run one loom_try from the command line, with no model in the loop: the same pipeline the tool runs (freeze,
// build, kernels, unit, interleaved perf against the champion, confirm, integrity, gate, profile, audit).
//
//   node try.mjs WORKSPACE --lever NAME [--hypothesis TEXT] [--lead ID] [--fix] [--focus F] [--idea ID] [--env K=V]... [--kernels a,b]
//
// Prints the verdict text, then one JSON line {status, trial}. Exit 0 for kept/baseline, 1 for anything else.

import * as path from "node:path";

const argv = process.argv.slice(2);
const ws = argv[0];
const get = (flag) => {
  const out = [];
  for (let i = 1; i < argv.length; i++) if (argv[i] === flag && argv[i + 1] !== undefined) out.push(argv[++i]);
  return out;
};
const lever = get("--lever")[0];
const calibrate = argv.includes("--calibrate");
if (!ws || (!lever && !calibrate)) {
  console.error("usage: try.mjs WORKSPACE --lever NAME [--hypothesis TEXT] [--lead ID] [--fix] [--focus F] [--idea ID] [--env K=V]... [--kernels a,b] [--predict probe:up|down|same[:pct]]... [--dispatched a,b]\n       try.mjs WORKSPACE --calibrate [--pairs N] [--box NAME] [--proxy k1,k2]   (A/A on the champion: what this machine, or that box, can resolve; --proxy: the kernels' device time)");
  process.exit(2);
}
const env = Object.fromEntries(get("--env").map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
const kernels = get("--kernels").flatMap((k) => k.split(",")).filter(Boolean);
const dispatched = get("--dispatched").flatMap((k) => k.split(",")).filter(Boolean);
const { parsePrediction } = await import("../lib/mechanism.ts");
const predict = get("--predict").map((p) => parsePrediction(p) ?? (console.error(`--predict ${p}: expected probe:up|down|same[:pct]`), process.exit(2)));

const { loadConfig } = await import("../lib/config.ts");
const { defaultRunner } = await import("../lib/exec.ts");
const { Git } = await import("../lib/git.ts");
const { systemProbe } = await import("../lib/gpu.ts");
const { Ledger } = await import("../lib/ledger.ts");
const { Trace } = await import("../lib/trace.ts");
const { gatherConditions } = await import("../lib/conditions.ts");
const { readOwned } = await import("../lib/owned.ts");
const { loomTry } = await import("../lib/trial.ts");

const boxName = get("--box")[0];
const { boxConfig, boxProbe, findBox } = await import("../lib/box.ts");
const localCfg = loadConfig(path.resolve(ws));
const cfg = boxName ? boxConfig(localCfg, findBox(localCfg, boxName)) : localCfg;
// LOOM_DISTRO_FAKE_PROBE=quiet (honored only under LOOM_DISTRO_TEST) keeps tests independent of the machine: without
// it a test reads the real GPU temperature, and waits for a cool start whenever this machine's GPU is busy.
const probe = boxName
  ? boxProbe
  : process.env.LOOM_DISTRO_TEST && process.env.LOOM_DISTRO_FAKE_PROBE === "quiet"
    ? { procs: async () => [], busy: () => [0], tempC: () => 45, exists: () => false, memAvailableBytes: () => 100 * 2 ** 30 }
    : systemProbe(cfg, defaultRunner);

if (calibrate) {
  const { deviceKey, formatCalibration, runCalibration, writeCalibration } = await import("../lib/calibrate.ts");
  // An A/A is a timing measurement: with gpuLocks.enabled it holds its GPU's lock (priority quality), so no other GPU work
  // (a halo job, a devtest run) lands on it. Taken before any server starts.
  let gpuLock;
  if (cfg.gpuLocks.enabled) {
    const { acquire } = await import("../lib/gpulock.ts");
    const gpu = boxName ?? "local";
    gpuLock = await acquire(cfg.stateDir, gpu, { who: "calibration", purpose: `A/A on ${gpu}`, priority: "quality", timing: true }, { share: cfg.gpuLocks.share, maxWaitMin: cfg.gpuLocks.maxWaitMin, pollMs: 5000, onWait: (why) => console.log(`waiting for GPU ${gpu}: ${why}`) });
  }
  const { readState } = await import("../lib/state.ts");
  const { fillTemplate } = await import("../lib/config.ts");
  const { lastJson } = await import("../lib/exec.ts");
  const { commandEnv, localEnv, shell } = await import("../lib/platform.ts");
  // A local A/A serves with the configured venv first; a box one gets the box's own env lines.
  const runEnv = () => (boxName ? commandEnv() : localEnv(cfg));
  const { sdkVersion } = await import("../lib/conditions.ts");
  const champ = readState(cfg.stateDir).champion;
  if (!champ?.pkg || !cfg.commands.perf) {
    console.error("calibration needs a champion (run a baseline loom_try first) and commands.perf");
    process.exit(2);
  }
  const pairs = Number(get("--pairs")[0] ?? 10);
  const perfFor = (pkg) => fillTemplate(cfg.commands.perf, { pkg, label: "aa", src: "", workspace: cfg.workspace, python: cfg.python, venv: cfg.venv, skills: cfg.skillsDir, hash: "aa" });
  // With measure.warm the A/A runs as trials would: two servers of the champion, both resident (lib/warm.ts).
  let warm;
  if (cfg.measure.warm && !get("--proxy").length) {
    const { openWarmPair } = await import("../lib/warm.ts");
    const o = await openWarmPair({
      serveCmd: () => `${perfFor(champ.pkg)} --serve`,
      cwd: cfg.workspace,
      env: runEnv(),
      memAvailable: async () => (await probe.refresh?.(), probe.memAvailableBytes()),
      headroomGiB: cfg.memory.headroomGiB,
    });
    if (!o.ok) {
      console.error(`calibration with measure.warm could not start both servers: ${o.detail}`);
      process.exit(1);
    }
    warm = o.pair;
    console.error(`warm A/A: both servers resident${warm.tookGiB !== undefined ? ` (${warm.tookGiB.toFixed(1)} GiB each)` : ""}`);
  }
  // --proxy k1,k2: the A/A of the kernel proxy (lib/kernelproxy.ts): the profile command, the kernels' device time.
  const proxy = get("--proxy").flatMap((k) => k.split(",")).filter(Boolean);
  if (proxy.length && !cfg.commands.profile?.includes("{scenario}")) {
    console.error("--proxy needs commands.profile with a {scenario} placeholder");
    process.exit(2);
  }
  const { proxyMetrics } = await import("../lib/kernelproxy.ts");
  const runProxy = async (pkg) => {
    const cmd = fillTemplate(cfg.commands.profile, { pkg, scenario: cfg.profile.scenarios.decode ?? "dec", label: "aa", src: "", workspace: cfg.workspace, python: cfg.python, venv: cfg.venv, skills: cfg.skillsDir, hash: "aa" });
    const [prog, args] = shell(cmd);
    const r = await defaultRunner(prog, args, { cwd: cfg.workspace, env: runEnv(), timeoutMs: 3_600_000 });
    return r.code === 0 ? proxyMetrics(r.stdout, proxy) : { ok: false, detail: `profile failed: ${(r.stderr || r.stdout).slice(-300)}` };
  };
  // With measure.varySeed on, the A/A varies seeds per pair like a non-exact trial, so the floors include seed variance.
  const seedEnv = (pair) => (cfg.measure.varySeed !== "off" && pair !== undefined ? { LOOM_PERF_SEED: String(cfg.measure.seedBase + pair) } : {});
  const runPerf = proxy.length ? runProxy : async (pkg, arm, pair) => {
    const [prog, args] = shell(perfFor(pkg));
    const r = await defaultRunner(prog, args, { cwd: cfg.workspace, env: { ...runEnv(), ...(warm ? { LOOM_PERF_URL: warm.urls[arm] } : {}), ...seedEnv(pair) }, timeoutMs: 3_600_000 });
    const j = lastJson(r.stdout);
    if (r.code !== 0 || !j) return { ok: false, detail: `perf produced no metrics: ${(r.stderr || r.stdout).slice(-300)}` };
    return { ok: true, metrics: Object.fromEntries(Object.entries(j).filter(([, v]) => typeof v === "number")) };
  };
  const sleepMs = (ms) => new Promise((res) => setTimeout(res, ms));
  // A local A/A with boxes enabled waits for a box runner's local build before each run, as trial runs do (AUDIT P7/P8).
  const { waitCpuQuiet } = await import("../lib/box.ts");
  const beforeRun = !boxName && cfg.boxes.some((b) => b.enabled) ? () => waitCpuQuiet(cfg.stateDir, sleepMs) : undefined;
  const md = { cfg, probe, sleep: sleepMs, runPerf, beforeRun };
  // A calibration is a measurement: mark it, so CPU-heavy commands are held as they are during a trial's timed stages.
  const { updateState } = await import("../lib/state.ts");
  // A box calibration measures on the box: nothing local to hold. Clear only our own marker.
  const { setMeasuring } = await import("../lib/state.ts");
  const mark = (on) => !boxName && updateState(cfg.stateDir, (s) => setMeasuring(s, "calibration", on ? "A/A" : undefined));
  mark(true);
  let r;
  try {
    r = await runCalibration(md, cfg, champ.pkg, pairs, deviceKey(sdkVersion(cfg.venv), boxName));
  } finally {
    await warm?.close();
    mark(false);
    gpuLock?.release();
  }
  if (r.ok && warm) r.cal.warm = true;
  if (!r.ok) {
    console.error(`calibration failed: ${r.detail}`);
    process.exit(1);
  }
  // A proxy A/A adds its kernels' floors to this machine's calibration; it does not replace the end-to-end ones.
  if (proxy.length) {
    const { readCalibration } = await import("../lib/calibrate.ts");
    const prev = readCalibration(cfg.stateDir, r.cal.device);
    if (prev) r.cal = { ...prev, metrics: { ...prev.metrics, ...r.cal.metrics } };
  }
  writeCalibration(cfg.stateDir, r.cal);
  console.log(formatCalibration(r.cal, cfg));
  console.log(JSON.stringify({ status: "calibrated", device: r.cal.device }));
  process.exit(0);
}
const git = new Git(defaultRunner, cfg.workspace, cfg.source);
await git.excludeLocally(".loom-distro");
await git.excludePatterns(cfg.sourceIgnore);
const r = await loomTry(
  {
    cfg,
    run: defaultRunner,
    ledger: new Ledger(cfg.ledgerPath),
    git,
    probe,
    trace: new Trace(cfg.traceDir, { session: "try-cli" }),
    box: boxName,
    conditions: () => gatherConditions({ venv: cfg.venv, skillsDir: cfg.skillsDir }),
    owned: () => ({ pids: new Set(readOwned(cfg.stateDir).map((o) => o.pid)), roots: new Set([process.pid]) }),
  },
  { lever, hypothesis: get("--hypothesis")[0], principle: get("--principle")[0], mechanism: get("--mechanism")[0], lead: get("--lead")[0], fix: argv.includes("--fix") || undefined, focus: get("--focus")[0], idea: get("--idea").length > 1 ? get("--idea") : get("--idea")[0], env, kernels: kernels.length ? kernels : undefined, ...(predict.length ? { predict } : {}), ...(dispatched.length ? { dispatched } : {}), ...(argv.includes("--exact") ? { exact: true } : {}) },
);
console.log(r.summary);
console.log(JSON.stringify({ status: r.status, trial: r.trial }));
process.exit(r.status === "kept" || r.status === "baseline" ? 0 : 1);
