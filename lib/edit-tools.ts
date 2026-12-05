/**
 * File-level operations behind clone_block, replace_range, loom_symbol and
 * loom_map: path safety, symbol resolution, atomic writes, and a syntax check
 * that rolls a bad edit back instead of leaving a broken generator behind.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { type Substitution, cloneBlock, nearestMatch, replaceRange } from "./edits.ts";
import type { Runner } from "./exec.ts";
import { findSymbol, formatMap, indexPython, sliceWithNumbers } from "./symbols.ts";

/** Resolve `p` against `cwd` and refuse anything that lands outside it. */
export function resolveInside(cwd: string, p: string): string {
  const abs = path.resolve(cwd, p);
  const rel = path.relative(cwd, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`${p} is outside the workspace (${cwd})`);
  return abs;
}

function atomicWrite(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

const isPy = (f: string) => f.endsWith(".py");

/** Write `text`; for Python, verify it parses and restore `previous` if it does not. */
async function writeChecked(run: Runner, file: string, text: string, previous: string | undefined): Promise<string> {
  atomicWrite(file, text);
  if (!isPy(file)) return "";
  const r = await indexPython(run, text);
  if (r.error) {
    if (previous === undefined) fs.rmSync(file, { force: true });
    else atomicWrite(file, previous);
    throw new Error(`the result is not valid Python: ${r.error}. Nothing was changed.`);
  }
  return " Syntax OK.";
}

export interface CloneArgs {
  from: { path: string; symbol?: string; start?: number; end?: number };
  to: { path: string; afterSymbol?: string; afterLine?: number; append?: boolean };
  replace?: Substitution[];
}

export async function applyClone(run: Runner, cwd: string, a: CloneArgs): Promise<string> {
  const srcFile = resolveInside(cwd, a.from.path);
  const dstFile = resolveInside(cwd, a.to.path);
  const src = fs.readFileSync(srcFile, "utf-8");
  let start = a.from.start;
  let end = a.from.end;
  if (a.from.symbol) {
    const found = findSymbol((await indexPython(run, src)).symbols, a.from.symbol);
    if (found.length === 0) throw new Error(`no symbol ${a.from.symbol} in ${a.from.path}`);
    if (found.length > 1) throw new Error(`${a.from.symbol} is ambiguous in ${a.from.path}: ${found.map((s) => s.qualified + " L" + s.start).join(", ")}; use its dotted name`);
    start = found[0].start;
    end = found[0].end;
  }
  if (start === undefined || end === undefined) throw new Error("`from` needs a symbol, or start and end lines");
  const exists = fs.existsSync(dstFile);
  const dst = exists ? fs.readFileSync(dstFile, "utf-8") : "";
  let after: number;
  if (a.to.afterSymbol) {
    const found = findSymbol((await indexPython(run, dst)).symbols, a.to.afterSymbol);
    if (found.length !== 1) throw new Error(`${found.length ? "ambiguous" : "no"} symbol ${a.to.afterSymbol} in ${a.to.path}`);
    after = found[0].end;
  } else if (a.to.afterLine !== undefined) after = a.to.afterLine;
  else if (a.to.append || !exists) after = dst === "" ? 0 : dst.split("\n").length - (dst.endsWith("\n") ? 1 : 0);
  else throw new Error("`to` needs afterSymbol, afterLine, or append: true");
  // Separate a cloned def from its neighbours with a blank line when appending after code.
  const r = cloneBlock(src, start, end, dst === "" ? "" : dst, after, a.replace ?? []);
  const text = dst === "" && !r.text.endsWith("\n") ? `${r.text}\n` : r.text;
  const ok = await writeChecked(run, dstFile, text, exists ? dst : undefined);
  const subs = r.substitutions.map((s) => `${s.from}x${s.count}`).join(", ");
  return `Cloned ${a.from.path} L${start}-${end} into ${a.to.path} at L${r.insertedAt}-${r.insertedAt + r.insertedLines - 1} (${r.insertedLines} lines${subs ? `; substituted ${subs}` : ""}).${ok}`;
}

export interface ReplaceArgs {
  path: string;
  start: number;
  end: number;
  expectFirstLine: string;
  newText: string;
}

export async function applyReplace(run: Runner, cwd: string, a: ReplaceArgs): Promise<string> {
  const file = resolveInside(cwd, a.path);
  const cur = fs.readFileSync(file, "utf-8");
  const text = replaceRange(cur, a.start, a.end, a.expectFirstLine, a.newText);
  const ok = await writeChecked(run, file, text, cur);
  const added = a.newText.replace(/\n$/, "").split("\n").length;
  return `Replaced ${a.path} L${a.start}-${a.end} (${a.end - a.start + 1} lines) with ${added} lines.${ok}`;
}

export async function mapFile(run: Runner, cwd: string, p: string): Promise<string> {
  const file = resolveInside(cwd, p);
  const text = fs.readFileSync(file, "utf-8");
  if (!isPy(file)) return `${p}: ${text.split("\n").length} lines (the symbol index covers Python files)`;
  const r = await indexPython(run, text);
  if (r.error) return `${p}: ${r.error}`;
  return `${p} (${text.split("\n").length} lines, ${r.symbols.length} symbols)\n${formatMap(r.symbols)}`;
}

export async function symbolBody(run: Runner, cwd: string, p: string, name: string): Promise<string> {
  const file = resolveInside(cwd, p);
  const text = fs.readFileSync(file, "utf-8");
  const r = await indexPython(run, text);
  if (r.error) throw new Error(`${p}: ${r.error}`);
  const found = findSymbol(r.symbols, name);
  if (found.length === 0) throw new Error(`no symbol ${name} in ${p}; loom_map lists them`);
  const s = found[0];
  const note = found.length > 1 ? `\n[${found.length - 1} other match(es): ${found.slice(1).map((x) => x.qualified + " L" + x.start).join(", ")}]` : "";
  return `${p} ${s.qualified} L${s.start}-${s.end}\n${sliceWithNumbers(text, s.start, s.end)}${note}`;
}

/** A hint for a failed `edit` call, from the file as it is now. Undefined when there is nothing useful to add. */
export function editFailureHint(cwd: string, input: any, message: string): string | undefined {
  const m = /edits\[(\d+)\]/.exec(message);
  const idx = m ? Number(m[1]) : 0;
  const edit = Array.isArray(input?.edits) ? input.edits[idx] : undefined;
  if (!edit?.oldText || typeof input?.path !== "string") return undefined;
  if (/Found \d+ occurrences|must be unique/.test(message)) {
    return "Make oldText unique by including a distinctive neighbouring line (a def or a unique constant), or use replace_range with line numbers from loom_symbol.";
  }
  if (!/Could not find/.test(message)) return undefined;
  try {
    return nearestMatch(fs.readFileSync(resolveInside(cwd, input.path), "utf-8"), edit.oldText);
  } catch {
    return undefined;
  }
}
