/**
 * Edits whose cost does not grow with the size of the code they touch.
 *
 * The Inkling-2 session spent 46% of its output on turns over 8k tokens, mostly
 * 30-58 KB `edit` calls that retyped an existing function with small changes
 * (88% of the lines in big replacements already existed in an earlier snapshot).
 * These operations take coordinates and small substitutions instead.
 *
 * All functions are pure over strings; the extension does the file I/O, the
 * syntax check and the atomic write.
 */

export interface Substitution {
  from: string;
  to: string;
  /** Expected number of occurrences in the cloned block; omitted means one or more. */
  count?: number;
}

export interface CloneResult {
  text: string;
  /** 1-based line where the clone starts in the result. */
  insertedAt: number;
  insertedLines: number;
  substitutions: Array<{ from: string; count: number }>;
}

const split = (t: string) => t.split("\n");

/**
 * Copy lines `start..end` (1-based, inclusive) of `src` into `dst` after line
 * `afterLine` (0 = top, or the line count to append), applying literal
 * substitutions. A substitution that matches nothing is an error, so a typo
 * cannot silently produce an unchanged clone.
 */
export function cloneBlock(src: string, start: number, end: number, dst: string, afterLine: number, subs: Substitution[] = []): CloneResult {
  const srcLines = split(src);
  if (start < 1 || end < start || end > srcLines.length) throw new Error(`source range ${start}-${end} is outside the file (${srcLines.length} lines)`);
  let block = srcLines.slice(start - 1, end).join("\n");
  const done: CloneResult["substitutions"] = [];
  for (const s of subs) {
    if (!s.from) throw new Error("a substitution needs a non-empty `from`");
    const count = block.split(s.from).length - 1;
    if (count === 0) throw new Error(`substitution ${JSON.stringify(s.from.slice(0, 60))} does not occur in lines ${start}-${end}`);
    if (s.count !== undefined && s.count !== count) throw new Error(`substitution ${JSON.stringify(s.from.slice(0, 60))} occurs ${count} times, expected ${s.count}`);
    block = block.split(s.from).join(s.to);
    done.push({ from: s.from.slice(0, 40), count });
  }
  const dstLines = split(dst);
  const trailing = dstLines.at(-1) === "" ? dstLines.pop()! : undefined;
  if (afterLine < 0 || afterLine > dstLines.length) throw new Error(`afterLine ${afterLine} is outside the destination (${dstLines.length} lines)`);
  const inserted = split(block);
  const out = [...dstLines.slice(0, afterLine), ...inserted, ...dstLines.slice(afterLine)];
  if (trailing !== undefined) out.push(trailing);
  return { text: out.join("\n"), insertedAt: afterLine + 1, insertedLines: inserted.length, substitutions: done };
}

/**
 * Replace lines `start..end` with `newText`. `expectFirstLine` must match the
 * current first line (trimmed), so an edit made against stale line numbers fails
 * instead of corrupting the file.
 */
export function replaceRange(text: string, start: number, end: number, expectFirstLine: string, newText: string): string {
  const lines = split(text);
  if (start < 1 || end < start || end > lines.length) throw new Error(`range ${start}-${end} is outside the file (${lines.length} lines)`);
  const actual = lines[start - 1].trim();
  if (actual !== expectFirstLine.trim()) throw new Error(`line ${start} is ${JSON.stringify(actual.slice(0, 80))}, not ${JSON.stringify(expectFirstLine.trim().slice(0, 80))}; the file changed or the line number is stale`);
  const repl = newText.endsWith("\n") ? newText.slice(0, -1) : newText;
  return [...lines.slice(0, start - 1), ...split(repl), ...lines.slice(end)].join("\n");
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * Why did `oldText` not match? Slide a window of its length over the file and
 * report the closest one and the first line that differs, so the retry is one
 * small, correct edit rather than another full regeneration.
 */
export function nearestMatch(file: string, oldText: string): string | undefined {
  const want = split(oldText);
  const have = split(file);
  if (want.length === 0 || want.length > have.length) return undefined;
  let best = { at: -1, equal: -1 };
  const wantN = want.map(norm);
  const haveN = have.map(norm);
  for (let i = 0; i + want.length <= have.length; i++) {
    let equal = 0;
    for (let j = 0; j < want.length; j++) if (haveN[i + j] === wantN[j]) equal++;
    if (equal > best.equal) best = { at: i, equal };
    if (equal === want.length) break;
  }
  if (best.at < 0 || best.equal === 0) return undefined;
  if (best.equal === want.length) {
    return `the text matches at lines ${best.at + 1}-${best.at + want.length} except for whitespace: copy the lines exactly (tabs vs spaces, trailing spaces).`;
  }
  let j = 0;
  while (j < want.length && haveN[best.at + j] === wantN[j]) j++;
  return `closest match is lines ${best.at + 1}-${best.at + want.length} (${best.equal}/${want.length} lines equal). First difference at line ${best.at + j + 1}:\n  you wrote: ${want[j].slice(0, 160)}\n  file has:  ${have[best.at + j].slice(0, 160)}`;
}

/**
 * At most MAX_EDITS replacements per edit call. In the Inkling run 6 of 26 edit calls with several replacements failed
 * (one bad oldText fails the whole call) against 2 of 19 single ones, so calls were held to one replacement; but in the
 * qwen38dual lanes that refusal fired 265 times, each a whole extra turn, while a combined call fails about a quarter
 * of the time (/tmp/costan/perf-review.md item 8). A few replacements per call cost less; a long batch still fails too
 * often to retry. Returns why an edit call is refused, or undefined.
 */
export const MAX_EDITS = 4;

export function multiEditDenial(input: any): string | undefined {
  const n = Array.isArray(input?.edits) ? input.edits.length : 0;
  if (n <= MAX_EDITS) return undefined;
  return `At most ${MAX_EDITS} replacements per edit call: this one has ${n}, and one mismatch fails them all. Split them into calls of ${MAX_EDITS} or fewer (each oldText unique), use replace_range for a line range, or write the whole file for a large rewrite. Nothing was changed.`;
}

/** The nudge appended to a tool result when its arguments were large. Undefined when within budget. */
export function sizeNudge(toolName: string, argChars: number, budget: number): string | undefined {
  if (argChars <= budget) return undefined;
  const kb = (argChars / 1024).toFixed(0);
  const how =
    toolName === "write"
      ? "put the new code in smaller files"
      : "to base a new variant on existing code use clone_block (copy a function with substitutions), and use replace_range instead of retyping the old text";
  return `Note: that call was ${kb} KB. Long calls are slow and fail more often; ${how}.`;
}
