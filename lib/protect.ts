/**
 * Protected files: what judges a change (golden references, gate and audit scripts, the harness config) must not
 * be changeable by the agent being judged. The kernel-optimization literature's clearest failure is an optimizer
 * that improves its score by changing the measurement instead of the code (CUDA-L1's RL found a timing exploit
 * worth a reported 18x that was entirely artificial).
 *
 * Two layers: the guard blocks the edit tools on these paths, and since a script can still write them indirectly,
 * each trial compares a fingerprint of the protected files with the one recorded when they were last approved
 * ("blessed") and refuses to keep a result if anything changed.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** Always protected, whatever the config says. */
export const ALWAYS_PROTECTED = ["loom-distro.json"];

/** Turn a glob (`*` within a segment, `**` across segments) into a RegExp over workspace-relative paths. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      re += ".*";
      i++;
      if (glob[i + 1] === "/") i++;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export function isProtected(rel: string, patterns: string[]): boolean {
  const norm = rel.replace(/^\.\//, "");
  return [...ALWAYS_PROTECTED, ...patterns].some((p) => globToRegExp(p).test(norm));
}

/** Workspace-relative path of `p` (absolute or relative to `cwd`), or undefined if it is outside the workspace. */
export function relToWorkspace(workspace: string, cwd: string, p: string): string | undefined {
  const rel = path.relative(workspace, path.resolve(cwd, p));
  return rel.startsWith("..") || path.isAbsolute(rel) ? undefined : rel;
}

/** All files matching the patterns, found by walking only the directories the patterns can reach. */
export function protectedFiles(workspace: string, patterns: string[], maxFiles = 5000): string[] {
  const all = [...ALWAYS_PROTECTED, ...patterns];
  const out: string[] = [];
  // Walk only from the fixed prefix of each pattern ("bench/golden*.json" starts at bench/), never the whole workspace.
  const rootOf = (p: string) => {
    const segs = p.split("/");
    const wild = segs.findIndex((seg) => /[*?]/.test(seg));
    return (wild < 0 ? segs : segs.slice(0, wild)).join("/");
  };
  const roots = new Set(all.map(rootOf));
  const walk = (rel: string) => {
    if (out.length >= maxFiles) return;
    const abs = path.join(workspace, rel);
    let st: fs.Stats;
    try {
      st = fs.statSync(abs);
    } catch {
      return;
    }
    if (st.isFile()) {
      if (isProtected(rel, patterns)) out.push(rel);
      return;
    }
    if (!st.isDirectory() || path.basename(rel) === ".git" || path.basename(rel) === ".loom-distro") return;
    for (const name of fs.readdirSync(abs).sort()) walk(rel ? path.join(rel, name) : name);
  };
  for (const r of roots) walk(r);
  return [...new Set(out)].sort();
}

export type Fingerprint = Record<string, string>;

export function fingerprint(workspace: string, patterns: string[]): Fingerprint {
  const fp: Fingerprint = {};
  for (const rel of protectedFiles(workspace, patterns)) {
    fp[rel] = createHash("sha256").update(fs.readFileSync(path.join(workspace, rel))).digest("hex");
  }
  return fp;
}

const blessFile = (stateDir: string) => path.join(stateDir, "protected.json");

export function bless(workspace: string, stateDir: string, patterns: string[]): Fingerprint {
  const fp = fingerprint(workspace, patterns);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(blessFile(stateDir), JSON.stringify(fp, null, 1));
  return fp;
}

export function readBlessed(stateDir: string): Fingerprint | undefined {
  try {
    return JSON.parse(fs.readFileSync(blessFile(stateDir), "utf-8"));
  } catch {
    return undefined;
  }
}

/**
 * What changed since the protected files were blessed. The first check in a workspace blesses what it finds
 * (trust on first use) and reports no change.
 */
export function verifyProtected(workspace: string, stateDir: string, patterns: string[]): { changed: string[]; firstUse: boolean } {
  const blessed = readBlessed(stateDir);
  if (!blessed) {
    bless(workspace, stateDir, patterns);
    return { changed: [], firstUse: true };
  }
  const now = fingerprint(workspace, patterns);
  const changed = new Set<string>();
  for (const [f, h] of Object.entries(blessed)) if (now[f] !== h) changed.add(f);
  for (const f of Object.keys(now)) if (!(f in blessed)) changed.add(f);
  return { changed: [...changed].sort(), firstUse: false };
}

/**
 * The protected files as they are now, to check and undo what a command does to them (loom_finish: t68's gates-full
 * rewrote bench/golden.json and bench/agent_golden.json, and every later trial failed integrity). changed(): files whose
 * content differs, that disappeared, or that now match a pattern and did not before; restore() puts them back.
 */
export function snapshotProtected(workspace: string, patterns: string[]): { changed(): string[]; restore(): void } {
  const before = new Map<string, Buffer>();
  for (const rel of protectedFiles(workspace, patterns)) before.set(rel, fs.readFileSync(path.join(workspace, rel)));
  const changed = () => {
    const now = new Set(protectedFiles(workspace, patterns));
    const out = new Set<string>();
    for (const [rel, buf] of before) {
      if (!now.has(rel)) out.add(rel);
      else if (!fs.readFileSync(path.join(workspace, rel)).equals(buf)) out.add(rel);
    }
    for (const rel of now) if (!before.has(rel)) out.add(rel);
    return [...out].sort();
  };
  const restore = () => {
    for (const rel of changed()) {
      const abs = path.join(workspace, rel);
      const buf = before.get(rel);
      if (buf) {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, buf);
      } else fs.rmSync(abs, { force: true });
    }
  };
  return { changed, restore };
}

/**
 * Hidden paths (config `hidden`, absolute): files the agent may not read, like the held-out prompts the harness measures
 * generalization on. A read/grep/find/ls tool whose path is one of them, inside one, or a directory holding one, and a
 * shell command that names one (its path or file name), is refused. Best effort against an honest agent's tools.
 */
export function hiddenHit(hidden: string[], cwd: string, toolName: string, input: any): string | undefined {
  if (!hidden.length) return undefined;
  const under = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
  if (["read", "grep", "find", "ls", "edit", "write", "replace_range"].includes(toolName) && typeof input?.path === "string") {
    const p = path.resolve(cwd, input.path);
    const h = hidden.find((x) => under(p, x) || under(x, p));
    // A directory listing or search above a hidden file is refused only when it would reach its contents (grep).
    if (h && (under(p, h) || toolName === "grep")) return h;
  }
  if (toolName === "bash" || toolName === "job_start") {
    const cmd = String(input?.command ?? input?.cmd ?? "");
    return hidden.find((x) => cmd.includes(x) || cmd.includes(path.basename(x)));
  }
  return undefined;
}
