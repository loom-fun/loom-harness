/**
 * Process-wide handles the extensions share: the active Trace, so the harness tools can emit decision events into the
 * same store the recorder writes; the agent gate; the last provider payload.
 *
 * They live on globalThis, not in this module's own variables: pi loads each extension without a shared module cache,
 * so every extension gets its own copy of this module. With module variables, setTrace in extensions/trace.ts reached
 * only trace.ts's copy, and every traceEmit from the other extensions went nowhere (2026-11-25: Neon's trace had 32
 * job_start and 28 loom_note calls and not one job_start or note event).
 */

import { AgentGate } from "./gate.ts";
import type { Trace } from "./trace.ts";

interface Shared {
  current?: Trace;
  gate?: AgentGate;
  lastPayload?: unknown;
}
const S: Shared = ((globalThis as any)[Symbol.for("loom-distro.shared")] ??= {});

export const setTrace = (t: Trace | undefined) => {
  S.current = t;
};

/** Emit to the active trace if there is one; never throws. */
export function traceEmit(type: string, fields: Record<string, unknown> = {}): void {
  try {
    S.current?.emit(type, fields);
  } catch {
    // logging must not break a tool
  }
}

export const getTrace = () => S.current;

/** Holds the agent's LLM requests while a background GPU job runs (local agents only). The first copy's gate is everyone's. */
export const gate: AgentGate = (S.gate ??= new AgentGate());

export const setLastPayload = (p: unknown) => {
  S.lastPayload = p;
};
export const getLastPayload = () => S.lastPayload;
