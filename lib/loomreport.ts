/**
 * loom_report: a trial's compile report for one kernel, against the champion's, without hand-run compile commands
 * (Neon ran about 35, some with bad flags, and never opened the 28 reports the harness had written).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { type LoomConfig, fillTemplate } from "./config.ts";
import type { Runner } from "./exec.ts";
import { formatKernelReport, type KernelResources, parseCompileReport } from "./kernels.ts";
import { shell, localEnv } from "./platform.ts";
import { readState } from "./state.ts";

const read = (file: string, kernel: string) => {
  try {
    return parseCompileReport(JSON.parse(fs.readFileSync(file, "utf-8")), kernel);
  } catch {
    return undefined;
  }
};

export async function loomReport(d: { cfg: LoomConfig; run: Runner }, p: { trial: string; kernel: string }): Promise<string> {
  const { cfg } = d;
  if (!/^t\d+$/.test(p.trial)) return `trial is a trial id such as t10, not ${p.trial}`;
  const mine = path.join(cfg.stateDir, `report-${p.trial}-${p.kernel}.json`);
  const cur = read(mine, p.kernel);
  if (!cur) {
    const have = fs.readdirSync(cfg.stateDir).filter((f) => f.startsWith(`report-${p.trial}-`)).map((f) => f.slice(`report-${p.trial}-`.length, -5));
    return `No compile report for ${p.kernel} in ${p.trial}${have.length ? `; it has: ${have.join(", ")}` : ": declare kernels in loom_try (kernels: [...]) and the harness compiles and keeps a report for each"}.`;
  }
  const st = readState(cfg.stateDir);
  const champ = st.champion;
  let prev: ReturnType<typeof read>;
  let note = "";
  if (champ?.pkg && champ.label !== p.trial) {
    const r = await packageReport(d, { pkg: champ.pkg, label: champ.label, pkgHash: champ.pkgHash }, p.kernel, !!st.measuring);
    prev = r.res;
    if (r.why === "failed") note = `\n  (the champion ${champ.label} has no ${p.kernel}: it did not compile there)`;
    else if (r.why === "busy" || r.why === "no-command") note = `\n  (no comparison yet: the champion's report is compiled ${r.why === "busy" ? "after the timed stage ends" : "when commands.compile is set"})`;
  }
  return formatKernelReport(p.kernel, cur, prev, p.trial, prev ? champ?.label : undefined) + note;
}

/** A package's cached compile report for one kernel (packageReport's file), or undefined: never compiles. */
export function cachedReport(stateDir: string, pkg: { label: string; pkgHash?: string }, kernel: string): KernelResources | undefined {
  const file = path.join(stateDir, "kernel-reports", `${pkg.pkgHash ?? pkg.label}-${kernel}.json`);
  return fs.existsSync(file) ? read(file, kernel) : undefined;
}

/**
 * A built package's compile report for one kernel, compiled once into .loom-distro/kernel-reports (a package never
 * changes once built). Not while a timed stage runs (`busy`): compiling would load the CPU under the measurement.
 */
export async function packageReport(d: { cfg: LoomConfig; run: Runner }, pkg: { pkg: string; label: string; pkgHash?: string }, kernel: string, busy: boolean): Promise<{ res?: KernelResources; why?: "failed" | "busy" | "no-command" }> {
  const { cfg } = d;
  const dir = path.join(cfg.stateDir, "kernel-reports");
  const file = path.join(dir, `${pkg.pkgHash ?? pkg.label}-${kernel}.json`);
  if (!fs.existsSync(file)) {
    if (!cfg.commands.compile) return { why: "no-command" };
    if (busy) return { why: "busy" };
    fs.mkdirSync(dir, { recursive: true });
    const cmd = fillTemplate(cfg.commands.compile, { kernel, report: file, pkg: pkg.pkg, label: pkg.label, src: cfg.workspace, workspace: cfg.workspace, python: cfg.python, venv: cfg.venv, skills: cfg.skillsDir, hash: "report" });
    const r = await d.run(...shell(cmd), { cwd: cfg.workspace, env: localEnv(cfg), timeoutMs: 300_000 });
    if (r.code !== 0) return { why: "failed" };
  }
  const res = read(file, kernel);
  return res ? { res } : { why: "failed" };
}
