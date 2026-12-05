/**
 * Git as the harness's snapshot mechanism.
 *
 * Every operation is limited to the configured source scope (the code being optimized, e.g. `kit/`). A real
 * workspace keeps many gigabytes of untracked GGUFs, packages and logs beside the code; unscoped, `git add -A`
 * would store them and `git clean` would delete them. As a second guard, an operation refuses to run when the
 * scope holds a file over `maxFileBytes` or more than `maxFiles` files, and says to set `source`.
 *
 * The champion (last kept build) is a commit. A rejected trial is saved as a
 * snapshot commit under `refs/loom-distro/trials/` without touching the index,
 * the branch, or the working tree, so the agent can keep editing it. The source
 * hash covers tracked and untracked (non-ignored) files, so "this exact source
 * and env was tried before" works without any commit.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Runner } from "./exec.ts";
import { shell } from "./platform.ts";

export interface ScopeLimits {
  maxFileBytes: number;
  maxFiles: number;
}

export const DEFAULT_LIMITS: ScopeLimits = { maxFileBytes: 8 * 2 ** 20, maxFiles: 5000 };

const mib = (b: number) => `${Math.round(b / 2 ** 20)} MiB`;

export class Git {
  private readonly run: Runner;
  readonly cwd: string;
  readonly scope: string[];
  private readonly limits: ScopeLimits;

  constructor(run: Runner, cwd: string, scope: string[] = ["."], limits: Partial<ScopeLimits> = {}) {
    this.run = run;
    this.cwd = cwd;
    this.scope = scope.length ? scope : ["."];
    for (const p of this.scope) {
      if (path.isAbsolute(p) || p.split(/[\\/]/).includes("..")) throw new Error(`source path ${p} must be relative and inside the workspace`);
    }
    this.limits = { ...DEFAULT_LIMITS, ...limits };
  }

  /** Files in scope (tracked, plus untracked that are not ignored), after checking the limits. */
  private async scopedFiles(): Promise<string[]> {
    const out = await this.git(["ls-files", "-z", "-c", "-o", "--exclude-standard", "--", ...this.scope]);
    const files = [...new Set(out.split("\0").filter(Boolean))].sort();
    const fix = `set "source" in loom-distro.json to the directories that hold the code being optimized (for example ["kit"])`;
    if (files.length > this.limits.maxFiles) throw new Error(`the source scope (${this.scope.join(", ")}) has ${files.length} files (limit ${this.limits.maxFiles}): ${fix}`);
    for (const f of files) {
      let size = 0;
      try {
        size = fs.statSync(path.join(this.cwd, f)).size;
      } catch {
        continue; // deleted but still listed
      }
      if (size > this.limits.maxFileBytes) throw new Error(`${f} is ${mib(size)} (limit ${mib(this.limits.maxFileBytes)}), so it is not source code: ${fix}`);
    }
    return files;
  }

  private async git(args: string[], env?: Record<string, string>) {
    const r = await this.run("git", args, { cwd: this.cwd, env });
    if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.trim() || r.stdout.trim()}`);
    return r.stdout;
  }

  async setRef(ref: string, commit: string): Promise<void> {
    await this.git(["update-ref", ref, commit]);
  }

  async isRepo(): Promise<boolean> {
    const r = await this.run("git", ["rev-parse", "--is-inside-work-tree"], { cwd: this.cwd });
    return r.code === 0 && r.stdout.trim() === "true";
  }

  async head(): Promise<string | undefined> {
    const r = await this.run("git", ["rev-parse", "--verify", "-q", "HEAD"], { cwd: this.cwd });
    return r.code === 0 ? r.stdout.trim() : undefined;
  }

  /** Content hash of every non-ignored file under cwd (paths and bytes), plus `salt`. */
  async sourceHash(salt = ""): Promise<string> {
    const files = await this.scopedFiles();
    const h = createHash("sha256");
    h.update(salt + "\0");
    for (const f of files) {
      let data: Buffer;
      try {
        data = fs.readFileSync(path.join(this.cwd, f));
      } catch {
        continue; // deleted but still listed: contributes nothing
      }
      h.update(f + "\0");
      h.update(data);
      h.update("\0");
    }
    return h.digest("hex");
  }

  /** Add gitignore-style patterns to .git/info/exclude (local, never committed), once each. */
  async excludePatterns(patterns: string[]): Promise<void> {
    const gitDir = (await this.git(["rev-parse", "--git-dir"])).trim();
    const file = path.resolve(this.cwd, gitDir, "info", "exclude");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let cur = "";
    try {
      cur = fs.readFileSync(file, "utf-8");
    } catch {
      // no exclude file yet
    }
    const have = new Set(cur.split("\n"));
    const add = patterns.filter((p) => !have.has(p));
    if (add.length) fs.appendFileSync(file, `${cur && !cur.endsWith("\n") ? "\n" : ""}${add.join("\n")}\n`);
  }

  /** Keep `rel` out of status, commits and source hashes, without touching .gitignore. */
  async excludeLocally(rel: string): Promise<void> {
    const gitDir = (await this.git(["rev-parse", "--git-dir"])).trim();
    const file = path.resolve(this.cwd, gitDir, "info", "exclude");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = rel.endsWith("/") ? rel : `${rel}/`;
    let cur = "";
    try {
      cur = fs.readFileSync(file, "utf-8");
    } catch {
      // no exclude file yet
    }
    if (!cur.split("\n").includes(line)) fs.appendFileSync(file, `${cur && !cur.endsWith("\n") ? "\n" : ""}${line}\n`);
  }

  /** Paths changed in the working tree (tracked or new) relative to HEAD. */
  async changedFiles(): Promise<string[]> {
    const out = await this.git(["status", "--porcelain", "-z", "--", ...this.scope]);
    return out
      .split("\0")
      .filter((l) => l.length > 3)
      .map((l) => l.slice(3));
  }

  async dirty(): Promise<boolean> {
    return (await this.git(["status", "--porcelain", "--", ...this.scope])).trim().length > 0;
  }

  /** Commit everything as the new champion. Returns the commit hash. */
  async commitAll(message: string): Promise<string> {
    await this.scopedFiles();
    await this.git(["add", "-A", "--", ...this.scope]);
    const args = ["-c", "user.name=loom-distro", "-c", "user.email=loom-distro@localhost", "commit", "-q", "--allow-empty", "-m", message];
    await this.git(args);
    return (await this.git(["rev-parse", "HEAD"])).trim();
  }

  /** Save the working tree as a commit under a ref, leaving index, branch and tree alone. */
  async snapshot(ref: string, message: string): Promise<string> {
    const idx = path.join(this.cwd, ".git", `loom-distro-index-${process.pid}`);
    const env = { GIT_INDEX_FILE: idx };
    try {
      const head = await this.head();
      await this.scopedFiles();
      if (head) await this.git(["read-tree", head], env);
      await this.git(["add", "-A", "--", ...this.scope], env);
      const tree = (await this.git(["write-tree"], env)).trim();
      const args = ["-c", "user.name=loom-distro", "-c", "user.email=loom-distro@localhost", "commit-tree", tree, "-m", message];
      if (head) args.push("-p", head);
      const commit = (await this.git(args, env)).trim();
      await this.git(["update-ref", ref, commit]);
      return commit;
    } finally {
      fs.rmSync(idx, { force: true });
    }
  }

  /**
   * A commit whose tree is `commit`'s with each `{ file, from }` taken from its `from` commit (removed where `from`
   * lacks it), on top of `parent`, saved under `ref`. Index, branch and working tree are left alone.
   */
  async withFilesFromSources(commit: string, parent: string, sources: Array<{ file: string; from: string }>, ref: string, message: string): Promise<string> {
    const idx = path.join(this.cwd, ".git", `loom-distro-index-${process.pid}-r`);
    const env = { GIT_INDEX_FILE: idx };
    try {
      await this.git(["read-tree", commit], env);
      for (const { file, from } of sources) {
        const entry = (await this.git(["ls-tree", from, "--", file])).trim();
        const m = /^(\d+) \w+ ([0-9a-f]+)\t/.exec(entry);
        if (m) await this.git(["update-index", "--add", "--cacheinfo", `${m[1]},${m[2]},${file}`], env);
        else await this.git(["update-index", "--force-remove", "--", file], env);
      }
      const tree = (await this.git(["write-tree"], env)).trim();
      const out = (await this.git(["-c", "user.name=loom-distro", "-c", "user.email=loom-distro@localhost", "commit-tree", tree, "-p", parent, "-m", message], env)).trim();
      await this.git(["update-ref", ref, out]);
      return out;
    } finally {
      fs.rmSync(idx, { force: true });
    }
  }

  /**
   * A commit whose tree is `commit`'s with `files` as they are in `from` (removed where `from` lacks them), on top of
   * `from`, saved under `ref`. Index, branch and working tree are left alone.
   */
  async withFilesFrom(commit: string, from: string, files: string[], ref: string, message: string): Promise<string> {
    return this.withFilesFromSources(commit, from, files.map((file) => ({ file, from })), ref, message);
  }

  /**
   * Apply each change (the diff from `from` to `to`) onto `onto`, in order, and commit the result under `ref`. A change
   * that does not apply cleanly (three-way) is skipped and reported by index. Index, branch and tree are left alone.
   */
  /** Whether `onto` already holds the change from..to (its patch reverse-applies cleanly there; an empty one: true). */
  async contains(onto: string, from: string, to: string): Promise<boolean> {
    const idx = path.join(this.cwd, ".git", `loom-distro-index-${process.pid}-c`);
    const patch = path.join(this.cwd, ".git", `loom-distro-patch-${process.pid}-c`);
    const env = { GIT_INDEX_FILE: idx };
    try {
      fs.writeFileSync(patch, await this.git(["diff", "--binary", "--full-index", from, to, "--", ...this.scope]));
      if (!fs.statSync(patch).size) return true;
      await this.git(["read-tree", onto], env);
      await this.git(["apply", "--cached", "--reverse", "--check", patch], env);
      return true;
    } catch {
      return false;
    } finally {
      fs.rmSync(idx, { force: true });
      fs.rmSync(patch, { force: true });
    }
  }

  async applyChanges(onto: string, changes: Array<{ from: string; to: string }>, ref: string, message: string): Promise<{ commit: string; skipped: number[] }> {
    const idx = path.join(this.cwd, ".git", `loom-distro-index-${process.pid}-s`);
    const patch = path.join(this.cwd, ".git", `loom-distro-patch-${process.pid}`);
    const env = { GIT_INDEX_FILE: idx };
    const skipped: number[] = [];
    try {
      await this.git(["read-tree", onto], env);
      for (const [i, c] of changes.entries()) {
        fs.writeFileSync(patch, await this.git(["diff", "--binary", "--full-index", c.from, c.to, "--", ...this.scope]));
        if (!fs.statSync(patch).size) continue;
        const before = (await this.git(["write-tree"], env)).trim();
        try {
          await this.git(["apply", "--cached", "--3way", patch], env);
        } catch {
          skipped.push(i);
          await this.git(["read-tree", before], env); // undo a partial apply
        }
      }
      const tree = (await this.git(["write-tree"], env)).trim();
      const commit = (await this.git(["-c", "user.name=loom-distro", "-c", "user.email=loom-distro@localhost", "commit-tree", tree, "-p", onto, "-m", message], env)).trim();
      await this.git(["update-ref", ref, commit]);
      return { commit, skipped };
    } finally {
      fs.rmSync(idx, { force: true });
      fs.rmSync(patch, { force: true });
    }
  }

  /**
   * Keep a measured trial: a new commit on the current branch with the trial's own changes, and the branch and index
   * moved to it, leaving the working tree alone. The trial's changes are the source-scope paths that differ between
   * `frozenHead` (HEAD when the trial was frozen; default: `commit`'s parent) and `commit`: those take `commit`'s
   * version (or are removed where it removed them), so what was measured is what is kept even if the agent has edited
   * since. Every other path stays as HEAD has it: a file another agent committed after the trial was frozen is neither
   * reverted nor deleted. (Against the champion instead, a file committed between the champion and the freeze and
   * edited again later would be reverted; whatever the trial took over from the champion when it was rebased differs
   * from HEAD at the freeze too, so it is kept.)
   */
  async adopt(commit: string, frozenHead: string | undefined, message: string): Promise<string> {
    const head = await this.head();
    const from = frozenHead ?? (await this.parent(commit));
    let tree: string;
    if (!head || !from) tree = (await this.git(["rev-parse", `${commit}^{tree}`])).trim(); // nothing to keep apart
    else {
      const idx = path.join(this.cwd, ".git", `loom-distro-index-${process.pid}-a`);
      const env = { GIT_INDEX_FILE: idx };
      try {
        await this.git(["read-tree", head], env);
        const own = (await this.git(["diff", "--name-only", "--no-renames", "-z", from, commit, "--", ...this.scope])).split("\0").filter(Boolean);
        for (const f of own) {
          const entry = (await this.git(["ls-tree", "-z", commit, "--", f])).replace(/\0$/, "");
          const m = /^(\d+) \w+ ([0-9a-f]+)\t/.exec(entry);
          if (m) await this.git(["update-index", "--add", "--cacheinfo", `${m[1]},${m[2]},${f}`], env);
          else await this.git(["update-index", "--force-remove", "--", f], env);
        }
        tree = (await this.git(["write-tree"], env)).trim();
      } finally {
        fs.rmSync(idx, { force: true });
      }
    }
    const args = ["-c", "user.name=loom-distro", "-c", "user.email=loom-distro@localhost", "commit-tree", tree, "-m", message];
    if (head) args.push("-p", head);
    const c = (await this.git(args)).trim();
    await this.git(["update-ref", "HEAD", c]);
    await this.git(["read-tree", c]);
    return c;
  }

  /** The first parent of `commit`, if it has one. */
  async parent(commit: string): Promise<string | undefined> {
    const r = await this.run("git", ["rev-parse", "--verify", "-q", `${commit}^`], { cwd: this.cwd });
    return r.code === 0 ? r.stdout.trim() : undefined;
  }

  /** Read a tracked file's text at `commit`, or undefined if absent. */
  async readFile(commit: string, file: string): Promise<string | undefined> {
    const r = await this.run("git", ["show", `${commit}:${file}`], { cwd: this.cwd, maxBuffer: 2 * 1024 * 1024 });
    return r.code === 0 ? r.stdout : undefined;
  }

  /** Write `commit`'s files in the source scope into `dir` (for a build that must not see later edits). */
  async exportTo(commit: string, dir: string): Promise<void> {
    fs.mkdirSync(dir, { recursive: true });
    const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
    const dirArg = process.platform === "win32" ? dir.replace(/\\/g, "/") : dir;
    const [prog, args] = shell(`git archive ${quote(commit)} -- ${this.scope.map(quote).join(" ")} | tar -x -C ${quote(dirArg)}`);
    const r = await this.run(prog, args, { cwd: this.cwd });
    if (r.code !== 0) throw new Error(`git archive ${commit}: ${r.stderr.trim()}`);
  }

  /** Source files that differ between two commits, within the scope. */
  async changedBetween(a: string, b: string): Promise<string[]> {
    const out = await this.git(["diff", "--name-only", a, b, "--", ...this.scope]);
    return out.split("\n").filter(Boolean);
  }

  /** Files in the scope whose content differs between `a` and `b` (a commit, or the working tree when `b` is omitted). */
  async differing(a: string, b?: string, files?: string[]): Promise<string[]> {
    if (files && !files.length) return [];
    const out = await this.git(["diff", "--name-only", a, ...(b ? [b] : []), "--", ...(files ?? this.scope)]);
    return out.split("\n").filter(Boolean);
  }

  /** Lines `b` adds over `a` within the scope, in order, with "" between hunks. */
  async addedLines(a: string, b: string): Promise<string[]> {
    const out = await this.git(["diff", "--unified=0", "--no-color", a, b, "--", ...this.scope]);
    const lines: string[] = [];
    for (const l of out.split("\n")) {
      if (l.startsWith("@@")) lines.push("");
      else if (l.startsWith("+") && !l.startsWith("+++")) lines.push(l.slice(1));
    }
    return lines;
  }

  async setRef(ref: string, commit: string): Promise<void> {
    await this.git(["update-ref", ref, commit]);
  }

  /**
   * Put the source scope back to `rev`. Tracked files are restored and new files inside the scope are removed
   * (callers snapshot first). Nothing outside the scope is touched.
   */
  async restore(rev: string): Promise<void> {
    await this.scopedFiles();
    await this.git(["checkout", "-q", rev, "--", ...this.scope]);
    await this.git(["clean", "-fdq", "--", ...this.scope]);
  }
}
