/**
 * Keeping machine leases alive (`loom-pi lease keep`): before a lease on a machine the fleet uses runs out, extend it.
 *
 * Overseers spent about $41 in five days (2026-12-06..10) checking and extending leases by hand, in lease-check crons
 * and turns at a ~500k context. The lab tool is the user's: `leases.list` prints the leases held and `leases.extend`
 * extends one (lib/config.ts). Nothing configured: nothing is done. Only leases already held are extended; a lease is
 * never taken, released, or extended once it has run out (that is a new lease, for a person to decide).
 */

import { type LoomConfig, gpuNames } from "./config.ts";
import { gpuStatus, parseLockName } from "./gpulock.ts";

export interface Lease {
  machine: string;
  /** Epoch ms. */
  expires: number;
}

/** An ISO time; one without a zone is UTC (lab dashboards print naive UTC). NaN when it is not a time. */
export function parseExpiry(s: string): number {
  const t = String(s).trim();
  return Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(t) ? t : `${t}Z`);
}

/**
 * The leases in `out`: a JSON array of {machine, expires}, else one per line, `MACHINE EXPIRES` or what `pattern`
 * (named groups machine and expires) matches. Lines that match nothing, or whose time does not parse, are skipped.
 */
export function parseLeases(out: string, pattern?: string): Lease[] {
  const text = out.trim();
  if (text.startsWith("[")) {
    try {
      return (JSON.parse(text) as any[]).flatMap((l) => (l && typeof l.machine === "string" && Number.isFinite(parseExpiry(String(l.expires))) ? [{ machine: l.machine, expires: parseExpiry(String(l.expires)) }] : []));
    } catch {
      // not JSON after all: read it as lines
    }
  }
  const re = new RegExp(pattern ?? "^\\s*(?<machine>\\S+)\\s+(?<expires>\\d{4}-\\d\\d-\\d\\d[T ][\\d:.]+(?:Z|[+-]\\d\\d:?\\d\\d)?)\\s*$");
  return text.split("\n").flatMap((line) => {
    const g = re.exec(line)?.groups;
    const expires = g?.expires ? parseExpiry(g.expires.replace(" ", "T")) : NaN;
    return g?.machine && Number.isFinite(expires) ? [{ machine: g.machine, expires }] : [];
  });
}

/** Whether a lease's machine is `name`: the same, or ending in it after a separator (rack1-box-02 is box-02), any case. */
export function sameMachine(leaseMachine: string, name: string): boolean {
  const a = leaseMachine.toLowerCase();
  const b = name.toLowerCase();
  return a === b || (a.endsWith(b) && /[^a-z0-9]/.test(a[a.length - b.length - 1] ?? ""));
}

/** The machines a workspace uses: gpuLocks.lockOnly, leases.machines, and every lock name someone holds or waits for. */
export function fleetMachines(cfgs: Array<Pick<LoomConfig, "gpuLocks" | "boxes" | "leases" | "stateDir">>, status = gpuStatus): string[] {
  const out = new Set<string>();
  for (const c of cfgs) {
    for (const m of [...(c.gpuLocks.lockOnly ?? []), ...(c.leases?.machines ?? [])]) out.add(m);
    for (const g of gpuNames(c)) {
      const s = status(c.stateDir, g);
      if (s.holders.length || s.waiters.length) out.add(parseLockName(g).gpu);
    }
  }
  out.delete("local");
  return [...out].sort();
}

export type Shell = (cmd: string) => Promise<{ code: number; stdout: string; stderr: string }>;

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const fmtLeft = (ms: number) => (ms >= 120 * 60_000 ? `${(ms / 3_600_000).toFixed(1)} h` : `${Math.round(ms / 60_000)} min`);

/**
 * One pass: list the leases, extend each one on a fleet machine with less than marginMin left. Returns a line per
 * fleet machine and lease, and which extends were done or failed. `run` and `now` are injected (tests: a fake tool).
 */
export async function keepLeases(o: { leases: LoomConfig["leases"]; fleet: string[]; run: Shell; now?: () => number }): Promise<{ lines: string[]; extended: string[]; failed: string[]; configured: boolean }> {
  const now = o.now ?? Date.now;
  const L = o.leases;
  if (!L.list || !L.extend) return { lines: ["leases: nothing configured (leases.list and leases.extend in loom-distro.json); nothing done"], extended: [], failed: [], configured: false };
  const listed = await o.run(L.list);
  if (listed.code !== 0) return { lines: [`leases: the list command failed (exit ${listed.code}): ${(listed.stderr || listed.stdout).trim().split("\n")[0]?.slice(0, 200) ?? ""}`], extended: [], failed: ["list"], configured: true };
  const leases = parseLeases(listed.stdout, L.listPattern);
  const lines: string[] = [];
  const extended: string[] = [];
  const failed: string[] = [];
  for (const name of o.fleet) {
    const held = leases.filter((l) => sameMachine(l.machine, name));
    if (!held.length) lines.push(`${name}: no lease held (none is taken)`);
    for (const l of held) {
      const left = l.expires - now();
      const tag = l.machine === name ? name : `${name} (${l.machine})`;
      if (left <= 0) lines.push(`${tag}: lease ran out ${fmtLeft(-left)} ago; not extended (that is a new lease)`);
      else if (left > L.marginMin * 60_000) lines.push(`${tag}: ${fmtLeft(left)} left`);
      else {
        const cmd = L.extend.replaceAll("{machine}", sq(l.machine)).replaceAll("{hours}", String(L.extendHours));
        const r = await o.run(cmd);
        if (r.code === 0) {
          extended.push(l.machine);
          lines.push(`${tag}: ${fmtLeft(left)} left, extended by ${L.extendHours} h`);
        } else {
          failed.push(l.machine);
          lines.push(`${tag}: ${fmtLeft(left)} left, EXTEND FAILED (exit ${r.code}): ${(r.stderr || r.stdout).trim().split("\n")[0]?.slice(0, 200) ?? ""}`);
        }
      }
    }
  }
  return { lines, extended, failed, configured: true };
}
