/**
 * Absolute quality (docs/redesign-2026-11-25.md F1.1): run the gate on the champion itself, when a session starts and
 * whenever the gate changed. On Inkling, five bugs passed for days because the gates compared candidates with a
 * champion that shared the defect; a self-consistency gate run on the champion shows it at once.
 *
 * Due when quality.championCheck is on and the recorded check is for another champion or another gate fingerprint
 * (the gate command plus the contents of every file it names). A pass recorded by a kept trial's own gate counts.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { HARNESS_ROOT, type LoomConfig, fillTemplate } from "./config.ts";
import { sdkVersion } from "./conditions.ts";
import { emitEvent } from "./events.ts";
import { type Runner, lastJson, tailText } from "./exec.ts";
import type { Git } from "./git.ts";
import { type Probe, preflight } from "./gpu.ts";
import { shell, localEnv } from "./platform.ts";
import { type HarnessState, readState, updateState } from "./state.ts";

/** The gate's identity: its command template and the contents of the files it names (scripts, golden references). */
export function gateFingerprint(cfg: LoomConfig): string | undefined {
  const tpl = cfg.commands.gate;
  if (!tpl) return undefined;
  const fixed: Record<string, string> = { workspace: cfg.workspace, harness: HARNESS_ROOT, skills: cfg.skillsDir, python: cfg.python, venv: cfg.venv };
  // The SDK the gate runs on is part of it: switching hrx-loom makes the champion check due again.
  const h = createHash("sha256").update(tpl).update(`sdk=${sdkVersion(cfg.venv) ?? "unknown"}`);
  const filled = tpl.replace(/\{(\w+)\}/g, (m, k) => fixed[k] ?? m);
  for (const tok of filled.split(/[\s=]+/).map((t) => t.replace(/^['"]|['";]$/g, ""))) {
    if (!tok || tok.includes("{")) continue;
    const p = path.resolve(cfg.workspace, tok);
    try {
      if (fs.statSync(p).isFile()) h.update(`\0${p}\0`).update(fs.readFileSync(p));
    } catch {
      // not a file
    }
  }
  return h.digest("hex").slice(0, 16);
}

/** Is a check of the current champion against the current gate due? */
export function championCheckDue(cfg: LoomConfig, st: HarnessState = readState(cfg.stateDir)): boolean {
  const c = st.champion;
  if (!cfg.quality.championCheck || !cfg.commands.gate || !c?.pkg || !c.commit) return false;
  const r = st.championCheck;
  return !(r && r.label === c.label && r.gate === gateFingerprint(cfg));
}

/** Record a pass for a champion whose gate just ran in its own trial. */
export function recordChampionPass(cfg: LoomConfig, label: string, now = new Date()): void {
  if (!cfg.quality.championCheck) return;
  const gate = gateFingerprint(cfg);
  if (gate) updateState(cfg.stateDir, (s) => {
    s.championCheck = { label, gate, verdict: "pass", at: now.toISOString(), detail: "passed the gate as a trial" };
  });
}

const lockFile = (cfg: LoomConfig) => path.join(cfg.stateDir, "champion-check.lock");
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

export type ChampionCheck = { status: "pass" | "fail" | "skipped"; detail: string };

/** Run the gate on the champion if a check is due. Skipped (nothing recorded) when the GPU is not free or another check runs. */
export async function runChampionCheck(d: { cfg: LoomConfig; run: Runner; git: Git; probe: Probe; owned?: () => { pids: ReadonlySet<number>; roots: ReadonlySet<number> }; now?: () => Date }): Promise<ChampionCheck> {
  const { cfg } = d;
  const now = d.now ?? (() => new Date());
  const st = readState(cfg.stateDir);
  if (!championCheckDue(cfg, st)) return { status: "skipped", detail: "not due" };
  const champ = st.champion!;
  const gate = gateFingerprint(cfg)!;
  const own = d.owned?.();
  const pf = await preflight(cfg, d.probe, own?.pids, own?.roots);
  if (!pf.ok) return { status: "skipped", detail: `the GPU is not free: ${pf.refusals.join("; ")}` };
  try {
    const held = JSON.parse(fs.readFileSync(lockFile(cfg), "utf-8"));
    if (alive(held.pid)) return { status: "skipped", detail: `another champion check runs (pid ${held.pid})` };
    fs.rmSync(lockFile(cfg), { force: true });
  } catch {
    // no lock
  }
  try {
    fs.mkdirSync(cfg.stateDir, { recursive: true });
    fs.writeFileSync(lockFile(cfg), JSON.stringify({ pid: process.pid, since: now().toISOString() }), { flag: "wx" });
  } catch {
    return { status: "skipped", detail: "another champion check just started" };
  }
  const src = path.join(cfg.stateDir, "trees", `champion-check-${champ.label}`);
  try {
    await d.git.exportTo(champ.commit!, src);
    const cmd = fillTemplate(cfg.commands.gate!, { pkg: champ.pkg!, src, label: champ.label, workspace: cfg.workspace, python: cfg.python, venv: cfg.venv, skills: cfg.skillsDir, hash: "champion-check" });
    const r = await d.run(...shell(cmd), { cwd: cfg.workspace, env: localEnv(cfg), timeoutMs: 3_600_000, reapOnExit: true, memoryMax: cfg.jobs?.memoryMaxGB });
    const j = lastJson(r.stdout);
    const combined = r.stdout + r.stderr;
    const infraError =
      r.code === 75 ||
      j?.infra_error === true ||
      String(j?.verdict ?? "").toUpperCase() === "INFRA_ERROR" ||
      /\bINFRA_ERROR\b/.test(combined);
    if (infraError) {
      return { status: "skipped", detail: `gate INFRA_ERROR (unmeasured): ${tailText(combined, 300)}` };
    }
    const pass = r.code === 0 && (j?.verdict === undefined || String(j.verdict).toUpperCase() === "PASS");
    const detail = pass ? "passes the current gate" : tailText(combined, 400);
    updateState(cfg.stateDir, (s) => {
      s.championCheck = { label: champ.label, gate, verdict: pass ? "pass" : "fail", at: now().toISOString(), ...(pass ? {} : { detail }) };
    });
    if (!pass) emitEvent(cfg, "champion-failed", `champion ${champ.label} fails the current gate (a defect the champion shares is invisible to comparisons with it): ${detail.slice(0, 300)}`, { label: champ.label, gate });
    return { status: pass ? "pass" : "fail", detail };
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(lockFile(cfg), { force: true });
  }
}
