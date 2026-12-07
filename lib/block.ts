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
  text: string;
  /** halt: the box whose HALT is watched. */
  box?: string;
  /** lane: the lane or main it waits on. */
  from?: string;
  since: string;
}

const file = (stateDir: string) => path.join(stateDir, "blocked.json");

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

/** One line for status and the digest. */
export const formatBlock = (b: Block) => `blocked on ${b.on}${b.box ? ` (${b.box})` : ""}${b.from ? ` (${b.from})` : ""} since ${b.since.slice(5, 16).replace("T", " ")}: ${b.text.split("\n")[0].slice(0, 160)}`;
