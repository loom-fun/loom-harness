/**
 * Process tags: every process a harness job, a timed command or a box command starts carries LOOM_PROC_TAGS (its own
 * tag appended to any it inherited, ":"-separated) in its environment, which every descendant inherits, including a
 * server started in a new session (setsid, start_new_session) that a process-group kill cannot reach. Stopping the
 * work kills its group and then every process still carrying its tag. Two qwen35 self-consistency gate servers (own
 * session) outlived their killed gate on rig3 for 30 min and held ~84 GB GTT (2026-11-26 07:40).
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const TAG_VAR = "LOOM_PROC_TAGS";

export function newTag(prefix: string): string {
  return `${prefix.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 40)}.${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
}

/** The environment value carrying `tag` on top of the tags `env` already has. */
export function tagValue(env: Record<string, string | undefined>, tag: string): string {
  const cur = env[TAG_VAR];
  return cur ? `${cur}:${tag}` : tag;
}

/** Whether an environ block (NUL-separated) carries `tag`. */
export function carriesTag(environ: string, tag: string): boolean {
  for (const kv of environ.split("\0")) if (kv.startsWith(`${TAG_VAR}=`) && kv.slice(TAG_VAR.length + 1).split(":").includes(tag)) return true;
  return false;
}

/** Live processes (this user's: others' environ is unreadable) carrying `tag`, except `exclude`. */
export function taggedPids(tag: string, opts: { procRoot?: string; exclude?: number[] } = {}): number[] {
  const root = opts.procRoot ?? "/proc";
  const out: number[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return out; // no /proc (not Linux): the group kill is all there is
  }
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue;
    const pid = Number(n);
    if (pid === process.pid || opts.exclude?.includes(pid)) continue;
    try {
      if (carriesTag(fs.readFileSync(path.join(root, n, "environ"), "latin1"), tag)) out.push(pid);
    } catch {
      // gone, or not ours
    }
  }
  return out;
}

/** SIGTERM every process carrying `tag`, then SIGKILL those still there after graceMs. Returns the pids signalled. */
export async function killTagged(tag: string | undefined, graceMs = 5000, opts: { procRoot?: string; exclude?: number[]; kill?: (pid: number, sig: NodeJS.Signals) => void } = {}): Promise<number[]> {
  if (!tag) return [];
  const kill = opts.kill ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
  const first = taggedPids(tag, opts);
  for (const pid of first) {
    try {
      kill(pid, "SIGTERM");
    } catch {
      // gone
    }
  }
  if (!first.length) return first;
  const until = Date.now() + graceMs;
  while (Date.now() < until && taggedPids(tag, opts).length) await new Promise((r) => setTimeout(r, 100));
  for (const pid of taggedPids(tag, opts)) {
    try {
      kill(pid, "SIGKILL");
    } catch {
      // gone
    }
  }
  return first;
}

/**
 * The same in bash, for a box (box-exec's remote script): `reap SIG` signals every process of this user whose environ
 * carries the tag in $LOOM_REAP_TAG (the wrapper itself does not carry it). `reap_any` returns 0 when any such process
 * is still alive (so clean exits pay zero sleep).
 */
export const REAP_SH = `reap() { for e in /proc/[0-9]*/environ; do [ -r "$e" ] || continue; q=\${e#/proc/}; q=\${q%/environ}; [ "$q" = "$$" ] && continue; { tr '\\0' '\\n' < "$e" | grep -q "^${TAG_VAR}=\\(.*:\\)\\?$LOOM_REAP_TAG\\(:.*\\)\\?$"; } 2>/dev/null && kill -$1 "$q" 2>/dev/null; done; }
reap_any() { for e in /proc/[0-9]*/environ; do [ -r "$e" ] || continue; q=\${e#/proc/}; q=\${q%/environ}; [ "$q" = "$$" ] && continue; { tr '\\0' '\\n' < "$e" | grep -q "^${TAG_VAR}=\\(.*:\\)\\?$LOOM_REAP_TAG\\(:.*\\)\\?$"; } 2>/dev/null && kill -0 "$q" 2>/dev/null && return 0; done; return 1; }`;
