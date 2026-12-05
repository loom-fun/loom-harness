/**
 * A gate on the agent's own LLM requests.
 *
 * While a background GPU job runs, a local agent that keeps generating would
 * contend with the measurement and spoil its numbers. The gate holds the agent's
 * next provider request until every holder has released it, so the agent is
 * simply stalled instead of multitasking itself into a bad benchmark.
 */

export class AgentGate {
  private holders = new Map<string, string>();
  private waiters = new Set<() => void>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  close(id: string, reason: string): void {
    this.holders.set(id, reason);
  }

  open(id: string): void {
    this.holders.delete(id);
    if (this.holders.size === 0) for (const w of [...this.waiters]) w();
  }

  openAll(): void {
    this.holders.clear();
    for (const w of [...this.waiters]) w();
  }

  get closed(): boolean {
    return this.holders.size > 0;
  }

  reasons(): string[] {
    return [...this.holders.values()];
  }

  /** Resolves when the gate is open, the signal aborts, or `maxMs` passes. Returns how long it waited. */
  async wait(signal?: AbortSignal, maxMs = 4 * 3600_000): Promise<{ heldMs: number; timedOut: boolean }> {
    const start = this.now();
    if (!this.closed) return { heldMs: 0, timedOut: false };
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = (timedOut: boolean) => {
        this.waiters.delete(check);
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve({ heldMs: this.now() - start, timedOut });
      };
      const check = () => {
        if (!this.closed) done(false);
      };
      const onAbort = () => done(false);
      this.waiters.add(check);
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => done(true), maxMs);
      timer.unref();
    });
  }
}
