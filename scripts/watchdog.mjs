#!/usr/bin/env node
// The fleet watchdog (lib/watchdog.ts), from outside herdr. usage:
//   watchdog.mjs [--once] [--restart] [--every S] [--registry FILE] [--memo FILE]
//       look now (--once) or every S seconds (120): herdr's server down, registered agents missing, lanes whose pi
//       exited in their pane. Each new problem: an incident event in the lane's workspace and a ping to the project's
//       overseer (`<project>-overseer`, best effort). --restart starts a dead lane again with --continue (in its pane
//       when it is still open; at most 3 times an hour per lane). Overseers are reported, never restarted.
//   watchdog.mjs install
//       print the commands that install the systemd --user units from templates/systemd (runs nothing)
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { registryFile } from "../lib/agents.ts";
import { checkFleet, mayRestart, newProblems, readMemo, readRegistry, recordRestart, restartArgs } from "../lib/watchdog.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CACHE = path.join(os.homedir(), ".cache", "loom-harness");
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** The commands that install the units (printed only: the user runs them). */
export function installCommands(root = ROOT) {
  const t = path.join(root, "templates", "systemd");
  const u = "~/.config/systemd/user";
  return [
    `mkdir -p ${u}/herdr-server.service.d`,
    `sed "s|@ROOT@|${root}|g; s|@NODE_BIN@|${path.dirname(process.execPath)}|g" ${t}/loom-watchdog.service > ${u}/loom-watchdog.service`,
    `cp ${t}/loom-watchdog.timer ${u}/loom-watchdog.timer`,
    `cp ${t}/herdr-server.service ${u}/herdr-server.service`,
    `cp ${t}/herdr-server.service.d/oom-protect.conf ${u}/herdr-server.service.d/oom-protect.conf`,
    `systemctl --user daemon-reload`,
    `systemctl --user enable --now loom-watchdog.timer`,
    `# herdr's server in its own unit (out of the terminal's scope, protected from the OOM killer): stop the server the`,
    `# terminal started (herdr server stop; its agents end) at a quiet moment, then:`,
    `systemctl --user enable --now herdr-server.service`,
    `systemctl --user show herdr-server.service -p OOMScoreAdjust   # check what took effect`,
    `# restart dead lanes too: add --restart to ExecStart in ${u}/loom-watchdog.service, then systemctl --user daemon-reload`,
  ];
}

/** herdr's state through its socket, or the error reaching it. */
async function herdrView() {
  const { herdrCall } = await import("../lib/mux.ts");
  try {
    const [a, p] = await Promise.all([herdrCall("agent.list", {}), herdrCall("pane.list", {})]);
    return { agents: a?.agents ?? [], panes: p?.panes ?? [] };
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
}

async function defaultDeps() {
  const { ping } = await import("../lib/mux.ts");
  const { loadConfig } = await import("../lib/config.ts");
  const { emitEvent } = await import("../lib/events.ts");
  const { herdrCli, nameAgent, startInHerdr } = await import("../lib/herdrlaunch.ts");
  const loomPi = path.join(ROOT, "bin", "loom-pi");
  return {
    herdrView,
    ping: (target, text) => ping(target, text),
    emit: (dir, text, data) => emitEvent(loadConfig(dir), "incident", text, data),
    /** Start the lane again: in its open pane, else a new tab in its project's herdr workspace; then name it. */
    restart: async (agent, pane) => {
      const piArgs = restartArgs(agent);
      if (pane) herdrCli(["pane", "run", pane, [sq(loomPi), sq(agent.dir), "--", ...piArgs.map(sq)].join(" ")]);
      else pane = startInHerdr({ name: agent.name, dir: agent.dir, label: agent.project, loomPi, piArgs }).pane;
      return nameAgent({ pane, name: agent.name });
    },
    now: () => new Date(),
    log: (m) => console.log(m),
  };
}

/** One look: report new problems, restart dead lanes with --restart. Returns the problems seen. */
export async function look(o, deps) {
  const registry = readRegistry(o.registry);
  const view = await deps.herdrView();
  const problems = checkFleet(registry, view);
  const now = deps.now();
  const r = newProblems(problems, readMemo(o.memo), now);
  let memo = r.memo;
  for (const p of r.fresh) {
    deps.log(`watchdog: ${p.text}`);
    const where = p.kind === "herdr-down" ? registry.filter((a) => a.kind === "loom-pi").map((a) => a.dir) : [p.agent.dir];
    for (const dir of new Set(where)) {
      try {
        deps.emit(dir, `watchdog: ${p.text}`, { watchdog: p.kind });
      } catch (e) {
        deps.log(`watchdog: no event in ${dir}: ${e.message}`);
      }
    }
    // herdr down: nobody in it can be pinged. The overseer missing: it cannot be told about itself.
    if (p.kind === "herdr-down" || p.agent.name === `${p.agent.project}-overseer`) continue;
    const err = await deps.ping(`${p.agent.project}-overseer`, `[watchdog] ${p.text}${o.restart && p.agent.kind === "loom-pi" ? "; restarting it with --continue" : ""}`).catch((e) => e.message);
    if (err) deps.log(`watchdog: overseer not pinged: ${err}`);
  }
  if (o.restart) {
    for (const p of problems) {
      if (p.kind === "herdr-down" || p.agent.kind !== "loom-pi") continue;
      if (!mayRestart(memo, p.agent.name, now)) {
        deps.log(`watchdog: ${p.agent.name} restarted 3 times in the last hour; leaving it`);
        continue;
      }
      memo = recordRestart(memo, p.agent.name, now);
      try {
        const named = await deps.restart(p.agent, p.kind === "agent-exited" ? p.pane : undefined);
        deps.log(`watchdog: restarted ${p.agent.name} with --continue${named ? "" : " (not named yet: herdr did not see the agent)"}`);
      } catch (e) {
        deps.log(`watchdog: restart of ${p.agent.name} failed: ${e.message}`);
      }
    }
  }
  fs.mkdirSync(path.dirname(o.memo), { recursive: true });
  fs.writeFileSync(o.memo, `${JSON.stringify(memo, null, 2)}\n`);
  if (!problems.length) deps.log(`watchdog: ok (${registry.length} registered agent${registry.length === 1 ? "" : "s"})`);
  return problems;
}

export function parseWatchArgs(argv) {
  const o = { once: false, restart: false, every: 120, registry: registryFile(), memo: path.join(CACHE, "watchdog.json"), install: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "install") o.install = true;
    else if (a === "--once") o.once = true;
    else if (a === "--restart") o.restart = true;
    else if (a === "--every") o.every = Number(argv[++i]);
    else if (a === "--registry") o.registry = argv[++i];
    else if (a === "--memo") o.memo = argv[++i];
    else throw new Error(`watchdog: unknown argument ${a}`);
  }
  if (!(o.every > 0)) throw new Error("watchdog: --every needs seconds");
  return o;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const o = parseWatchArgs(process.argv.slice(2));
    if (o.install) {
      console.log(`# loom-pi watchdog install: run these yourself (nothing was installed)\n${installCommands().join("\n")}`);
    } else {
      const deps = await defaultDeps();
      for (;;) {
        await look(o, deps);
        if (o.once) break;
        await new Promise((r) => setTimeout(r, o.every * 1000));
      }
    }
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
}
