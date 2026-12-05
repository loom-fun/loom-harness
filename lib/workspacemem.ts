/**
 * Workspace memory reader (Claude Code's shared project memory store: ~/.claude/projects/<slug>/memory/).
 *
 * When a harness role runs under `pi -ne` (orchestrator, research rounds, companions), `pi-distro/extensions/memory.ts`
 * is not loaded. This helper reads the workspace's `MEMORY.md` index and its linked `.md` files so every role sees the
 * same workspace memory, explicitly marked as background that may be stale.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Match Claude Code's and pi-distro's project directory slug (`memory-store.ts slugFor`). */
export function workspaceMemorySlug(workspace: string): string {
  return path.resolve(workspace).replace(/[^a-zA-Z0-9]/g, "-");
}

/** Claude Code's memory directory for a workspace (`CLAUDE_CONFIG_DIR` overrides `~/.claude`). */
export function workspaceMemoryDir(workspace: string): string {
  const base = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  return path.join(base, "projects", workspaceMemorySlug(workspace), "memory");
}

const SAFE_MD = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}\.md$/;

/** Markdown link targets `[...](file.md)` inside MEMORY.md, deduplicated in order, refusing path traversal. */
export function linkedMemoryFiles(indexText: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of indexText.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const raw = m[1].replace(/^\.\//, "");
    if (!SAFE_MD.test(raw) || raw.includes("..") || raw === "MEMORY.md" || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

/** Strip YAML frontmatter when present so memory bodies stay compact. */
function stripFrontmatter(text: string): string {
  const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  return (m ? m[1] : text).trim();
}

export interface WorkspaceMemoryOpts {
  /** Override the memory directory (tests). */
  dir?: string;
  /** Cap per linked file (chars). */
  maxEachChars?: number;
  /** Cap on the whole memory section (chars). */
  maxTotalChars?: number;
}

/**
 * Formatted workspace memory block (`MEMORY.md` plus its linked `.md` files), or `""` when no `MEMORY.md` exists or
 * it is empty. Explicitly labelled as background that may be stale.
 */
export function readWorkspaceMemory(workspace: string, opts: WorkspaceMemoryOpts = {}): string {
  const dir = opts.dir ?? workspaceMemoryDir(workspace);
  const indexPath = path.join(dir, "MEMORY.md");
  let indexText = "";
  try {
    indexText = fs.readFileSync(indexPath, "utf-8").trim();
  } catch {
    return "";
  }
  if (!indexText) return "";
  const maxEach = opts.maxEachChars ?? 4000;
  const maxTotal = opts.maxTotalChars ?? 24_000;
  const parts: string[] = [
    "# Workspace memory (background — may be stale; verify against current files and ledger)",
    `## MEMORY.md\n${indexText.length > maxEach ? `${indexText.slice(0, maxEach)}\n[... truncated]` : indexText}`,
  ];
  let total = parts[0].length + parts[1].length;
  for (const file of linkedMemoryFiles(indexText)) {
    let body = "";
    try {
      body = stripFrontmatter(fs.readFileSync(path.join(dir, file), "utf-8"));
    } catch {
      continue;
    }
    if (!body) continue;
    const clipped = body.length > maxEach ? `${body.slice(0, maxEach)}\n[... truncated]` : body;
    const section = `## ${file}\n${clipped}`;
    if (total + section.length + 2 > maxTotal) {
      parts.push(`[... remaining memory files omitted at ${maxTotal}-char limit; read ${dir} if needed]`);
      break;
    }
    parts.push(section);
    total += section.length + 2;
  }
  return parts.join("\n\n");
}
