/**
 * pi's own state, forwarded to herdr (extensions/herdr.ts; docs/terminal-mux.md, pilot 2026-12-05).
 *
 * pi writes its state to the terminal as OSC 7501 (`ESC ]7501;state=working:app=pi[:kind=..][:msg=<base64>] ESC \`,
 * pi-tui program-status.js): working during a run, blocked while any dialog waits, then done, error or idle. herdr
 * 0.9.5 does not read OSC 7501 (its main branch does, #6349), and guesses pi's state from the screen, wrongly in the
 * pilot. So we read pi's own sequences from its output and report them with pane.report_agent, which herdr trusts over
 * the screen. Delete this once a herdr release reads OSC 7501 itself.
 */
import { herdrCall } from "./mux.ts";

export interface ProgramStatus {
  state: string;
  kind?: string;
  message?: string;
}

const OSC_7501 = /\x1b\]7501;([^\x07\x1b]*)(?:\x1b\\|\x07)/g;

/** Every OSC 7501 status report in a chunk of terminal output, in order (the `?` support query is skipped). */
export function parseProgramStatus(chunk: string): ProgramStatus[] {
  const out: ProgramStatus[] = [];
  for (const m of chunk.matchAll(OSC_7501)) {
    const pairs = Object.fromEntries(m[1].split(":").map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)]).filter(([k]) => k));
    if (!pairs.state) continue;
    out.push({ state: pairs.state, ...(pairs.kind ? { kind: pairs.kind } : {}), ...(pairs.msg ? { message: Buffer.from(pairs.msg, "base64").toString("utf-8") } : {}) });
  }
  return out;
}

/** herdr's states are idle, working and blocked (it derives "done" itself); `clear` means pi is leaving the pane. */
export function herdrState(s: ProgramStatus): { state: "idle" | "working" | "blocked"; message?: string } | "release" {
  if (s.state === "clear") return "release";
  const state = s.state === "working" || s.state === "blocked" ? s.state : "idle";
  // The message is the session name for working and done; keep it only where it explains something.
  return s.state === "blocked" || s.state === "error" ? { state, ...(s.message ? { message: s.message } : {}) } : { state };
}

export type Send = (method: string, params: Record<string, unknown>) => Promise<unknown>;

/**
 * Reports to herdr for one pane, one at a time: while a report is in flight only the latest new state waits (herdr's
 * advice: send only the latest), a repeat of the last state is dropped, and seq always rises (herdr ignores a seq that
 * does not). Failures are ignored: herdr must never slow pi down.
 */
export class HerdrReporter {
  private seq = 0;
  private last = "";
  private pending: ProgramStatus | undefined;
  private busy: Promise<void> | undefined;
  private readonly pane: string;
  private readonly send: Send;
  private readonly ident: { source: string; agent: string };
  private readonly now: () => number;

  constructor(pane: string, send: Send, ident = { source: "custom:loom-harness", agent: "pi" }, now = () => Date.now()) {
    this.pane = pane;
    this.send = send;
    this.ident = ident;
    this.now = now;
  }

  private nextSeq(): number {
    this.seq = Math.max(this.seq + 1, this.now());
    return this.seq;
  }

  report(s: ProgramStatus): void {
    this.pending = s;
    this.busy ??= this.drain();
  }

  /** Resolves when every queued report has been sent (tests, and release on exit). */
  async idle(): Promise<void> {
    while (this.busy) await this.busy;
  }

  private async drain(): Promise<void> {
    // Yield first: a drain that sent nothing would otherwise finish, and clear busy, before report() stored it.
    await undefined;
    while (this.pending) {
      const s = this.pending;
      this.pending = undefined;
      const h = herdrState(s);
      const key = JSON.stringify(h);
      if (key === this.last) continue;
      this.last = key;
      const params = { pane_id: this.pane, ...this.ident, seq: this.nextSeq() };
      await this.send(h === "release" ? "pane.release_agent" : "pane.report_agent", h === "release" ? params : { ...params, ...h }).catch(() => {});
    }
    this.busy = undefined;
  }
}

/** The send function for a herdr socket, with a short timeout. */
export const herdrSend = (socket: string): Send => (method, params) => herdrCall(method, params, socket, 1000);
