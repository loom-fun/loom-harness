/**
 * GitHub API rate-limit safety & hourly call-budget guard for the DevLab shared poller and dispatcher.
 *
 * Rules:
 *  - Track all REST calls in a rolling 60-minute window against `maxCallsPerHour` (default 1500/hr).
 *  - Detect HTTP 403 / rate-limit errors (primary or secondary) and sleep until `X-RateLimit-Reset + 5s`.
 *  - NEVER mark a DevLab run as failed or INFRA_ERROR on a GitHub API rate limit.
 */

export interface RateLimitCheckResult {
  allowed: boolean;
  usedLastHour: number;
  budgetPerHour: number;
  sleepMs: number;
  reason?: string;
}

export class GithubCallBudget {
  private timestampsMs: number[] = [];
  private resetUntilMs = 0;
  readonly maxCallsPerHour: number;

  constructor(maxCallsPerHour = 1500) {
    this.maxCallsPerHour = Math.max(10, Math.floor(maxCallsPerHour));
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - 3_600_000;
    while (this.timestampsMs.length > 0 && this.timestampsMs[0] < cutoff) {
      this.timestampsMs.shift();
    }
  }

  usedLastHour(nowMs = Date.now()): number {
    this.prune(nowMs);
    return this.timestampsMs.length;
  }

  /** Record `count` REST calls made at `nowMs`. */
  record(count = 1, nowMs = Date.now()): void {
    this.prune(nowMs);
    for (let i = 0; i < count; i++) this.timestampsMs.push(nowMs);
  }

  /** Record a GitHub 403 rate-limit reset epoch (seconds or ms); poller sleeps cleanly until reset + padMs. */
  noteRateLimitReset(resetEpochSecOrMs: number, padMs = 5_000, nowMs = Date.now()): number {
    const resetMs = resetEpochSecOrMs < 1e12 ? resetEpochSecOrMs * 1000 : resetEpochSecOrMs;
    const until = Math.max(nowMs + padMs, resetMs + padMs);
    if (until > this.resetUntilMs) this.resetUntilMs = until;
    return Math.max(0, this.resetUntilMs - nowMs);
  }

  /** Check whether we may issue `needed` REST calls right now, or how long to sleep first. */
  check(needed = 1, nowMs = Date.now()): RateLimitCheckResult {
    this.prune(nowMs);
    if (nowMs < this.resetUntilMs) {
      const sleepMs = this.resetUntilMs - nowMs;
      return {
        allowed: false,
        usedLastHour: this.timestampsMs.length,
        budgetPerHour: this.maxCallsPerHour,
        sleepMs,
        reason: `GitHub API rate limit active; sleeping ${Math.ceil(sleepMs / 1000)}s until reset`,
      };
    }
    if (this.timestampsMs.length + needed > this.maxCallsPerHour) {
      const oldest = this.timestampsMs[0] ?? nowMs;
      const sleepMs = Math.max(1000, oldest + 3_600_000 - nowMs + 1000);
      return {
        allowed: false,
        usedLastHour: this.timestampsMs.length,
        budgetPerHour: this.maxCallsPerHour,
        sleepMs,
        reason: `local hourly GitHub API budget reached (${this.timestampsMs.length}/${this.maxCallsPerHour}); sleeping ${Math.ceil(sleepMs / 1000)}s`,
      };
    }
    return {
      allowed: true,
      usedLastHour: this.timestampsMs.length,
      budgetPerHour: this.maxCallsPerHour,
      sleepMs: 0,
    };
  }
}

/** Detect GitHub 403 primary/secondary rate-limit errors from stderr/stdout text. */
export function isGithubRateLimitError(text: string): boolean {
  const s = String(text || "");
  return /HTTP\s*403.*rate limit/i.test(s)
    || /API rate limit exceeded/i.test(s)
    || /secondary rate limit/i.test(s)
    || /X-RateLimit-Remaining:\s*0/i.test(s);
}

/** Parse X-RateLimit-Reset (epoch seconds) from response headers or `gh api rate_limit` JSON. */
export function parseRateLimitResetSec(textOrJson: string): number | null {
  const s = String(textOrJson || "");
  const mHdr = s.match(/x-ratelimit-reset:\s*(\d{9,12})/i);
  if (mHdr) return Number.parseInt(mHdr[1], 10);
  try {
    const obj = JSON.parse(s);
    const r = obj?.resources?.core?.reset ?? obj?.core?.reset ?? obj?.reset;
    if (typeof r === "number" && r > 1_600_000_000) return r;
  } catch {}
  return null;
}
