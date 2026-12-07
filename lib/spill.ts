/**
 * Spill large tool results to disk (docs/cost-analysis-2026-12.md, item E). A result stays in the context, and is
 * re-sent with every later request until the next compaction: at Neon's 600k compaction a result is re-read about 70
 * times. Over `maxChars` the agent gets the head, the error lines from the middle and the tail; the full text is saved
 * under the state directory and named in the result, one read away. Last week results over 16k characters were 3% of
 * results and cost $244 in re-sends; capping lower (8k) would start hiding output the agent uses.
 *
 * Reads, edits and writes are never spilled: the agent chose the range it reads, and edits are small.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface SpillCfg {
  enabled: boolean;
  /** Results longer than this many characters are spilled. */
  maxChars: number;
  headChars: number;
  tailChars: number;
  /** At most this many error lines from the omitted middle. */
  errorLines: number;
}

export const NEVER_SPILLED = new Set(["read", "edit", "write", "replace_range", "clone_block"]);

const ERROR_LINE = /\b(?:error|errors|failed|failure|fail|fatal|exception|traceback|assert(?:ion)?|abort(?:ed)?|segfault|killed|mismatch|nan|panic|oom)\b/i;

/** The kept text for a spilled result: head, error lines from the omitted middle, tail, and where the rest is. */
export function spillText(text: string, file: string, c: Pick<SpillCfg, "headChars" | "tailChars" | "errorLines">): string {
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
  const note = `[... ${middle.length} characters omitted${errors.length ? `; ${errors.length} error line${errors.length === 1 ? "" : "s"} from them follow` : ""}. Full output: ${file} (read it with offset/limit or grep it)]`;
  return [head, note, ...errors, ...(errors.length ? ["[... end of error lines]"] : []), tail].join("\n");
}

/**
 * The content to return for a tool result, or undefined to leave it as is. Only all-text results are spilled; the
 * full text goes to `dir`/<time>-<tool>-<call id>.txt.
 */
export function spillResult(e: { toolName: string; toolCallId: string; content?: Array<{ type: string; text?: string }> }, dir: string, c: SpillCfg, now = new Date()): Array<{ type: "text"; text: string }> | undefined {
  if (!c.enabled || NEVER_SPILLED.has(e.toolName) || !e.content?.length) return undefined;
  if (!e.content.every((p) => p.type === "text")) return undefined;
  const text = e.content.map((p) => p.text ?? "").join("\n");
  if (text.length <= c.maxChars) return undefined;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${now.toISOString().replace(/[-:]/g, "").slice(0, 15)}-${e.toolName.replace(/[^\w.-]/g, "_")}-${e.toolCallId.replace(/[^\w-]/g, "").slice(0, 24)}.txt`);
  fs.writeFileSync(file, text);
  return [{ type: "text", text: spillText(text, file, c) }];
}
