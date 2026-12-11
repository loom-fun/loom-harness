/**
 * companion: ask another model (a "companion" the user defined) a question.
 *
 * The agent chooses who to ask and what; the user chose the model, effort, role, tools and timeout in
 * `loom-distro.json` (or `/companion set`). Slow companions run as background jobs and the answer is delivered
 * when it is ready, so the agent is not blocked and no timeout of its own can discard the answer.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Companion, execute, formatDone, prepare, resolveCompanions, saveBrief } from "../lib/companion.ts";
import { HARNESS_ROOT, type LoomConfig, loadConfig } from "../lib/config.ts";
import { gpuRunCommand } from "../lib/gpulock.ts";
import { track as findTrack, trackOf } from "../lib/tracks.ts";
import { defaultRunner } from "../lib/exec.ts";
import { JobStore } from "../lib/jobs.ts";
import { Ledger } from "../lib/ledger.ts";
import { analyseLever, leverAdvice } from "../lib/levernotes.ts";
import { getTrace } from "../lib/shared.ts";
import { withFeature } from "../lib/features.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const text = (t: string, details: unknown = {}) => ({ content: [{ type: "text" as const, text: t }], details });
const MAX_PER_SESSION = 60;
const MAX_IMPLEMENT_PER_SESSION = 200;
/** Jobs named companion-* deliver their answer's head as a loom-companion message (extensions/jobs.ts). */
const IMPLEMENT_JOB = "companion-implementer-";

/** The brief's harness part: where the implementer works, and how GPU work is run here. */
function implementBrief(cfg: LoomConfig, task: string): string {
  const gpu = cfg.gpuLocks.enabled
    ? `- Run GPU work (servers, benchmarks, gates, GPU microbenchmarks) only through the GPU lock: ${gpuRunCommand(HARNESS_ROOT, "local", { purpose: "implementer", who: "implementer" }, "CMD")} (CMD is your command). It waits for trials already on the GPU.`
    : "- GPU work is refused while a trial measures; if that happens, report it instead of retrying in a loop.";
  return [
    task.trim(),
    "",
    "# How to work here",
    `- Workspace: ${cfg.workspace}. Do not commit, push, stash or reset: the engineer reviews your diff and submits it.`,
    gpu,
    `- Put long logs under ${path.join(cfg.stateDir, "implement")} and name them in your report.`,
  ].join("\n");
}

const overridesPath = (cfg: LoomConfig) => path.join(cfg.stateDir, "companions.json");
const readOverrides = (cfg: LoomConfig): Record<string, Record<string, unknown>> => {
  try {
    return JSON.parse(fs.readFileSync(overridesPath(cfg), "utf-8"));
  } catch {
    return {};
  }
};

export default function (piBase: ExtensionAPI) {
  const pi = withFeature("companions", piBase);
  let cfg: LoomConfig;
  let asked = 0;
  let implemented = 0;

  // The overseer and other internal companions are run by the harness, not asked by the agent; the implementer is
  // reached through loom_implement.
  const companions = (): Record<string, Companion> => Object.fromEntries(Object.entries(resolveCompanions(cfg, readOverrides(cfg))).filter(([n, c]) => !c.internal && n !== "implementer"));
  /** The implementer running on a workspace (the main's own, or a track's), if any. */
  const implementing = (c: LoomConfig = cfg) => new JobStore(path.join(c.stateDir, "jobs")).list().find((j) => j.state === "running" && j.name.startsWith(IMPLEMENT_JOB));

  pi.on("session_start", (_e, ctx) => {
    cfg = loadConfig(ctx.cwd);
    asked = 0;
    implemented = 0;
    // implement.enabled off: no tool, and so none of its guidance in the prompt (an A/B against the agent alone).
    if (!cfg.implement.enabled) {
      const active = (pi as any).getActiveTools?.() as string[] | undefined;
      if (active?.includes("loom_implement")) (pi as any).setActiveTools(active.filter((n) => n !== "loom_implement"));
    }
  });

  // While an implementer works on a tree, the main agent neither edits that tree nor freezes it into a trial. With
  // tracks, only the track the edit lands in is locked: the others stay free.
  pi.on("tool_call", (event: any, ctx: any) => {
    if (!cfg || !["edit", "write", "replace_range", "clone_block", "loom_try", "loom_submit"].includes(event.toolName)) return undefined;
    // A loom_submit of a given commit freezes nothing from the work tree.
    if (event.toolName === "loom_submit" && event.input?.commit) return undefined;
    const target = event.toolName === "clone_block" ? event.input?.to?.path : event.input?.path;
    const t = event.toolName === "loom_try" || event.toolName === "loom_submit" || typeof target !== "string" ? undefined : trackOf(cfg, ctx?.cwd ?? cfg.workspace, target);
    const j = implementing(t?.cfg ?? cfg);
    if (!j) return undefined;
    const on = t ? ` on track ${t.name}` : "";
    return { block: true, reason: `The implementer is still working${on} (job ${j.name}): ${event.toolName === "loom_try" || event.toolName === "loom_submit" ? "a trial now would freeze its half-done edits" : "your edit could clash with its edits"}. Work on another track or do GPU-free analysis meanwhile, or end your turn: its report wakes you. To stop it: job_stop ${j.name}${t ? ` track ${t.name}` : ""}.` };
  });

  pi.registerTool({
    name: "loom_implement",
    label: "Implement",
    description:
      "Hand a change you have decided to the implementer: a cheaper model that makes the edits, builds and runs the checks you name in a fresh context, in the background, and reports what it changed and verified. Your context stays for analysis and decisions instead of edit arguments and build logs. Write the brief as for a capable engineer who has not seen your session: the goal and mechanism, the exact files and functions, what to change, constraints (lossless, what must not change), the commands to build and check, and what done looks like. One implementer per workspace at a time: with tracks, one per track, so hand out work on several tracks and keep working while they run; while one works, its tree is its own (your edits there and loom_try wait). Its report arrives as a message.",
    promptGuidelines: [
      "Use loom_implement for implementation once you have decided a change: edits across more than a few lines, then build and checks. Keep reading, searching, profiling, analysis, design and every decision yourself; make one- or two-line edits and fixes you have already diagnosed yourself.",
      "After a loom_implement report, review its diff (git diff --stat, then the changed ranges) before loom_try; if it went wrong, say what in a new loom_implement brief or fix it yourself.",
    ],
    parameters: Type.Object({
      task: Type.String({ description: "The brief: goal and mechanism, files and functions, the change, constraints, build and check commands, what done looks like" }),
      track: Type.Optional(Type.String({ description: "A track of this main (tracks in loom-distro.json): the implementer works in that lane's clone; omit for this workspace" })),
      files: Type.Optional(
        Type.Array(Type.Union([Type.String(), Type.Object({ path: Type.String(), symbol: Type.Optional(Type.String()), start: Type.Optional(Type.Number()), end: Type.Optional(Type.Number()) })]), {
          description: "Files or {path, symbol} / {path, start, end} to include in the brief; the implementer can also read files itself",
        }),
      ),
    }),
    async execute(_id, p: any) {
      // The main's implementer settings (its model) apply on every track.
      const c = resolveCompanions(cfg, readOverrides(cfg)).implementer;
      // Without a model the background job would only fail later (qwen4 lanes, 2026-12: a job per call that died).
      if (!c.model) return text("no implementer model: set piModel or companions.implementer.model in loom-distro.json; nothing was started", { status: "refused" });
      let t: ReturnType<typeof findTrack>;
      try {
        t = findTrack(cfg, p.track);
      } catch (e) {
        return text(String((e as Error).message), { status: "refused" });
      }
      const w = t?.cfg ?? cfg;
      const on = t ? ` on track ${t.name}` : "";
      const busy = implementing(w);
      if (busy) return text(`the implementer is already working${on} (job ${busy.name}); wait for its report, give work on another track, or job_stop ${busy.name} first`, { status: "refused" });
      if (++implemented > MAX_IMPLEMENT_PER_SESSION) throw new Error(`loom_implement limit for this session reached (${MAX_IMPLEMENT_PER_SESSION})`);
      const ledger = new Ledger(cfg.ledgerPath);
      const prep = await prepare(defaultRunner, w, new Ledger(w.ledgerPath), c, { name: c.name, question: implementBrief(w, String(p.task)), files: p.files });
      saveBrief(prep);
      const store = new JobStore(path.join(w.stateDir, "jobs"));
      const reqFile = path.join(w.stateDir, "companion", `${prep.id}.req.json`);
      fs.writeFileSync(reqFile, JSON.stringify({ workspace: w.workspace, name: c.name, id: prep.id, companion: c }));
      const jobName = `${IMPLEMENT_JOB}${prep.id.slice(0, 6)}`;
      const m = store.start({ name: jobName, cmd: `node --disable-warning=ExperimentalWarning "${ROOT}/scripts/companion-run.mjs" "${reqFile}"`, cwd: w.workspace });
      ledger.append({ kind: "consult", label: `${c.name}:${c.model}${t ? `@${t.name}` : ""}`, text: String(p.task).slice(0, 300), evidence: prep.file, verdict: "started" });
      getTrace()?.emit("companion", { name: c.name, model: c.model, effort: c.effort, id: prep.id, background: true, pid: m.pid, ...(t ? { track: t.name } : {}) });
      // Before the build: the brief's closed doors, roof and lever rules (lib/levernotes.ts). Advice only; it has started.
      const wl = new Ledger(w.ledgerPath);
      const lp = { text: String(p.task), outcome: "open" } as const;
      const advice = leverAdvice(w, wl, lp, analyseLever(w, wl, lp), { proposal: true, unknownRoof: false });
      return text(`The implementer (${c.model}${c.effort ? ` ${c.effort}` : ""}) is working on it${on} in the background (job ${jobName}, up to ${Math.round(c.timeoutS / 60)} min). Its report will arrive as a message and is saved to ${prep.file}. Until then that tree is its own: give work on another track, do GPU-free analysis, or end your turn; do not poll.${advice.length ? `\nBefore it builds (advice; stop it with job_stop ${jobName} if this changes your mind):\n${advice.join("\n")}` : ""}`, { job: jobName, id: prep.id, ...(t ? { track: t.name } : {}) });
    },
  });

  pi.registerTool({
    name: "companion",
    label: "Companion",
    description:
      "Ask a companion model a question: a stronger or different model the user set up (e.g. designer = Claude Opus at xhigh effort, reviewer). Name who to ask and write a focused question; name files or functions in the question and the companion can read them itself (read-only). The harness attaches the current state (champion, levers, findings, recent experiments) automatically, so do not retype numbers. Slow companions run in the background: you get the job name immediately and the answer arrives as a message when it is ready, so keep working on something else. You cannot change a companion's model, effort or timeout.",
    parameters: Type.Object({
      name: Type.String({ description: "Which companion, e.g. designer or reviewer (see /companion)" }),
      question: Type.String({ description: "A specific question with the constraints that matter" }),
      files: Type.Optional(
        Type.Array(Type.Union([Type.String(), Type.Object({ path: Type.String(), symbol: Type.Optional(Type.String()), start: Type.Optional(Type.Number()), end: Type.Optional(Type.Number()) })]), {
          description: "Files or {path, symbol} / {path, start, end} to include in the brief; the companion can also read files itself",
        }),
      ),
      background: Type.Optional(Type.Boolean({ description: "Override: wait for the answer (false) or not (true)" })),
    }),
    async execute(_id, p: any) {
      const all = companions();
      const c = all[p.name];
      if (!c) return text(`no companion named ${p.name}; available: ${Object.keys(all).join(", ")}`);
      if (++asked > MAX_PER_SESSION) throw new Error(`companion limit for this session reached (${MAX_PER_SESSION})`);
      const ledger = new Ledger(cfg.ledgerPath);
      const prep = await prepare(defaultRunner, cfg, ledger, c, p);
      const record = (r: { seconds: number; cached: boolean; answer: string; file: string }) => {
        ledger.append({ kind: "consult", label: `${c.name}:${c.model}`, text: String(p.question).slice(0, 300), evidence: r.file, verdict: r.cached ? "cached" : `${r.seconds.toFixed(0)}s, ${r.answer.length} chars` });
        getTrace()?.emit("companion", { name: c.name, model: c.model, effort: c.effort, id: prep.id, cached: r.cached, seconds: r.seconds, chars: r.answer.length, background: false });
      };
      if (prep.cached !== undefined) {
        const r = { answer: prep.cached, cached: true, seconds: 0, file: prep.file };
        record(r);
        return text(`(cached) ${formatDone(c.name, c.model, c.effort, r)}`);
      }
      saveBrief(prep);
      const background = p.background ?? c.background;
      if (!background) {
        const r = await execute(defaultRunner, cfg, prep);
        record(r);
        return text(formatDone(c.name, c.model, c.effort, r), { id: prep.id });
      }
      const store = new JobStore(path.join(cfg.stateDir, "jobs"));
      const reqFile = path.join(cfg.stateDir, "companion", `${prep.id}.req.json`);
      fs.writeFileSync(reqFile, JSON.stringify({ workspace: cfg.workspace, name: c.name, id: prep.id }));
      const jobName = `companion-${c.name}-${prep.id.slice(0, 6)}`;
      const m = store.start({ name: jobName, cmd: `node --disable-warning=ExperimentalWarning "${ROOT}/scripts/companion-run.mjs" "${reqFile}"`, cwd: cfg.workspace });
      ledger.append({ kind: "consult", label: `${c.name}:${c.model}`, text: String(p.question).slice(0, 300), evidence: prep.file, verdict: "started" });
      getTrace()?.emit("companion", { name: c.name, model: c.model, effort: c.effort, id: prep.id, background: true, pid: m.pid });
      return text(`${c.name} (${c.model}${c.effort ? ` ${c.effort}` : ""}) is working on it in the background (job ${jobName}, up to ${Math.round(c.timeoutS / 60)} min). The answer will arrive as a message and is saved to ${prep.file}. Keep working on something else; do not poll.`, { job: jobName, id: prep.id });
    },
  });

  pi.registerCommand("companion", {
    description: "List companions, or change one: /companion set NAME model=opus effort=xhigh timeoutS=3000 background=true",
    handler: async (args, ctx: any) => {
      const [sub, name, ...kvs] = (args ?? "").trim().split(/\s+/).filter(Boolean);
      if (sub === "set" && name) {
        const upd: Record<string, unknown> = {};
        for (const kv of kvs) {
          const [k, ...v] = kv.split("=");
          const val = v.join("=");
          upd[k] = ["timeoutS"].includes(k) ? Number(val) : ["background", "statePacket"].includes(k) ? val === "true" : k === "tools" || k === "context" ? val.split(",") : val;
        }
        const ov = readOverrides(cfg);
        ov[name] = { ...(ov[name] ?? {}), ...upd };
        try {
          resolveCompanions(cfg, ov);
        } catch (e) {
          return ctx.ui.notify(String((e as Error).message), "error");
        }
        fs.mkdirSync(cfg.stateDir, { recursive: true });
        fs.writeFileSync(overridesPath(cfg), JSON.stringify(ov, null, 1));
        return ctx.ui.notify(`${name} updated`, "info");
      }
      const lines = Object.values(companions()).map((c) => `${c.name}: ${c.kind} ${c.model}${c.effort ? ` ${c.effort}` : ""}, ${c.background ? "background" : "foreground"}, timeout ${Math.round(c.timeoutS / 60)} min, tools ${(c.tools ?? []).join(",") || "none"}`);
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
