/**
 * Static `command.concurrent` hazard & structural lint (Prevention Part 1 / PROPOSAL.md K0;
 * generalized from `inkling2-qualityT21/prof/claude_qualityT21/conc_hazards.py`).
 *
 * Pure TypeScript, zero external dependencies, runs in milliseconds over `program/*.loom`:
 *  1. RAW/WAR (and WAW) scan across every pair of launches inside a `command.concurrent` block
 *     with `scf.if` flattened into siblings (respecting mutually exclusive if/else arms and `command.serial`).
 *  2. Structural rule: each direct child of `command.concurrent` (not wrapped in `command.serial`) may hold
 *     at most ONE launch unless its launches are mutually exclusive `scf.if` alternatives.
 *  3. Absolute check (not champion-relative): any RAW/WAR or multi-launch child finding fails precheck.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type ConcHazardKind = "RAW/WAR" | "WAW" | "MULTI_LAUNCH_CHILD";

export interface ConcHazard {
  file: string;
  block: number;
  line: number;
  kind: ConcHazardKind;
  launchA: string;
  launchB: string;
  access?: string;
  buffer?: string;
  detail: string;
}

export interface ConcLintResult {
  ok: boolean;
  blocks: number;
  hazards: ConcHazard[];
  /** Non-fatal warnings (e.g. WAW that may be disjoint-range). */
  warnings: ConcHazard[];
}

interface KernelInfo {
  pnames: string[];
  ptypes: string[];
  writes: Set<string>;
}

interface TemplateInfo {
  params: string[];
  kernel: string;
  kargs: string[];
}

type BranchPath = Array<[number, number]>;

interface FlatLaunch {
  name: string;
  access: Record<string, Set<"R" | "W">>;
  path: BranchPath;
  serial: number[];
  lineOffset: number;
}

const LAUNCH_RE = /kernel\.launch\s+@(\w+)\[[^\]]*\]\(([^)]*)\)/g;
const TMPL_RE = /template\.apply<@(\w+)>\(([^)]*)\)/g;
const VIEW_RE = /(%[\w.]+)\s*=\s*buffer\.(?:view|subspan)\s+(%[\w.]+)\[/g;
const STORE_RE = /(?:view\.store|vector\.store|vector\.fragment\.store|view\.atomic\w*|atomic\.\w+|vector\.scatter|buffer\.store|view\.fill)[^\n]*?,\s*(%[\w.]+)\[/g;
const ATOMIC_RE = /(?:atomic\.rmw|view\.atomic_rmw|atomic\.add|atomic\.cmpxchg)\w*[^\n]*?(%[\w.]+)\[/g;

function parseKernels(text: string): Map<string, KernelInfo> {
  const kern = new Map<string, KernelInfo>();
  const re = /kernel\.def\s+[^\n]*export\("(\w+)"\)\s+@\w+\([^)]*\)\s*\{[\s\S]*?\n\}\s*launch\(([^)]*)\)\s*\{/g;
  for (const m of text.matchAll(re)) {
    const name = m[1];
    const params = m[2];
    const parts = params.split(",").map((p) => p.trim()).filter(Boolean);
    const pnames = parts.map((p) => p.split(":")[0].trim());
    const ptypes = parts.map((p) => (p.includes(":") ? p.split(":")[1].trim() : ""));
    const start = (m.index ?? 0) + m[0].length;
    const rest = text.slice(start);
    const nxt = /\n(?:kernel\.def|command\.def|func\.def|template\.def|global\.)/.exec(rest);
    const body = nxt ? rest.slice(0, nxt.index) : rest;

    const root = new Map<string, string>();
    for (const p of pnames) root.set(p, p);
    for (const vm of body.matchAll(VIEW_RE)) {
      const v = vm[1];
      const src = vm[2];
      if (root.has(src)) root.set(v, root.get(src)!);
    }
    const writes = new Set<string>();
    for (const sm of body.matchAll(STORE_RE)) {
      const r = root.get(sm[1]);
      if (r) writes.add(r);
    }
    for (const am of body.matchAll(ATOMIC_RE)) {
      const r = root.get(am[1]);
      if (r) writes.add(r);
    }
    kern.set(name, { pnames, ptypes, writes });
  }
  return kern;
}

function parseTemplates(text: string): Map<string, TemplateInfo> {
  const tmpl = new Map<string, TemplateInfo>();
  const re = /template\.def<@(\w+)>\s+target\(@\w+\)\s+@\w+\(([^)]*)\)\s*\{\s*\n\s*kernel\.launch\s+@(\w+)\[[^\]]*\]\(([^)]*)\)/g;
  for (const m of text.matchAll(re)) {
    if (tmpl.has(m[1])) continue;
    tmpl.set(m[1], {
      params: m[2].split(",").map((x) => x.split(":")[0].trim()).filter(Boolean),
      kernel: m[3],
      kargs: m[4].split(",").map((x) => x.trim()).filter(Boolean),
    });
  }
  return tmpl;
}

function kernelAccess(kern: Map<string, KernelInfo>, kname: string, args: string[]): Record<string, Set<"R" | "W">> | undefined {
  const info = kern.get(kname);
  if (!info) return undefined;
  const out: Record<string, Set<"R" | "W">> = {};
  const n = Math.min(args.length, info.pnames.length);
  for (let i = 0; i < n; i++) {
    const ty = info.ptypes[i];
    if (ty.startsWith("buffer") || ty.startsWith("view")) {
      const a = args[i];
      (out[a] ??= new Set()).add(info.writes.has(info.pnames[i]) ? "W" : "R");
    }
  }
  return out;
}

function lineAccess(line: string, kern: Map<string, KernelInfo>, tmpl: Map<string, TemplateInfo>): { name: string; access: Record<string, Set<"R" | "W">> } | undefined {
  const acc: Record<string, Set<"R" | "W">> = {};
  let name: string | undefined;
  for (const lm of line.matchAll(LAUNCH_RE)) {
    name ??= lm[1];
    const args = lm[2].split(",").map((a) => a.trim()).filter(Boolean);
    const a = kernelAccess(kern, lm[1], args);
    if (a) for (const [b, s] of Object.entries(a)) for (const rw of s) (acc[b] ??= new Set()).add(rw);
  }
  for (const tm of line.matchAll(TMPL_RE)) {
    const info = tmpl.get(tm[1]);
    name ??= info?.kernel ?? tm[1];
    if (!info) continue;
    const targs = tm[2].split(",").map((a) => a.trim()).filter(Boolean);
    const env = new Map<string, string>();
    for (let i = 0; i < Math.min(info.params.length, targs.length); i++) env.set(info.params[i], targs[i]);
    const a = kernelAccess(kern, info.kernel, info.kargs.map((x) => env.get(x) ?? x));
    if (a) for (const [b, s] of Object.entries(a)) for (const rw of s) (acc[b] ??= new Set()).add(rw);
  }
  return name ? { name, access: acc } : undefined;
}

function exclusiveBranches(p1: BranchPath, p2: BranchPath): boolean {
  const m1 = new Map(p1);
  return p2.some(([id, br]) => m1.has(id) && m1.get(id) !== br);
}

function sameSerial(s1: number[], s2: number[]): boolean {
  if (!s1.length || !s2.length) return false;
  const set1 = new Set(s1);
  return s2.some((x) => set1.has(x));
}

function flatLaunches(blk: string, kern: Map<string, KernelInfo>, tmpl: Map<string, TemplateInfo>): FlatLaunch[] {
  const items: FlatLaunch[] = [];
  const stack: Array<{ kind: "if" | "serial" | "other"; id: number; branch: number }> = [];
  let nextId = 0;
  const lines = blk.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const st = line.trim();
    if (/^scf\.if\b/.test(st) && st.endsWith("{")) {
      stack.push({ kind: "if", id: ++nextId, branch: 0 });
    } else if (st === "} else {" || /^\}\s*else\s+if\b/.test(st)) {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].kind === "if") {
          stack[i].branch += 1;
          break;
        }
      }
    } else if (/^command\.serial\b/.test(st) && st.endsWith("{")) {
      stack.push({ kind: "serial", id: ++nextId, branch: 0 });
    } else if (st.endsWith("{")) {
      stack.push({ kind: "other", id: 0, branch: 0 });
    } else if (st === "}") {
      stack.pop();
    }
    const found = lineAccess(line, kern, tmpl);
    if (found) {
      items.push({
        name: found.name,
        access: found.access,
        path: stack.filter((fr) => fr.kind === "if").map((fr) => [fr.id, fr.branch]),
        serial: stack.filter((fr) => fr.kind === "serial").map((fr) => fr.id),
        lineOffset: idx,
      });
    }
  }
  return items;
}

/** Split direct top-level children of a `command.concurrent { ... }` body. */
function topStatements(blk: string): Array<{ text: string; startLineOffset: number }> {
  const out: Array<{ text: string; startLineOffset: number }> = [];
  let cur: string[] = [];
  let start = 0;
  let depth = 0;
  const lines = blk.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() && depth === 0) continue;
    if (!cur.length) start = i;
    cur.push(line);
    for (const ch of line) {
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
    }
    if (depth <= 0) {
      out.push({ text: cur.join("\n"), startLineOffset: start });
      cur = [];
      depth = 0;
    }
  }
  if (cur.length) out.push({ text: cur.join("\n"), startLineOffset: start });
  return out;
}

/** Lint a single Loom IR source text for `command.concurrent` RAW/WAR/WAW hazards and multi-launch child violations. */
export function lintConcurrentIr(
  text: string,
  file = "llm.loom",
  opts: { sharedKernels?: Map<string, KernelInfo>; sharedTemplates?: Map<string, TemplateInfo>; failOnWaw?: boolean; strictSingleLaunchChild?: boolean } = {},
): ConcLintResult {
  const kern = opts.sharedKernels ?? parseKernels(text);
  const tmpl = opts.sharedTemplates ?? parseTemplates(text);
  const hazards: ConcHazard[] = [];
  const warnings: ConcHazard[] = [];
  const seen = new Set<string>();
  let pos = 0;
  let blocks = 0;

  while (true) {
    const i = text.indexOf("command.concurrent {", pos);
    if (i < 0) break;
    const j = i + "command.concurrent {".length;
    let depth = 1;
    let k = j;
    while (depth > 0 && k < text.length) {
      const c = text[k];
      if (c === "{") depth++;
      else if (c === "}") depth--;
      k++;
    }
    const blk = text.slice(j, k - 1);
    const blockLine = text.slice(0, i).split("\n").length;
    pos = k;
    blocks++;

    // 1. Structural rule: each direct concurrent child (not `command.serial`) may hold at most ONE non-alternative launch.
    // Fatal if the launches share a written buffer (or when strictSingleLaunchChild is set); warning for disjoint buffers.
    for (const child of topStatements(blk)) {
      const head = child.text.trim();
      if (/^command\.serial\b/.test(head)) continue;
      const cl = flatLaunches(child.text, kern, tmpl);
      if (cl.length <= 1) continue;
      for (let x = 0; x < cl.length; x++) {
        for (let y = x + 1; y < cl.length; y++) {
          if (exclusiveBranches(cl[x].path, cl[y].path) || sameSerial(cl[x].serial, cl[y].serial)) continue;
          const sharesWritten = Object.keys(cl[x].access).some(
            (b) => cl[y].access[b] && (cl[x].access[b].has("W") || cl[y].access[b].has("W")),
          );
          const key = `MULTI|${blockLine}|${cl[x].name}|${cl[y].name}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const item: ConcHazard = {
            file,
            block: blocks,
            line: blockLine + child.startLineOffset,
            kind: "MULTI_LAUNCH_CHILD",
            launchA: cl[x].name,
            launchB: cl[y].name,
            detail: `${file}:${blockLine + child.startLineOffset} block ${blocks}: concurrent child has >1 non-alternative launch (${cl[x].name}, ${cl[y].name}) without command.serial`,
          };
          if (sharesWritten || opts.strictSingleLaunchChild) hazards.push(item);
          else warnings.push(item);
          break;
        }
      }
    }

    // 2. RAW/WAR/WAW hazard scan across all launches in the concurrent block with scf.if flattened.
    const its = flatLaunches(blk, kern, tmpl);
    for (let x = 0; x < its.length; x++) {
      for (let y = x + 1; y < its.length; y++) {
        const a = its[x];
        const b = its[y];
        if (exclusiveBranches(a.path, b.path) || sameSerial(a.serial, b.serial)) continue;
        for (const buf of Object.keys(a.access)) {
          if (!b.access[buf]) continue;
          const ax = a.access[buf];
          const ay = b.access[buf];
          if (!ax.has("W") && !ay.has("W")) continue;
          const accStr = `${[...ax].sort().join("")}|${[...ay].sort().join("")}`;
          const kind: ConcHazardKind = accStr === "W|W" ? "WAW" : "RAW/WAR";
          const key = `${kind}|${a.name}|${b.name}|${accStr}|${buf}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const item: ConcHazard = {
            file,
            block: blocks,
            line: blockLine,
            kind,
            launchA: a.name,
            launchB: b.name,
            access: accStr,
            buffer: buf,
            detail: `${file}:${blockLine} block ${blocks}: ${kind} ${a.name} <-> ${b.name} (${accStr}) on ${buf}`,
          };
          if (kind === "RAW/WAR" || opts.failOnWaw) hazards.push(item);
          else warnings.push(item);
        }
      }
    }
  }

  return { ok: hazards.length === 0, blocks, hazards, warnings };
}

/** Lint all `program/*.loom` (recursively) in a built Loom package directory. */
export function lintConcurrentPackage(pkgDir: string, opts: { failOnWaw?: boolean } = {}): ConcLintResult {
  const progDir = path.join(pkgDir, "program");
  if (!fs.existsSync(progDir)) return { ok: true, blocks: 0, hazards: [], warnings: [] };
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".loom")) files.push(p);
    }
  };
  walk(progDir);
  if (!files.length) return { ok: true, blocks: 0, hazards: [], warnings: [] };

  // Parse all kernel/template definitions across the whole program directory (control.loom calls kernels in llm.loom!).
  const allKernels = new Map<string, KernelInfo>();
  const allTemplates = new Map<string, TemplateInfo>();
  const texts = new Map<string, string>();
  for (const f of files) {
    const t = fs.readFileSync(f, "utf-8");
    texts.set(f, t);
    for (const [k, v] of parseKernels(t)) allKernels.set(k, v);
    for (const [k, v] of parseTemplates(t)) allTemplates.set(k, v);
  }

  let totalBlocks = 0;
  const hazards: ConcHazard[] = [];
  const warnings: ConcHazard[] = [];
  for (const f of files) {
    const rel = path.relative(pkgDir, f);
    const r = lintConcurrentIr(texts.get(f)!, rel, { sharedKernels: allKernels, sharedTemplates: allTemplates, failOnWaw: opts.failOnWaw });
    totalBlocks += r.blocks;
    hazards.push(...r.hazards);
    warnings.push(...r.warnings);
  }
  return { ok: hazards.length === 0, blocks: totalBlocks, hazards, warnings };
}
