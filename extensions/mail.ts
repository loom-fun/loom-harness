// Mail delivery for a pi session with a role (lib/mail.ts; messaging phase 1): with LOOM_MAIL_ROLE set, this session's
// undelivered mail is injected as a message (urgent: steer, at the next turn boundary; else followUp, after the
// current run), starting a turn when the session is idle. Non-urgent mail follows the inbox's "wake" rule
// (lib/inbox.ts): while the agent is idle waiting on a job or trial it waits too (an idle wake-up re-sends the whole
// context uncached), up to supervise.wakeMaxHoldMin. It never touches the editor, so a draft is never mixed or
// erased. Without a role, or in a one-shot (print) session, it does nothing.
//
// loom_post sends a short post to other roles (lanes, mains; lib/mail.ts post), logged in the mail root's posts.jsonl.
// Mail is per project (lib/mail.ts mailRoot): a session started before loom-pi pane new set $LOOM_MAIL_PROJECT takes
// its herdr workspace as its project when it (re)loads, so a reload is enough to stop the cross-project traffic. Until
// herdr has seen the agent its mail waits (a relaunched pi, 2026-12-10, read the shared root and got qwen4's posts),
// for at most PROJECT_WAIT_MS.
import * as path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { loadConfig } from "../lib/config.ts";
import { wakeDue } from "../lib/inbox.ts";
import { JobStore } from "../lib/jobs.ts";
import { workspaceTag } from "../lib/lockroot.ts";
import { POST_MAX_CHARS, formatMail, inbox, mailRoot, markDelivered, myRole, post, register } from "../lib/mail.ts";
import { herdrWorkspaceOf } from "../lib/mux.ts";
import { inFlight } from "../lib/queue.ts";
import { trackJobsRunning, workerJobs } from "../lib/tracks.ts";

const PROJECT_WAIT_MS = 5 * 60_000;

export default function (pi: ExtensionAPI) {
  let role: string | undefined;
  /** When this herdr session began looking for its project; undefined once it has one or needs none. */
  let seeking: number | undefined;
  let timer: NodeJS.Timeout | undefined;
  let ctxRef: any;
  /** The agent is idle, waiting on something whose end will wake it anyway. */
  const idleWaiting = (): { idle: boolean; waiting: boolean; maxHoldMin: number } => {
    const idle = ctxRef?.isIdle?.() !== false && !ctxRef?.hasPendingMessages?.();
    try {
      const cfg = loadConfig(ctxRef?.cwd ?? process.cwd());
      const waiting = inFlight(cfg.stateDir).length > 0 || workerJobs(new JobStore(path.join(cfg.stateDir, "jobs"))).length > 0 || trackJobsRunning(cfg).length > 0;
      return { idle, waiting, maxHoldMin: cfg.supervise.wakeMaxHoldMin };
    } catch {
      return { idle, waiting: false, maxHoldMin: 120 };
    }
  };
  const findProject = async () => {
    if (seeking === undefined) return;
    // Set in this process, so loom-pi mail from the agent's shell uses the same project.
    const project = await herdrWorkspaceOf(role!, process.env.HERDR_PANE_ID).catch(() => undefined);
    if (project) process.env.LOOM_MAIL_PROJECT = project;
    if (project || Date.now() - seeking > PROJECT_WAIT_MS) {
      seeking = undefined;
      register(role!, mailRoot());
    }
  };
  const deliver = () => {
    if (!role || seeking !== undefined) return;
    const pending = inbox(role, { undelivered: true }, mailRoot());
    if (!pending.length) return;
    const w = idleWaiting();
    for (const m of pending) {
      if (!m.urgent && !wakeDue({ ts: m.sentAt }, w)) continue;
      pi.sendMessage({ customType: "loom-mail", content: formatMail(m), display: true }, { deliverAs: m.urgent ? "steer" : "followUp", triggerTurn: true });
      markDelivered(role, m.id, mailRoot());
    }
  };
  pi.on("session_start", async (_e: unknown, ctx: any) => {
    ctxRef = ctx;
    // A helper (a subagent inherits its parent's tmux pane) or a one-shot session is never the role's session.
    role = ctx?.mode === "print" || process.env.PI_SUBAGENT_DEPTH || process.env.PI_SUBAGENT_NAME ? undefined : myRole();
    if (!role) return;
    seeking = !process.env.LOOM_MAIL_PROJECT && !process.env.LOOM_MAIL_ROOT && process.env.HERDR_ENV === "1" ? Date.now() : undefined;
    if (seeking === undefined) register(role, mailRoot());
    await findProject();
    clearInterval(timer);
    timer = setInterval(() => void findProject().then(deliver), 10_000);
    timer.unref();
    deliver();
  });
  pi.on("turn_end", () => findProject().then(deliver));
  pi.on("session_shutdown", () => {
    clearInterval(timer);
    timer = undefined;
  });

  pi.registerTool({
    name: "loom_post",
    label: "Post",
    description: `Tell other lanes or mains something, short (at most ${POST_MAX_CHARS} characters; put detail in a file and name it): a request, a result they depend on, a blocker, or a fact everyone should know. It reaches each addressee as mail (not urgent: with its next wake-up) and is logged in one place (loom-pi mail posts). Use it instead of appending to a shared HANDOFF file.`,
    promptGuidelines: ["Use loom_post for messages to other lanes or mains (requests, results they depend on, blockers, facts); keep each post short and name files for detail."],
    parameters: Type.Object({
      to: Type.Array(Type.String(), { description: "Roles to tell (e.g. kernels, system), or [\"all\"]" }),
      kind: StringEnum(["request", "result", "blocker", "fact"] as const),
      text: Type.String({ description: `What they need to know, at most ${POST_MAX_CHARS} characters` }),
      urgent: Type.Optional(Type.Boolean({ description: "Deliver at their next turn boundary instead of their next wake-up (only when it changes what they are doing now)" })),
    }),
    async execute(_id, p: any, _s, _u, ctx: any) {
      const from = role ?? myRole() ?? workspaceTag(ctx?.cwd ?? process.cwd());
      try {
        const e = post({ from, to: p.to, kind: p.kind, text: String(p.text), urgent: !!p.urgent });
        return { content: [{ type: "text" as const, text: `posted to ${e.to.join(", ")} (${e.ids.length} message${e.ids.length === 1 ? "" : "s"})` }], details: { ids: e.ids } };
      } catch (e) {
        return { content: [{ type: "text" as const, text: `not posted: ${(e as Error).message}` }], details: {} };
      }
    },
  });
}
