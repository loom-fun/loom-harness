/**
 * Turns pi's lifecycle events into trace events.
 *
 * Kept free of the pi runtime so tests can feed it plain objects. Every field
 * is read defensively: a missing field becomes a missing value in the event,
 * never an exception, because a logging bug must not break the agent.
 */

import type { Trace } from "./trace.ts";

type Any = Record<string, any>;

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c: Any) => (typeof c?.text === "string" ? c.text : ""))
    .filter(Boolean)
    .join("\n");
};

export interface Recorder {
  sessionStart(event: Any, ctx: Any): void;
  input(event: Any): void;
  turnEnd(event: Any): void;
  toolCall(event: Any): void;
  toolEnd(event: Any): void;
  compact(event: Any): void;
  model(event: Any): void;
  shutdown(): void;
}

export function createRecorder(trace: Trace, extra: () => Record<string, unknown> = () => ({})): Recorder {
  const counts = { turns: 0, toolCalls: 0, toolErrors: 0, outputTokens: 0, argChars: 0, compactions: 0 };
  const started = new Map<string, number>();

  const safe = <T extends (...a: any[]) => void>(fn: T) =>
    ((...a: any[]) => {
      try {
        fn(...a);
      } catch (e) {
        try {
          trace.emit("trace_error", { message: String((e as Error)?.message ?? e).slice(0, 300) });
        } catch {
          // nothing more to do
        }
      }
    }) as T;

  return {
    sessionStart: safe((event: Any, ctx: Any) => {
      const sm = ctx?.sessionManager;
      trace.emit("session_start", {
        reason: event?.reason,
        cwd: ctx?.cwd ?? sm?.getCwd?.(),
        sessionFile: sm?.getSessionFile?.(),
        model: ctx?.model ? `${ctx.model.provider ?? ""}/${ctx.model.id ?? ""}` : undefined,
        thinking: ctx?.thinkingLevel,
        ...extra(),
      });
    }),

    input: safe((event: Any) => {
      const text = String(event?.text ?? textOf(event?.content) ?? "");
      const s = trace.spill("user_input", text, 2000);
      trace.emit("user_input", { chars: text.length, preview: s.preview, artifact: s.artifact, source: event?.source });
    }),

    turnEnd: safe((event: Any) => {
      const m: Any = event?.message ?? {};
      const blocks: Any[] = Array.isArray(m.content) ? m.content : [];
      const chars = { thinking: 0, text: 0, args: 0 };
      const calls: Array<{ id?: string; name?: string; argChars: number }> = [];
      for (const b of blocks) {
        if (b.type === "thinking") chars.thinking += String(b.thinking ?? "").length;
        else if (b.type === "text") chars.text += String(b.text ?? "").length;
        else if (b.type === "toolCall") {
          const n = JSON.stringify(b.arguments ?? {}).length;
          chars.args += n;
          calls.push({ id: b.id, name: b.name, argChars: n });
        }
      }
      const u: Any = m.usage ?? {};
      counts.turns++;
      counts.outputTokens += Number(u.output ?? 0);
      trace.emit("turn", {
        turn: event?.turnIndex,
        model: m.model ? `${m.provider ?? ""}/${m.model}` : undefined,
        thinking: m.thinkingLevel,
        stop: m.stopReason,
        error: m.errorMessage,
        ms: m.durationMs,
        usage: { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, cost: u.cost?.total },
        ctxTokens: Number(u.input ?? 0) + Number(u.cacheRead ?? 0),
        chars,
        toolCalls: calls,
      });
    }),

    toolCall: safe((event: Any) => {
      const args = event?.input ?? {};
      const json = JSON.stringify(args);
      counts.toolCalls++;
      counts.argChars += json.length;
      if (event?.toolCallId) started.set(event.toolCallId, Date.now());
      // Command-like tools keep the text readable in the preview; everything else is JSON.
      const shown = typeof args.command === "string" ? args.command : json;
      const s = trace.spill(`${event?.toolName ?? "tool"}-args`, json, 400);
      trace.emit("tool_call", {
        id: event?.toolCallId,
        name: event?.toolName,
        argChars: json.length,
        preview: shown.slice(0, 400),
        artifact: s.artifact,
        parent: event?.parentToolCallId,
      });
    }),

    toolEnd: safe((event: Any) => {
      const text = textOf(event?.result?.content ?? event?.result);
      if (event?.isError) counts.toolErrors++;
      const s = trace.spill(`${event?.toolName ?? "tool"}-result`, text, 600);
      trace.emit("tool_result", {
        id: event?.toolCallId,
        name: event?.toolName,
        isError: !!event?.isError,
        ms: event?.durationMs,
        outChars: text.length,
        preview: s.preview,
        artifact: s.artifact,
        parent: event?.parentToolCallId,
      });
    }),

    compact: safe((event: Any) => {
      const c: Any = event?.compactionEntry ?? {};
      counts.compactions++;
      const summary = typeof c.summary === "string" ? trace.artifact("compaction-summary", c.summary) : undefined;
      trace.emit("compaction", {
        reason: event?.reason,
        fromExtension: event?.fromExtension,
        tokensBefore: c.tokensBefore,
        summaryChars: typeof c.summary === "string" ? c.summary.length : undefined,
        summary,
      });
    }),

    model: safe((event: Any) => {
      trace.emit("model_change", { model: event?.model ? `${event.model.provider ?? ""}/${event.model.id ?? ""}` : undefined, thinking: event?.level });
    }),

    shutdown: safe(() => {
      trace.emit("session_end", { ...counts });
    }),
  };
}
