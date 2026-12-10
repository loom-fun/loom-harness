/**
 * Fewer worker wake-ups from job completions (jobs.coalesce; harness_tasks/cost_savings_20261125.md item 1). Every
 * finished job used to be its own follow-up message, and each opened a ~245k-token turn (83 overnight). Completions
 * that can wait are held up to windowS and delivered together; nothing urgent ever waits:
 *   - a failed job, or one that exited non-zero (a failure);
 *   - a GPU or box job (its end frees a GPU: keep the GPU fed wins every conflict);
 *   - and whatever is held goes out at once with an urgent one, or as soon as no other worker job is running (nothing
 *     left to wait for).
 * Trial results, questions, approvals, stalls and champion-failed events never pass through here.
 * An urgent one still waits BURST_MS for others ending with it (a box halt fails several jobs at once: 242 such pairs,
 * 2026-12-06..10, each its own turn), unless nothing else is running.
 */

const BURST_MS = 12_000;

export interface JobMessage {
  name: string;
  state: string;
  exitCode?: number;
  gpu?: boolean;
  cmd?: string;
  customType: string;
  content: string;
}

/** A completion that must reach the worker now. */
export function urgentJob(m: Pick<JobMessage, "state" | "exitCode" | "gpu" | "cmd">): boolean {
  if (m.state !== "done" || (m.exitCode !== undefined && m.exitCode !== 0)) return true;
  return !!m.gpu || /\bgpu run\b|box-job\.mjs/.test(m.cmd ?? "");
}

export class JobCoalescer {
  private held: Array<{ at: number; m: JobMessage }> = [];
  private urgentAt: number | undefined;
  private readonly windowS: number;
  constructor(windowS: number) {
    this.windowS = windowS;
  }

  /** How many completions wait. */
  get waiting(): number {
    return this.held.length;
  }

  /**
   * New completions at `now`, with `othersRunning` worker jobs still running: the messages to send now, each group one
   * message (one wake-up).
   */
  step(now: number, finished: JobMessage[], othersRunning: number): JobMessage[] {
    for (const m of finished) {
      this.held.push({ at: now, m });
      if (urgentJob(m)) this.urgentAt ??= now;
    }
    if (!this.held.length) return [];
    if (this.urgentAt !== undefined) {
      if (othersRunning > 0 && now - this.urgentAt < BURST_MS) return [];
    } else if (this.windowS > 0 && othersRunning > 0 && now - this.held[0].at < this.windowS * 1000) return [];
    const group = this.held.map((h) => h.m);
    this.held = [];
    this.urgentAt = undefined;
    return [combine(group)];
  }
}

/** One message for several completions (a single completion is passed through as it was). */
export function combine(group: JobMessage[]): JobMessage {
  if (group.length === 1) return group[0];
  return {
    name: group.map((m) => m.name).join(", "),
    state: group.some((m) => m.state !== "done") ? "mixed" : "done",
    customType: "loom-job",
    content: `${group.length} jobs finished:\n\n${group.map((m) => m.content).join("\n\n---\n\n")}`,
  };
}

/** The footer of a job message: what else runs, so the woken agent need not ask job_status. */
export function formatStillRunning(running: Array<{ name: string; startedAt: string }>, now: number): string {
  if (!running.length) return "\n\nNo other job is running.";
  return `\n\nStill running: ${running.map((j) => `${j.name} (${Math.round((now - Date.parse(j.startedAt)) / 60_000)} min)`).join(", ")}. Each one's end will wake you.`;
}
