/**
 * A symbol index of Python sources, so reading one function costs the function,
 * not a grep plus two reads of a 450 KB generator.
 *
 * Indentation is not enough: the generators embed IR text in triple-quoted
 * strings whose lines sit at column 0. So the index comes from Python's own
 * `ast` (run as a subprocess; it never touches the GPU), which gives exact
 * start and end lines including decorators.
 */

import type { Runner } from "./exec.ts";
import { systemPython } from "./platform.ts";

export interface Symbol {
  name: string;
  /** Dotted path for nested definitions, e.g. `_emit_flash2.inner`. */
  qualified: string;
  kind: "def" | "class";
  start: number;
  end: number;
  signature: string;
}

const SCRIPT = `
import ast, json, sys
src = sys.stdin.read()
try:
    tree = ast.parse(src)
except SyntaxError as e:
    print(json.dumps({"error": "%s (line %s)" % (e.msg, e.lineno)})); sys.exit(0)
lines = src.split("\\n")
out = []
def visit(node, prefix):
    for ch in ast.iter_child_nodes(node):
        if isinstance(ch, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            start = min([ch.lineno] + [d.lineno for d in ch.decorator_list])
            q = prefix + ch.name
            sig = lines[ch.lineno - 1].strip()
            out.append({"name": ch.name, "qualified": q, "kind": "class" if isinstance(ch, ast.ClassDef) else "def",
                        "start": start, "end": ch.end_lineno, "signature": sig[:160]})
            visit(ch, q + ".")
        else:
            visit(ch, prefix)
visit(tree, "")
print(json.dumps({"symbols": out}))
`;

export interface IndexResult {
  symbols: Symbol[];
  error?: string;
}

export async function indexPython(run: Runner, source: string): Promise<IndexResult> {
  const r = await run(systemPython(), ["-I", "-c", SCRIPT], { input: source, timeoutMs: 30_000 });
  if (r.code !== 0) return { symbols: [], error: r.stderr.trim().slice(0, 300) || "python3 failed" };
  const j = JSON.parse(r.stdout);
  return j.error ? { symbols: [], error: j.error } : { symbols: j.symbols };
}

/** One line per symbol: `L120-310 def _emit_flash2(cfg, ...)`, top-level first, capped. */
export function formatMap(symbols: Symbol[], maxLines = 120): string {
  const rows = symbols.map((s) => `L${s.start}-${s.end} ${s.qualified.includes(".") ? "  ".repeat(s.qualified.split(".").length - 1) : ""}${s.signature}`);
  if (rows.length <= maxLines) return rows.join("\n");
  const top = symbols.filter((s) => !s.qualified.includes("."));
  const shown = top.slice(0, maxLines).map((s) => `L${s.start}-${s.end} ${s.signature}`);
  return `${shown.join("\n")}\n[${symbols.length - shown.length} nested or later symbols omitted; pass a name to loom_symbol]`;
}

export function findSymbol(symbols: Symbol[], name: string): Symbol[] {
  const exact = symbols.filter((s) => s.qualified === name);
  if (exact.length) return exact;
  return symbols.filter((s) => s.name === name);
}

/** Numbered lines `start..end`, capped at maxLines with a note. */
export function sliceWithNumbers(text: string, start: number, end: number, maxLines = 400): string {
  const lines = text.split("\n");
  const stop = Math.min(end, start + maxLines - 1, lines.length);
  const out: string[] = [];
  for (let n = start; n <= stop; n++) out.push(`${n}\t${lines[n - 1]}`);
  if (stop < end) out.push(`[... ${end - stop} more lines; read with offset ${stop + 1}]`);
  return out.join("\n");
}
