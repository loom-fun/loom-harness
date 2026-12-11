/**
 * A lane that cannot go on says what it waits for (loom_block; /tmp/costan/perf-review.md item 5). In the qwen38dual
 * lanes 50 HANDOFF posts said "Awaiting / Holding / Requesting approval" while the harness could not tell, the
 * supervisor nudged lanes that were waiting, and 95 idle stretches (78 h) ended only when someone typed into the pane.
 * With a block, the supervisor holds its nudges, an approval is raised like a loom_ask_user question, a halt on a box is
 * watched until it clears, and anything that wakes the agent (an answer, mail, a job's end) ends the block.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type BlockOn = "approval" | "halt" | "lane" | "other";

export interface Block {
  on: BlockOn;
  /** What the first call of this block said (the digest line stays the same while the block does). */
  text: string;
  /** halt: the box whose HALT is watched. */
  box?: string;
  /** lane: the lane or main it waits on. */
  from?: string;
  /** lane: what it waits for (lib/lanewait.ts: job:NAME, commit:SHA, file:PATH-OR-GLOB); its landing wakes the lane. */
  artifact?: string;
  since: string;
  /** The agent's progress mark when the block began: a re-block after a wake-up with no progress is the same block. */
  mark?: string;
  /** What the latest call said, when it differs from the first. */
  lastText?: string;
  /** loom_block calls for this block. */
  calls?: number;
  /** A stalled event was raised for its age (supervise.blockStaleMin). */
  staleReported?: boolean;
}

const file = (stateDir: string) => path.join(stateDir, "blocked.json");
/** The block a wake-up ended, kept so a re-block with no progress in between continues it. */
const lastFile = (stateDir: string) => path.join(stateDir, "blocked-last.json");

/** What makes two blocks the same: what they wait on, not how the agent words it. */
export const blockKey = (b: Pick<Block, "on" | "box" | "from">) => `${b.on}|${b.box ?? ""}|${b.from ?? ""}`;

export function readBlock(stateDir: string): Block | undefined {
  try {
    return JSON.parse(fs.readFileSync(file(stateDir), "utf-8"));
  } catch {
    return undefined;
  }
}

export function writeBlock(stateDir: string, b: Block | undefined): void {
  if (!b) return void fs.rmSync(file(stateDir), { force: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(file(stateDir), JSON.stringify(b));
}

/**
 * A loom_block call. Fresh when the agent was not blocked on the same thing, or did something since (its progress
 * mark moved): then it is a new block, raised once. Otherwise the block goes on with its first time and text: one
 * lane re-blocked 529 times in 89 h, each a stalled event that woke whoever watched (2,400 of 2,543 since 11-30).
 */
export function recordBlock(stateDir: string, b: Pick<Block, "on" | "text" | "box" | "from" | "artifact">, mark: string, now = new Date()): { block: Block; fresh: boolean } {
  const cur = readBlock(stateDir);
  let prev: Block | undefined = cur;
  if (!prev) {
    try {
      prev = JSON.parse(fs.readFileSync(lastFile(stateDir), "utf-8"));
    } catch {
      prev = undefined;
    }
    if (prev && prev.mark !== mark) prev = undefined;
  }
  // A new approval question is a new block even with nothing done in between.
  const same = !!prev && blockKey(prev) === blockKey(b) && (b.on !== "approval" || b.text === prev.text);
  const block: Block = same
    ? { ...prev!, ...(b.text !== prev!.text ? { lastText: b.text } : {}), ...(b.artifact ? { artifact: b.artifact } : {}), calls: (prev!.calls ?? 1) + 1 }
    : { on: b.on, text: b.text, ...(b.box ? { box: b.box } : {}), ...(b.from ? { from: b.from } : {}), ...(b.artifact ? { artifact: b.artifact } : {}), since: now.toISOString(), mark, calls: 1 };
  writeBlock(stateDir, block);
  fs.rmSync(lastFile(stateDir), { force: true });
  return { block, fresh: !same };
}

/**
 * A wake-up ends the block (anything that woke the agent may be what it waited for); it is kept aside, so a re-block
 * with nothing done in between goes on as the same block. `resolved`: what it waited for arrived; nothing is kept.
 */
export function endBlock(stateDir: string, resolved = false): void {
  const cur = readBlock(stateDir);
  if (!cur) return;
  if (resolved) fs.rmSync(lastFile(stateDir), { force: true });
  else fs.writeFileSync(lastFile(stateDir), JSON.stringify(cur));
  writeBlock(stateDir, undefined);
}

/** One line for status and the digest. */
export const formatBlock = (b: Block) => `blocked on ${b.on}${b.box ? ` (${b.box})` : ""}${b.from ? ` (${b.from}${b.artifact ? `: ${b.artifact}` : ""})` : ""} since ${b.since.slice(5, 16).replace("T", " ")}: ${b.text.split("\n")[0].slice(0, 160)}`;
