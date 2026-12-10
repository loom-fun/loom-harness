/**
 * Spill large tool results to disk (docs/cost-analysis-2026-12.md, item E). A result stays in the context, and is
 * re-sent with every later request until the next compaction: at Neon's 600k compaction a result is re-read about 70
 * times. Over `maxChars` the agent gets the head, the error lines from the middle and the tail; the full text is saved
 * under the state directory and named in the result, one read away. Last week results over 16k characters were 3% of
 * results and cost $244 in re-sends; capping lower (8k) would start hiding output the agent uses.
 *
 * Edits and writes are never spilled, nor a read with an offset or limit: the agent chose that range. A read of a whole
 * file over readMaxChars (over maxChars for logs and data) keeps its head and tail and names the file: 3,076 whole-file
 * reads over 16k characters (89M characters, mostly implementers re-reading generated sources) in 2026-12-06..10.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface SpillCfg {
  enabled: boolean;
  /** Results longer than this many characters are spilled. */
  maxChars: number;
  /** A whole-file read (no offset or limit) of source longer than this is cut to head and tail. */
  readMaxChars: number;
  headChars: number;
  tailChars: number;
  /** At most this many error lines from the omitted middle. */
  errorLines: number;
}

export const NEVER_SPILLED = new Set(["edit", "write", "replace_range", "clone_block"]);

const DATA_FILE = /\.(?:log|txt|json|jsonl|csv|tsv|out|md)$/i;

const ERROR_LINE = /\b(?:error|errors|failed|failure|fail|fatal|exception|traceback|assert(?:ion)?|abort(?:ed)?|segfault|killed|mismatch|nan|panic|oom)\b/i;

/** The kept text for a spilled result: head, error lines from the omitted middle, tail, and where the rest is. */
export function spillText(text: string, file: string, c: Pick<SpillCfg, "headChars" | "tailChars" | "errorLines">, how = "Full output"): string {
  // Cut at line ends so no line is split.
  const headEnd = Math.max(text.lastIndexOf("\n", c.headChars), Math.min(c.headChars, text.length));
  const tailStart = Math.min(text.indexOf("\n", text.length - c.tailChars) + 1 || text.length - c.tailChars, text.length);
  const head = text.slice(0, headEnd);
  const tail = text.slice(Math.max(tailStart, headEnd));
  const middle = text.slice(headEnd, Math.max(tailStart, headEnd));
  const errors = middle
    .split("\n")
    .filter((l) => ERROR_LINE.test(l))
    .slice(0, c.errorLines)
    .map((l) => (l.length > 300 ? `${l.slice(0, 300)}…` : l));
  const note = `[... ${middle.length} characters omitted${errors.length ? `; ${errors.length} error line${errors.length === 1 ? "" : "s"} from them follow` : ""}. ${how}: ${file} (read it with offset/limit or grep it)]`;
  return [head, note, ...errors, ...(errors.length ? ["[... end of error lines]"] : []), tail].join("\n");
}

/**
 * The content to return for a tool result, or undefined to leave it as is. Only all-text results are spilled; the
 * full text goes to `dir`/<time>-<tool>-<call id>.txt.
 */
export function spillResult(e: { toolName: string; toolCallId: string; input?: Record<string, unknown>; content?: Array<{ type: string; text?: string }> }, dir: string, c: SpillCfg, now = new Date()): Array<{ type: "text"; text: string }> | undefined {
  if (!c.enabled || NEVER_SPILLED.has(e.toolName) || !e.content?.length) return undefined;
  if (!e.content.every((p) => p.type === "text")) return undefined;
  const text = e.content.map((p) => p.text ?? "").join("\n");
  if (e.toolName === "read") {
    const file = String(e.input?.path ?? e.input?.file_path ?? "");
    if (!file || e.input?.offset !== undefined || e.input?.limit !== undefined) return undefined;
    if (text.length <= (DATA_FILE.test(file) ? c.maxChars : (c.readMaxChars ?? 32_000))) return undefined;
    // The file is on disk already: name it, with loom_map / loom_symbol for source.
    return [{ type: "text", text: spillText(text, file, c, `${text.length} characters in all; for a function use loom_symbol, for an outline loom_map. The file`) }];
  }
  if (text.length <= c.maxChars) return undefined;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${now.toISOString().replace(/[-:]/g, "").slice(0, 15)}-${e.toolName.replace(/[^\w.-]/g, "_")}-${e.toolCallId.replace(/[^\w-]/g, "").slice(0, 24)}.txt`);
  fs.writeFileSync(file, text);
  return [{ type: "text", text: spillText(text, file, c) }];
}
