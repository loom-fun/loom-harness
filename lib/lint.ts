/**
 * Static lints on a built package's Loom IR (docs/redesign-2026-11-25.md F1.2), run before anything is measured.
 * Both target bugs that pass every output test (RCA_quality_bugs_20261125.md, bugs 2 and 3):
 *
 * - concurrent-alias: two launches in different direct children of one `command.concurrent` region, one writing a
 *   binding the other only reads (Inkling t35: g_ink_sconv_* read and g_ink_sconv_commit_* wrote the same %arena in one
 *   concurrent block; the HAL happened to order them). Per Loom's command semantics a concurrent region adds no edge
 *   between its children; the statements inside one child (an scf.if arm, a launch sequence) stay ordered. Writes are
 *   found per kernel, func and template parameter (view.store, vector.store, vector.fragment.store, view.atomic.rmw
 *   through buffer.view, view.* and scf.select aliases, followed through calls). Two launches that both write a
 *   binding are not flagged: in Loom packages that is how partitioned outputs share one buffer, and offsets are not
 *   analysed.
 * - afn-exact / afn-twin: an `<afn>` (approximate) op in a kernel whose name says norm, attention or sampler, or in
 *   one of two declared twin kernels while the other uses the exact op (Inkling: rsqrtf<afn> in the single-token twin).
 *
 * A trial is rejected only for findings its package has more of than the champion's (counted per command, kernels and
 * binding, not line numbers), so a defect the champion already has does not block every later trial.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface Finding {
  rule: "concurrent-alias" | "afn-twin" | "afn-exact";
  /** Identity without line numbers, to compare a candidate with the champion. */
  key: string;
  text: string;
}

export interface LintOptions {
  /** Kernel-name pattern where any approximate op is a finding (norm, attention, sampler paths). */
  exactKernels?: string;
  /** Pairs of kernel names that must use the same math (a multi-row kernel and its single-token twin). */
  twins?: Array<[string, string]>;
}

export const DEFAULT_EXACT_KERNELS = "norm|rms|attn|attention|sampl|gumbel|head_select";

type Bases = Map<string, Set<string>>;

interface Callable {
  key: string;
  file: string;
  /** Parameter names in launch/call order (for a kernel: its launch(...) parameters). */
  params: string[];
  directWrites: Set<string>;
  directUses: Set<string>;
  calls: Array<{ callee: string; args: Array<Set<string>> }>;
  afn: Map<string, number>;
  exact: Set<string>;
}

const NAME = /^%[\w.$-]+$/;

/** Split on commas outside <>, (), []. */
function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if ("<([".includes(ch)) depth++;
    else if (">)]".includes(ch)) depth--;
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out.map((x) => x.trim());
}
const argNames = (s: string) => splitTop(s).map((a) => a.split(/\s|:/)[0]);
const paramNames = (s: string) => splitTop(s).map((p) => p.split(":")[0].trim()).filter((p) => p.startsWith("%"));

/** The text inside the parentheses that start at or after `from` (balanced). */
function parenAt(line: string, from: number): string | undefined {
  const i = line.indexOf("(", from);
  if (i < 0) return undefined;
  let depth = 0;
  for (let j = i; j < line.length; j++) {
    if (line[j] === "(") depth++;
    else if (line[j] === ")" && --depth === 0) return line.slice(i + 1, j);
  }
  return undefined;
}

/** A launch or call on one line: the callee key and its arguments. */
function callOn(line: string): { kind: "launch" | "apply" | "call"; callee: string; args: string[] } | undefined {
  let m = /kernel\.launch @([\w.$-]+)(\[|\()/.exec(line);
  if (m) {
    const from = m[2] === "[" ? line.indexOf("](", m.index) + 1 : m.index + m[0].length - 1;
    const args = from > 0 ? parenAt(line, from) : undefined;
    return args === undefined ? undefined : { kind: "launch", callee: `kernel:${m[1]}`, args: argNames(args) };
  }
  m = /template\.apply<@([\w.$-]+)>/.exec(line);
  if (m) {
    const args = parenAt(line, m.index + m[0].length);
    return args === undefined ? undefined : { kind: "apply", callee: `template:${m[1]}`, args: argNames(args) };
  }
  m = /func\.call @([\w.$-]+)\(/.exec(line);
  if (m) {
    const args = parenAt(line, m.index + m[0].length - 1);
    return args === undefined ? undefined : { kind: "call", callee: `func:${m[1]}`, args: argNames(args) };
  }
  return undefined;
}

/** Track buffer aliases: views of a binding, and scf.select between bindings. */
function aliasStep(line: string, bases: Bases): void {
  const of = (n: string) => bases.get(n) ?? new Set([n]);
  const view = /^(%[\w.$-]+) = (?:buffer\.view|view\.(?!load\b)\w+) (%[\w.$-]+)/.exec(line);
  if (view) bases.set(view[1], new Set(of(view[2])));
  const sel = /^(%[\w.$-]+) = scf\.select %[\w.$-]+, (%[\w.$-]+), (%[\w.$-]+)/.exec(line);
  if (sel) bases.set(sel[1], new Set([...of(sel[2]), ...of(sel[3])]));
}

const clean = (l: string) => l.replace(/\r$/, "").replace(/\s*\/\/.*$/, "");
const STORE = /(?:view\.store|view\.atomic\.rmw<\w+>|vector\.store|vector\.fragment\.store<\w+>) [^,]+, (%[\w.$-]+)\[/;

interface CommandBody {
  file: string;
  name: string;
  start: number;
  lines: string[];
}

/** Top-level definitions of one .loom file. A definition starts at column 0 and ends at a line that is exactly "}". */
function parseFile(file: string, text: string, callables: Map<string, Callable[]>, commands: CommandBody[]): void {
  const lines = text.split("\n").map(clean);
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i];
    const kind = /^(kernel|func|template|command)\.def\b/.exec(head)?.[1];
    if (!kind) continue;
    let end = i + 1;
    while (end < lines.length && lines[end] !== "}") end++;
    const body = lines.slice(i + 1, end);
    // The defined name: the last @name followed by "(" (skips target(@rdna3) and template.def<@decl>).
    const own = [...head.matchAll(/@([\w.$-]+)\(/g)].at(-1);
    if (kind === "command") {
      commands.push({ file, name: own?.[1] ?? `line${i + 1}`, start: i + 2, lines: body });
      i = end;
      continue;
    }
    if (!own) {
      i = end;
      continue;
    }
    const decl = kind === "template" ? /template\.def<@([\w.$-]+)>/.exec(head)?.[1] : undefined;
    const key = `${kind}:${kind === "template" ? (decl ?? own[1]) : own[1]}`;
    let params = paramNames(parenAt(head, own.index + own[0].length - 1) ?? "");
    if (kind === "kernel") {
      const launch = body.find((l) => /^\} launch\(/.test(l));
      params = launch ? paramNames(parenAt(launch, 0) ?? "") : [];
    }
    const c: Callable = { key, file, params, directWrites: new Set(), directUses: new Set(), calls: [], afn: new Map(), exact: new Set() };
    const bases: Bases = new Map();
    const of = (n: string) => bases.get(n) ?? new Set([n]);
    for (let j = 0; j < body.length; j++) {
      const l = body[j].trim();
      if (/^\} launch\(/.test(l)) continue;
      aliasStep(l, bases);
      const store = STORE.exec(l);
      if (store) for (const b of of(store[1])) c.directWrites.add(b);
      const call = callOn(l);
      if (call) c.calls.push({ callee: call.callee, args: call.args.map((a) => (NAME.test(a) ? of(a) : new Set<string>())) });
      else for (const m of l.matchAll(/%[\w.$-]+/g)) for (const b of of(m[0])) c.directUses.add(b);
      for (const m of l.matchAll(/\b((?:scalar|vector)\.\w+)(<[^>]*>)?[ (]/g)) {
        if (m[2]?.includes("afn")) {
          if (!c.afn.has(m[1])) c.afn.set(m[1], i + 2 + j);
        } else c.exact.add(m[1]);
      }
    }
    callables.set(key, [...(callables.get(key) ?? []), c]);
    i = end;
  }
}

/**
 * Per callable key, the parameter indices it writes and the ones it uses at all, following calls until nothing
 * changes. A call to an unknown callee uses its arguments but is not assumed to write them.
 */
function resolve(callables: Map<string, Callable[]>): { writes: Map<string, Set<number>>; uses: Map<string, Set<number>> } {
  const writes = new Map<string, Set<number>>();
  const uses = new Map<string, Set<number>>();
  const all = [...callables.values()].flat();
  for (let changed = true, rounds = 0; changed && rounds < 100; rounds++) {
    changed = false;
    for (const c of all) {
      const w = new Set(c.directWrites);
      const u = new Set(c.directUses);
      for (const call of c.calls) {
        const cw = writes.get(call.callee);
        const cu = callables.has(call.callee) ? uses.get(call.callee) : undefined;
        call.args.forEach((names, i) => {
          if (cw?.has(i)) for (const n of names) w.add(n);
          if (!callables.has(call.callee) || cu?.has(i)) for (const n of names) u.add(n);
        });
      }
      for (const [map, set] of [[writes, w], [uses, u]] as const) {
        const cur = map.get(c.key) ?? new Set<number>();
        const before = cur.size;
        c.params.forEach((p, i) => set.has(p) && cur.add(i));
        map.set(c.key, cur);
        if (cur.size !== before) changed = true;
      }
    }
  }
  return { writes, uses };
}

/** concurrent-alias findings in one command body. */
function concurrentFindings(cmd: CommandBody, callables: Map<string, Callable[]>, writes: Map<string, Set<number>>, uses: Map<string, Set<number>>): Finding[] {
  type Launch = { line: number; callee: string; read: Set<string>; written: Set<string> };
  type Conc = { n: number; cur: number; members: Array<{ launch: Launch; child: number }> };
  type Frame = { conc?: Conc };
  const bases: Bases = new Map();
  const of = (n: string) => bases.get(n) ?? new Set([n]);
  const stack: Frame[] = [];
  const regions: Conc[] = [];
  // A template is named by the kernels it launches: its own name is a generated serial number.
  const display = (callee: string) => {
    if (!callee.startsWith("template:")) return callee.replace(/^\w+:/, "");
    const ks = [...new Set((callables.get(callee) ?? []).flatMap((c) => c.calls.filter((x) => x.callee.startsWith("kernel:")).map((x) => x.callee.slice(7))))];
    return ks.length ? ks.join("+") : callee.slice(9);
  };
  // A direct child of the innermost frame starts here: if that frame is a concurrent region, it is a new child.
  const startChild = () => {
    const top = stack.at(-1)?.conc;
    if (top) top.cur = ++top.n;
  };
  cmd.lines.forEach((raw, j) => {
    const t = raw.trim();
    if (!t) return;
    if (/^\}\s*else\s*\{$/.test(t)) return;
    if (t.startsWith("}")) {
      stack.pop();
      if (!t.endsWith("{")) return;
    }
    aliasStep(t, bases);
    const call = /kernel\.launch|template\.apply/.test(t) ? callOn(t) : undefined;
    if (call) {
      startChild();
      const args = call.args.map((a) => (NAME.test(a) ? [...of(a)] : []));
      const w = writes.get(call.callee) ?? new Set<number>();
      const u = callables.has(call.callee) ? (uses.get(call.callee) ?? new Set<number>()) : undefined;
      const launch: Launch = {
        line: cmd.start + j,
        callee: display(call.callee),
        written: new Set([...w].flatMap((i) => args[i] ?? [])),
        read: new Set(args.flatMap((names, i) => (!u || u.has(i) ? names : []))),
      };
      for (const f of stack) if (f.conc) f.conc.members.push({ launch, child: f.conc.cur });
    }
    if (t.endsWith("{")) {
      startChild();
      const conc = /\bcommand\.concurrent\s*\{$/.test(t) ? { n: 0, cur: 0, members: [] } : undefined;
      if (conc) regions.push(conc);
      stack.push({ conc });
    }
  });
  const out: Finding[] = [];
  const seen = new Set<string>();
  const where = (l: number) => `${path.basename(cmd.file)}:${l}`;
  for (const r of regions) {
    for (let i = 0; i < r.members.length; i++) {
      for (let k = i + 1; k < r.members.length; k++) {
        const [a, b] = [r.members[i], r.members[k]];
        if (a.child === b.child) continue; // ordered statements of one child
        for (const [w, o] of [[a.launch, b.launch], [b.launch, a.launch]] as const) {
          for (const x of w.written) {
            if (!o.read.has(x) || o.written.has(x)) continue;
            const id = `${w.line}|${o.line}|${x}`;
            if (seen.has(id)) continue;
            seen.add(id);
            out.push({
              rule: "concurrent-alias",
              key: `concurrent-alias:${cmd.name}:${w.callee}->${o.callee}:${x}`,
              text: `${where(w.line)} ${w.callee} writes ${x}, which ${where(o.line)} ${o.callee} reads, concurrently (one command.concurrent region in @${cmd.name})`,
            });
          }
        }
      }
    }
  }
  return out;
}

/** Approximate and exact ops per kernel, including the funcs it calls. */
function kernelMath(callables: Map<string, Callable[]>): Map<string, { afn: Map<string, string>; exact: Set<string> }> {
  const memo = new Map<string, { afn: Map<string, string>; exact: Set<string> }>();
  const visit = (key: string, seen: Set<string>) => {
    const hit = memo.get(key);
    if (hit) return hit;
    const r = { afn: new Map<string, string>(), exact: new Set<string>() };
    if (seen.has(key)) return r;
    seen.add(key);
    for (const c of callables.get(key) ?? []) {
      for (const [op, line] of c.afn) if (!r.afn.has(op)) r.afn.set(op, `${path.basename(c.file)}:${line}`);
      for (const op of c.exact) r.exact.add(op);
      for (const call of c.calls.filter((x) => x.callee.startsWith("func:"))) {
        const sub = visit(call.callee, seen);
        for (const [op, at] of sub.afn) if (!r.afn.has(op)) r.afn.set(op, at);
        for (const op of sub.exact) r.exact.add(op);
      }
    }
    memo.set(key, r);
    return r;
  };
  const kernels = new Map<string, { afn: Map<string, string>; exact: Set<string> }>();
  for (const key of callables.keys()) if (key.startsWith("kernel:")) kernels.set(key.slice(7), visit(key, new Set()));
  return kernels;
}

/** Lint every program/*.loom file of a package; undefined when it has no program to lint. */
export function lintPackage(pkg: string, opts: LintOptions = {}): Finding[] | undefined {
  const dir = path.join(pkg, "program");
  let files: string[];
  try {
    files = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".loom")).map((e) => e.name).sort();
  } catch {
    return undefined;
  }
  if (!files.length) return undefined;
  const callables = new Map<string, Callable[]>();
  const commands: CommandBody[] = [];
  for (const f of files) parseFile(path.join(dir, f), fs.readFileSync(path.join(dir, f), "utf-8"), callables, commands);
  const { writes, uses } = resolve(callables);
  const findings: Finding[] = commands.flatMap((c) => concurrentFindings(c, callables, writes, uses));
  const math = kernelMath(callables);
  const exactRe = opts.exactKernels === "" ? undefined : new RegExp(opts.exactKernels ?? DEFAULT_EXACT_KERNELS);
  for (const [name, m] of exactRe ? math : []) {
    const family = exactRe!.exec(name)?.[0];
    if (!family) continue;
    for (const [op, at] of m.afn) findings.push({ rule: "afn-exact", key: `afn-exact:${family}:${op}`, text: `${at} ${name} uses ${op}<afn> (approximate math in a ${family} kernel)` });
  }
  for (const [a, b] of opts.twins ?? []) {
    const ma = math.get(a);
    const mb = math.get(b);
    if (!ma || !mb) continue;
    for (const [x, y, nx, ny] of [[ma, mb, a, b], [mb, ma, b, a]] as const) {
      for (const [op, at] of x.afn) {
        if (!y.afn.has(op) && y.exact.has(op)) findings.push({ rule: "afn-twin", key: `afn-twin:${nx}:${ny}:${op}`, text: `${at} ${nx} uses ${op}<afn> where its twin ${ny} uses exact ${op}` });
      }
    }
  }
  return findings;
}

/**
 * Findings the candidate has more of than the champion, per key (rule, command, kernels, binding; not line numbers).
 * An approximate op in a kernel family the champion already uses it in is not new however many kernels share it, so a
 * new variant of an attention kernel is judged like its parent.
 */
export function newFindings(candidate: Finding[], champion: Finding[]): Finding[] {
  const left = new Map<string, number>();
  for (const f of champion) left.set(f.key, (left.get(f.key) ?? 0) + 1);
  return candidate.filter((f) => {
    if (f.rule === "afn-exact") return !left.has(f.key);
    const n = left.get(f.key) ?? 0;
    if (n > 0) {
      left.set(f.key, n - 1);
      return false;
    }
    return true;
  });
}
