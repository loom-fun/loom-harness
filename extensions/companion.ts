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
import { type LoomConfig, loadConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { JobStore } from "../lib/jobs.ts";
import { Ledger } from "../lib/ledger.ts";
import { getTrace } from "../lib/shared.ts";
import { withFeature } from "../lib/features.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const text = (t: string, details: unknown = {}) => ({ content: [{ type: "text" as const, text: t }], details });
const MAX_PER_SESSION = 60;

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

  // The overseer and other internal companions are run by the harness, not asked by the agent.
  const companions = (): Record<string, Companion> => Object.fromEntries(Object.entries(resolveCompanions(cfg, readOverrides(cfg))).filter(([, c]) => !c.internal));

  pi.on("session_start", (_e, ctx) => {
    cfg = loadConfig(ctx.cwd);
    asked = 0;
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
