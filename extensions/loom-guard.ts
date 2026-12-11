/**
 * Loom guard: blocks GPU-unsafe and rule-breaking bash commands, breaks tool-call
 * loops, and prepends the skill-dir export the model keeps retyping.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type LoomConfig, loadConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { type Proc, carriesAnyMarker, gpuProcs, listProcs, newGpuProcs } from "../lib/gpu.ts";
import { markerOwner, othersMeasuring, workspaceTag } from "../lib/lockroot.ts";
import { JobStore } from "../lib/jobs.ts";
import { addOwned, foreignGpu, pruneOwned, readOwned } from "../lib/owned.ts";
import { LoopBreaker, approvesRelease, checkCommand, checkQuiet, needsGpuCheck, skillDirPrelude } from "../lib/guard.ts";
import { readState } from "../lib/state.ts";
import { bless, hiddenHit, isProtected, relToWorkspace, verifyProtected } from "../lib/protect.ts";
import { traceEmit } from "../lib/shared.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { withFeature } from "../lib/features.ts";

export default function (piBase: ExtensionAPI) {
  const pi = withFeature("guard", piBase);
  let cfg: LoomConfig;
  let loops: LoopBreaker;
  let cwd = process.cwd();
  const before = new Map<string, Proc[]>();

  pi.on("session_start", (_e, ctx) => {
    cfg = loadConfig(ctx.cwd);
    cwd = ctx.cwd;
    loops = new LoopBreaker(cfg.rules.loopLimit);
  });

  // This workspace's timed measurement, else another workspace's on this machine (they share the GPU and CPU).
  const measuringHere = () => readState(cfg.stateDir).measuring ?? othersMeasuring(cfg.stateDir, workspaceTag(cfg.workspace));
  pi.on("tool_call", async (event: any) => {
    const deny = (reason: string, rule: string) => {
      traceEmit("guard", { tool: event.toolName, rule, reason });
      return { block: true, reason };
    };
    const hid = hiddenHit(cfg.hidden ?? [], cwd, event.toolName, event.input);
    if (hid) return deny(`${hid} is hidden from this session: it is what the harness measures generalization on (held-out prompts), so reading it would spoil it. Its result reaches you as pass or fail per prompt.`, "hidden");
    const loop = loops.record(event.toolName, event.input);
    if (loop) return deny(loop.reason, "loop");
    const EDIT_TOOLS: Record<string, (i: any) => string[]> = {
      edit: (i) => [i?.path],
      write: (i) => [i?.path],
      replace_range: (i) => [i?.path],
      clone_block: (i) => [i?.to?.path],
    };
    const targets = EDIT_TOOLS[event.toolName]?.(event.input).filter((p): p is string => typeof p === "string");
    for (const t of targets ?? []) {
      const rel = relToWorkspace(cfg.workspace, cwd, t);
      if (rel !== undefined && isProtected(rel, cfg.protect)) {
        return deny(`${rel} is protected: it judges your changes (a golden reference, a gate or audit script, or the harness config), so it cannot be edited from this session. If it is wrong, say so and the user will change it.`, "protect");
      }
    }
    if (event.toolName === "job_start") {
      const approval = approvesRelease(String(event.input?.cmd ?? ""));
      if (approval) return deny(approval.reason, "bash");
      if (event.input?.box) return undefined; // runs on another machine: no load here
      const q = checkQuiet(String(event.input?.cmd ?? ""), measuringHere(), Date.now(), cfg.rules.remoteCommands);
      return q ? deny(q.reason, "quiet") : undefined;
    }
    if (event.toolName !== "bash") return undefined;
    const command: string = event.input?.command ?? "";
    const quiet = checkQuiet(command, measuringHere(), Date.now(), cfg.rules.remoteCommands);
    if (quiet) return deny(quiet.reason, "quiet");
    const heavy = needsGpuCheck(command);
    let procs: Proc[] = [];
    if (heavy) {
      procs = await listProcs(defaultRunner).catch(() => []);
      pruneOwned(cfg.stateDir, procs);
      before.set(event.toolCallId, procs);
    }
    const roots = heavy ? new Set(new JobStore(path.join(cfg.stateDir, "jobs")).list().filter((j) => j.state === "running").map((j) => j.pid)) : new Set<number>();
    const foreign = heavy ? foreignGpu(procs, new Set(readOwned(cfg.stateDir).map((o) => o.pid)), roots, (pid) => carriesAnyMarker(pid, markerOwner(cfg))) : [];
    const denial = checkCommand(
      command,
      { foreignGpu: foreign, markerPresent: heavy && cfg.gpu.markers.some((m) => fs.existsSync(m)), maxBashTimeoutS: cfg.rules.maxBashTimeoutS, maxSleepS: cfg.rules.maxSleepS },
      event.input?.timeout,
    );
    if (denial) return deny(denial.reason, "bash");
    const prelude = skillDirPrelude(command, cfg.skillsDir);
    if (prelude) event.input.command = prelude + command;
    return undefined;
  });

  // Servers that appeared during a launching command are ours from now on.
  pi.on("tool_result", async (event: any) => {
    const prior = before.get(event.toolCallId);
    if (!prior) return;
    before.delete(event.toolCallId);
    const after = await listProcs(defaultRunner).catch(() => []);
    addOwned(cfg.stateDir, newGpuProcs(prior, after));
  });

  pi.registerCommand("loom-protect", {
    description: "Protected files: /loom-protect (status) | /loom-protect bless (approve their current contents)",
    handler: async (args, ctx: any) => {
      if ((args ?? "").trim() === "bless") {
        const fp = bless(cfg.workspace, cfg.stateDir, cfg.protect);
        return ctx.ui.notify(`approved ${Object.keys(fp).length} protected file(s)`, "info");
      }
      const v = verifyProtected(cfg.workspace, cfg.stateDir, cfg.protect);
      ctx.ui.notify(v.changed.length ? `changed since approved: ${v.changed.join(", ")}` : v.firstUse ? "protected files approved now (first use)" : "protected files unchanged", v.changed.length ? "warning" : "info");
    },
  });
}
