/**
 * The overseer: a second model, woken by events (a kept change, a stall, a plateau, a long tool call), that reviews
 * the run the way the supervising session did by hand (docs/supervision.md). Its best catch there: a lever whose
 * partial numbers already decided it, and whose slowdown in an untouched path showed the change was bundled.
 *
 * It answers with one action, and the harness enforces what it may do: steer the agent with evidence, start the
 * scouts, tell the user, or nothing. It never edits code, never answers a question meant for the user, never
 * publishes, and the user's messages, rules and queue take precedence over it.
 */

import { parseJson } from "./scout.ts";
import type { LoomEvent } from "./events.ts";

export type OverseerAction = { action: "none" | "steer" | "tell-user" | "scout"; message: string };

export const OVERSEER_ROLE =
  "You oversee an autonomous agent that optimizes GPU kernels for an LLM inference engine, on behalf of a user who is often away. You read its state (champion, levers, findings, queue, recent experiments and events) and the workspace (read-only). Look for what a careful senior engineer would catch: a measurement that already decides a running experiment, a change that bundles several effects or slows a path it should not touch, a lever closed without a measured reason, a stall or a loop, work that drifts from the user's queue and rules. Intervene only with concrete evidence (numbers, files, ledger ids); most of the time the right action is none. You never write code and never answer questions meant for the user.";

export function overseerQuestion(ev: LoomEvent, recent: string[]): string {
  return [
    `You were woken by this event: ${ev.type}: ${ev.text}`,
    "",
    "Recent events (oldest first):",
    ...recent.map((r) => `- ${r}`),
    "",
    "Decide one action and reply with JSON only:",
    '{"action": "none" | "steer" | "tell-user" | "scout", "message": "<for steer: what the agent should check or do, with the evidence; for tell-user: what the user should know or decide; for scout: why new leads are needed; for none: one line why>"}',
    "steer reaches the agent at its next turn boundary, so keep it short and specific. Prefer none unless the evidence is clear.",
  ].join("\n");
}

export function parseOverseer(answer: string): OverseerAction {
  const j = parseJson(answer) as Partial<OverseerAction> | undefined;
  const action = j?.action && ["none", "steer", "tell-user", "scout"].includes(j.action) ? j.action : undefined;
  if (!action) return { action: "none", message: `no valid action in the overseer's answer: ${answer.slice(0, 200)}` };
  const message = String(j?.message ?? "").trim();
  if (action !== "none" && !message) return { action: "none", message: `the overseer chose ${action} without a message` };
  return { action, message: message.slice(0, 1500) };
}
