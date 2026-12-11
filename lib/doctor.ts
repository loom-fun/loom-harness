/**
 * `loom-pi doctor`: read-only checks of everything the harness needs.
 * Never starts a server, compiles, or touches the GPU: it lists processes, reads
 * a few files and sysfs values, runs `--version` on pi, python3 and git, and dry-runs the benchmark and guard
 * commands with --check (inputs only, no server).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { HARNESS_ROOT, type LoomConfig, fillTemplate } from "./config.ts";
import { type Runner, defaultRunner, tailText } from "./exec.ts";
import { type Probe, carriesAnyMarker, foreignGpu, listProcs, systemProbe } from "./gpu.ts";
import { markerOwner } from "./lockroot.ts";
import { readOwned } from "./owned.ts";
import { sdkVersion } from "./conditions.ts";
import { killsServers } from "./guard.ts";
import { shell, systemPython, localEnv } from "./platform.ts";
import { readState } from "./state.ts";
import { unmappedLocalPaths } from "./box.ts";
import { cachedCompactionLeftOn } from "./initws.ts";
import { laneConflicts } from "./laneisolation.ts";

export interface Check {
  name: string;
  level: "ok" | "warn" | "fail";
  detail: string;
  fix?: string;
}

export interface DoctorDeps {
  pi?: string;
  root: string;
  run?: Runner;
  probe?: Probe;
  exists?: (p: string) => boolean;
  /** pi's agent dir (its settings.json lists the global packages); default PI_CODING_AGENT_DIR or ~/.pi/agent. */
  piAgentDir?: string;
}

const ok = (name: string, detail: string): Check => ({ name, level: "ok", detail });

/**
 * The harness owns compaction (extensions/compaction.ts: the handoff summary and the resume). A global
 * pi-cached-compaction left on in this project replaces that summary (qwen35, 2026-11-26 05:50: compaction_stored
 * ours:false, and the agent sat idle after it).
 */
export function compactionOwnerCheck(workspace: string, piAgentDir: string): Check {
  const read = (f: string) => {
    try {
      return JSON.parse(fs.readFileSync(f, "utf-8"));
    } catch {
      return undefined;
    }
  };
  const left = cachedCompactionLeftOn(read(path.join(piAgentDir, "settings.json")), read(path.join(workspace, ".pi", "settings.json")));
  return left.length
    ? fail("compaction owner", `${left.join(", ")} (global pi package) is on in ${workspace}: its summary replaces the harness's handoff`, "run: loom-pi init (writes .pi/settings.json with it off; merges an existing one), then reload the agent")
    : ok("compaction owner", "the harness (no global pi-cached-compaction on in this project)");
}

/**
 * A lane must not load a global compaction extension or one that opens interactive dialogs (lib/laneisolation.ts
 * KNOWN_CONFLICTS): checked against what the launcher will leave in .pi/settings.json with this config.
 */
export function laneExtensionsCheck(cfg: Pick<LoomConfig, "workspace" | "stateDir" | "lane">, piAgentDir: string): Check {
  const read = (f: string) => {
    try {
      return JSON.parse(fs.readFileSync(f, "utf-8"));
    } catch {
      return undefined;
    }
  };
  const projectPiDir = path.join(cfg.workspace, ".pi");
  const owned = read(path.join(cfg.stateDir, "lane-pi-settings.json"))?.owned ?? [];
  const left = laneConflicts(read(path.join(piAgentDir, "settings.json")), read(path.join(projectPiDir, "settings.json")), cfg.lane, { agentDir: piAgentDir, projectPiDir, owned });
  return left.length
    ? warn("lane extensions", `a lane here would load ${left.join("; ")}`, `lane.globalExtensions "deny-interactive" (default) without these in lane.allow, or fix the entry for the package in ${path.join(projectPiDir, "settings.json")}`)
    : ok("lane extensions", `no conflicting global extension in a lane (lane.globalExtensions ${cfg.lane.globalExtensions})`);
}
const warn = (name: string, detail: string, fix?: string): Check => ({ name, level: "warn", detail, fix });
const fail = (name: string, detail: string, fix?: string): Check => ({ name, level: "fail", detail, fix });

/**
 * Dry-run the inputs of every benchmark and guard against the champion's package: each perf_decode.py command runs
 * with --check, which reads the package and the benchmark documents without starting a server. A missing input then
 * fails here, at startup, not in the middle of a trial (the Inkling run's t10 lost its win to a missing 64k document).
 */
export async function checkGuardInputs(cfg: LoomConfig, run: Runner, champPkg: string | undefined): Promise<Check[]> {
  if (!champPkg) return [];
  const cmds: Array<[string, string]> = [
    ...(cfg.commands.perf ? [["perf", cfg.commands.perf] as [string, string]] : []),
    ...Object.entries(cfg.commands.perfFocus ?? {}).map(([k, v]) => [`perfFocus.${k}`, v] as [string, string]),
    ...cfg.measure.guards.map((g) => [`guard ${g.name}`, g.command] as [string, string]),
  ].filter(([, c]) => /perf_decode\.py/.test(c));
  const out: Check[] = [];
  for (const [name, tpl] of cmds) {
    let cmd: string;
    try {
      cmd = `${fillTemplate(tpl, { pkg: champPkg, label: "check", src: cfg.workspace, workspace: cfg.workspace, python: cfg.python, venv: cfg.venv, skills: cfg.skillsDir, hash: "check" })} --check`;
    } catch (e) {
      out.push(fail(name, (e as Error).message));
      continue;
    }
    const r = await run(...shell(cmd), { cwd: cfg.workspace, env: localEnv(cfg), timeoutMs: 120_000 });
    out.push(r.code === 0 ? ok(name, "inputs present") : fail(name, `its inputs are not all there: ${tailText(r.stderr || r.stdout, 300)}`, "fix the missing input before a trial depends on it"));
  }
  return out;
}

export async function runDoctor(cfg: LoomConfig, d: DoctorDeps): Promise<Check[]> {
  const run = d.run ?? defaultRunner;
  const exists = d.exists ?? fs.existsSync;
  const probe = d.probe ?? systemProbe(cfg, run);
  const out: Check[] = [];
  const version = async (cmd: string, args: string[]) => {
    try {
      const r = await run(cmd, args, { timeoutMs: 15_000 });
      return r.code === 0 ? (r.stdout || r.stderr).trim().split("\n")[0] : undefined;
    } catch {
      return undefined;
    }
  };

  const piV = d.pi ? await version(d.pi, ["--version"]) : undefined;
  out.push(piV ? ok("pi", `${d.pi} ${piV}`) : fail("pi", "pi was not found or did not run", "install pi, or set LOOM_PI_BIN"));

  const py = systemPython();
  const pyV = await version(py, ["--version"]);
  out.push(pyV ? ok(py, pyV) : fail(py, "needed for the symbol index and trace tools", "install python 3.9+"));

  const gitV = await version("git", ["--version"]);
  out.push(gitV ? ok("git", gitV) : fail("git", "needed for champion snapshots", "install git"));

  out.push(compactionOwnerCheck(cfg.workspace, d.piAgentDir ?? process.env.PI_CODING_AGENT_DIR ?? path.join(process.env.HOME ?? "", ".pi", "agent")));
  out.push(laneExtensionsCheck(cfg, d.piAgentDir ?? process.env.PI_CODING_AGENT_DIR ?? path.join(process.env.HOME ?? "", ".pi", "agent")));
  out.push(exists(path.join(cfg.workspace, "loom-distro.json")) ? ok("config", path.join(cfg.workspace, "loom-distro.json")) : warn("config", `no loom-distro.json in ${cfg.workspace}; defaults apply`, "run: loom-pi init"));

  if (gitV) {
    const r = await run("git", ["rev-parse", "--is-inside-work-tree"], { cwd: cfg.workspace }).catch(() => undefined);
    if (r?.code === 0) {
      const gd = await run("git", ["rev-parse", "--git-dir"], { cwd: cfg.workspace });
      const ex = path.resolve(cfg.workspace, gd.stdout.trim(), "info", "exclude");
      let excluded = false;
      try {
        excluded = fs.readFileSync(ex, "utf-8").split("\n").some((l) => l.trim() === ".loom-distro/" || l.trim() === ".loom-distro");
      } catch {
        // no exclude file
      }
      out.push(excluded ? ok("workspace git", "repo, with .loom-distro/ excluded") : warn("workspace git", "repo, but .loom-distro/ is not excluded: harness files would dirty champion commits", "loom-pi starts a session and excludes it automatically; or run: loom-pi init --git"));
    } else {
      out.push(warn("workspace git", `${cfg.workspace} is not a git repo: no champion snapshots, no revert`, "run: loom-pi init --git"));
    }
  }

  out.push(
    cfg.source.length === 1 && cfg.source[0] === "."
      ? warn("source", "the whole workspace is treated as source code: git snapshots and reverts would include models and packages (the harness refuses if it finds large files)", 'set "source" in loom-distro.json, e.g. ["kit"]')
      : ok("source", cfg.source.join(", ")),
  );

  const sdk = sdkVersion(cfg.venv);
  out.push(sdk ? ok("hrx-loom SDK", `${sdk} (${cfg.venv})`) : warn("hrx-loom SDK", `not found under ${cfg.venv}`, "set venv in loom-distro.json"));
  out.push(exists(cfg.skillsDir) ? ok("skills", cfg.skillsDir) : warn("skills", `${cfg.skillsDir} does not exist`, "set skillsDir in loom-distro.json"));

  const missing = (["build", "perf"] as const).filter((k) => !cfg.commands[k]);
  out.push(
    missing.length
      ? warn("commands", `commands.${missing.join(", commands.")} not set: loom_try cannot run a full trial`, "see config/loom-distro.example.json")
      : ok("commands", `build, perf${cfg.commands.gate ? ", gate" : ""}${cfg.commands.unit ? ", unit" : ""}${cfg.commands.compile ? ", compile" : ""}${cfg.commands.finish ? ", finish" : ""} configured`),
  );
  // The harness runs these commands itself, so the guard never sees them: check them here.
  const templates: Array<[string, string]> = [
    ...Object.entries(cfg.commands).filter((e): e is [string, string] => typeof e[1] === "string"),
    ...Object.entries(cfg.commands.finish ?? {}).map(([k, v]) => [`finish.${k}`, v] as [string, string]),
  ];
  const scriptsIn = (cmd: string) => [...cmd.matchAll(/(?:^|\s)([^\s'"]+\.(?:py|sh|mjs))/g)].map((m) => m[1]);
  for (const [name, tpl] of templates) {
    const filled = tpl.replace(/\{(\w+)\}/g, (_, k) => (k === "workspace" ? cfg.workspace : k === "skills" ? cfg.skillsDir : k === "python" ? cfg.python : k === "venv" ? cfg.venv : k === "harness" ? HARNESS_ROOT : `{${k}}`));
    const bodies = [filled];
    for (const script of scriptsIn(filled)) {
      if (script.includes("{")) continue; // a placeholder filled per trial ({src}, {pkg}): checked when it runs
      const file = path.resolve(cfg.workspace, script.replace(/^~(?=\/)/, process.env.HOME ?? "~"));
      try {
        bodies.push(fs.readFileSync(file, "utf-8").slice(0, 200_000));
      } catch {
        out.push(fail(`commands.${name}`, `runs ${script}, which does not exist (${file})`, "create it, or fix the path in loom-distro.json"));
      }
    }
    if (bodies.some((b) => killsServers(b))) {
      out.push(warn(`commands.${name}`, "kills servers by name (pkill, or ps | kill on loom-serve/llama-server): when the harness runs it, it can stop another run's server", "stop only the server the command started (its own pid), or use the loom-setup stop.sh with a state directory"));
    }
  }

  if (!cfg.commands.gate) out.push(warn("gate", "commands.gate not set: a candidate win is not correctness-checked", "set commands.gate"));

  // GPU state: read-only, and the reason loom_try may refuse to start.
  let procs: Awaited<ReturnType<typeof listProcs>> = [];
  try {
    procs = await listProcs(run);
  } catch {
    // ps unavailable
  }
  const foreign = foreignGpu(procs, new Set(readOwned(cfg.stateDir).map((o) => o.pid)), new Set(), (pid) => carriesAnyMarker(pid, markerOwner(cfg)));
  out.push(
    foreign.length
      ? warn("GPU", `in use by someone else: ${foreign.map((p) => `${p.comm} pid ${p.pid} (${Math.round(p.etimes / 60)} min)`).join(", ")}; loom_try will refuse to start until it ends`)
      : ok("GPU", "no other GPU process running"),
  );
  const avail = probe.memAvailableBytes();
  if (avail !== undefined) {
    const g = avail / 2 ** 30;
    out.push(g < cfg.memory.headroomGiB ? warn("memory", `${g.toFixed(1)} GiB available (headroom ${cfg.memory.headroomGiB} GiB)`) : ok("memory", `${g.toFixed(1)} GiB available`));
  }

  {
    const { deviceKey, readCalibration } = await import("./calibrate.ts");
    const key = deviceKey(sdkVersion(cfg.venv));
    const cal = readCalibration(cfg.stateDir, key);
    out.push(
      cal
        ? ok("calibration", `${key}: ${Object.entries(cal.metrics).slice(0, 2).map(([k, m]) => `${k} ±${(m.halfWidthPct[String(cfg.measure.looks.at(-1))] ?? NaN).toFixed(2)}%`).join(", ")} at ${cfg.measure.looks.at(-1)} pairs (${cal.at.slice(0, 10)})`)
        : warn("calibration", `this machine (${key}) has no A/A calibration: trials assume a ${cfg.noiseFloorPct}% floor it may not resolve`, "after a baseline, run: node scripts/try.mjs <workspace> --calibrate"),
    );
  }

  if (cfg.agent.location === "local") {
    out.push(
      cfg.agent.stopCmd && cfg.agent.startCmd
        ? ok("local agent", `port ${cfg.agent.port}; cold swap configured (stopCmd/startCmd)`)
        : warn("local agent", `port ${cfg.agent.port}: no stop/start commands, so memory is shared only if the agent server runs with --parameter_idle_ms`, "start the agent server with --parameter_idle_ms=<ms>, or set agent.stopCmd and agent.startCmd"),
    );
    if (!cfg.memory.testNeedGiB) out.push(warn("memory need", "memory.testNeedGiB not set: the harness will not wait for memory unless the package declares serve.committed_bytes", "set memory.testNeedGiB"));
  } else out.push(ok("agent", "remote: no GPU memory is shared with the agent"));

  for (const [name, dir] of [["state dir", cfg.stateDir], ["trace dir", cfg.traceDir]] as const) {
    let writable = true;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
    } catch {
      writable = false;
    }
    out.push(writable ? ok(name, dir) : fail(name, `${dir} is not writable`));
  }
  // Waiting for a trial longer than the cache TTL with a large context re-reads it all uncached on wake: the Inkling
  // run lost 6.95M of 8.65M input tokens that way, with beforeWaitTokens at 600k.
  if (cfg.compaction.beforeWaitTokens > 150_000) {
    out.push(warn("compaction", `compaction.beforeWaitTokens is ${cfg.compaction.beforeWaitTokens}: the agent waits for trials with up to that much context, and wakes after the ${cfg.compaction.cacheTtlMin}-min cache has expired`, "set compaction.beforeWaitTokens to about 150000"));
  }
  out.push(...(await checkGuardInputs(cfg, run, readState(cfg.stateDir).champion?.pkg)));
  // A box command that still names a path of this machine fails there (t93: the box vars lacked venv).
  for (const b of cfg.boxes.filter((x) => x.enabled)) {
    const bad = unmappedLocalPaths(cfg, b);
    out.push(bad.length ? fail(`box ${b.name} paths`, bad.map((x) => `${x.command}: ${x.path}`).join("; "), `set the placeholder in boxes[${b.name}].vars or map the path in its pathMap`) : ok(`box ${b.name} paths`, "every remote command maps to the box"));
  }
  return out;
}

export function formatDoctor(checks: Check[]): string {
  const tag = { ok: "ok  ", warn: "WARN", fail: "FAIL" } as const;
  const lines = checks.map((c) => `[${tag[c.level]}] ${c.name}: ${c.detail}${c.fix ? `\n       fix: ${c.fix}` : ""}`);
  const f = checks.filter((c) => c.level === "fail").length;
  const w = checks.filter((c) => c.level === "warn").length;
  return `${lines.join("\n")}\n\n${f ? `${f} problem(s) must be fixed` : "ready"}${w ? `; ${w} warning(s)` : ""}`;
}
