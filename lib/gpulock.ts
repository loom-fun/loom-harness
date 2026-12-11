/**
 * One lock per GPU that every GPU user takes (docs/redesign-2026-11-25.md F8). On 2026-11-24 Neon's jobs and the Fable
 * runs fought over the local GPU: box holds bound only the trial runner, the CPU lock only builds, the busy preflight
 * only trials. This is the one lock all of them take.
 *
 * Per GPU (`local`, or a box name), under <stateDir>/gpu/<name>/: holder files (holders/<id>.json) and waiter files
 * (waiters/<id>.json), changed only under a short mutex (mutex: created with wx). A holder or waiter whose process died
 * (same host) is cleared. Waiters are served by priority (trial > quality > replay > other), then first come; a waiter
 * that has waited longer than maxWaitMin (gpuLocks.maxWaitMin, default 20; 0: off) goes ahead of every waiter that has
 * not, oldest first, so trials back to back cannot starve quality work (the trial runner releases the lock after each
 * trial and queues again for the next, behind it). A timing
 * holder is exclusive; non-timing work shares the GPU with other non-timing work only when `share` is on (default off).
 * Every acquire, release and clear is a line in <stateDir>/gpu-locks.log with how long it waited and held, which also
 * feeds GPU-time accounting.
 *
 * Devices (boxes[].devices, e.g. dualrig's igpu and r9700): a request may name the devices it uses (`devices`, or a lock
 * name GPU:DEV such as dualrig:igpu); absent, it takes the whole GPU. All of a box's requests share one queue, and a
 * request goes when no holder and no waiter ahead of it uses one of its devices: work on igpu and r9700 runs side by
 * side, a whole-box request (both, a trial runner, a box job) waits for both and is never overtaken by later
 * single-device work. Taking all devices in one step under the mutex is deadlock-free (no hold-and-wait); dualrig logged
 * 264 h of lock wait against 72 h of hold behind one coarse lock (neon C3).
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { lockRootFor } from "./lockroot.ts";

// Priority order for both local and remote GPUs (rig3): release > trial > quality > replay > other.
export const PRIORITIES = ["release", "trial", "quality", "replay", "other"] as const;
export type Priority = (typeof PRIORITIES)[number];

export interface GpuRequest {
  who: string;
  purpose: string;
  priority: Priority;
  /** A measurement whose numbers other GPU work would distort: never shares the GPU. */
  timing: boolean;
  etaMin?: number;
  /** The process whose life the lock follows (default: this one). */
  pid?: number;
  /** The workspace asking (lib/lockroot.ts workspaceTag), shown in status when workspaces share the GPU. */
  ws?: string;
  /** gpuShare: among waiters of the same priority, a wait counts x this weight (default 1). */
  weight?: number;
  /** Detached remote worker lock: survives local launcher process exit until explicitly released or expiresAt passes. */
  detached?: boolean;
  /** Hard expiration ISO timestamp for a detached lock (e.g. batch stopAt + grace). */
  expiresAt?: string;
  /** The box's devices it uses (boxes[].devices); absent: the whole GPU. */
  devices?: string[];
  /** A short job (boxRun.shortS): ahead of longer ones of its priority, until they age (maxWaitMin). */
  short?: boolean;
  /** Background fill (lib/boxfill.ts): behind every other waiter, whatever its priority or age. */
  fill?: boolean;
}

export interface GpuHolder extends Required<Omit<GpuRequest, "etaMin" | "ws" | "weight" | "detached" | "expiresAt" | "devices" | "short" | "fill">> {
  devices?: string[];
  short?: boolean;
  fill?: boolean;
  ws?: string;
  weight?: number;
  detached?: boolean;
  expiresAt?: string;
  id: string;
  host: string;
  since: string;
  etaMin?: number;
}

/** A lock name, GPU or GPU:DEV[+DEV]: the GPU (its queue) and the devices it names (none: the whole GPU). */
export function parseLockName(name: string): { gpu: string; devices?: string[] } {
  const i = name.indexOf(":");
  if (i < 0) return { gpu: name };
  const devices = [...new Set(name.slice(i + 1).split("+").filter(Boolean))].sort();
  return { gpu: name.slice(0, i), ...(devices.length ? { devices } : {}) };
}

/** Two requests' devices overlap (absent: the whole GPU, which overlaps everything). */
export const overlaps = (a?: string[], b?: string[]) => !a?.length || !b?.length || a.some((d) => b.includes(d));
const devTag = (h: { devices?: string[] }) => (h.devices?.length ? `@${h.devices.join("+")} ` : "");

/** The per-lane cap on queued requests (boxRun.maxQueuedPerLane): refused at once, not queued. */
export class QueueFullError extends Error {}

// Under the lock root shared by the workspaces on this machine (lib/lockroot.ts; default: this state directory).
const dir = (stateDir: string, gpu: string) => path.join(lockRootFor(stateDir), "gpu", parseLockName(gpu).gpu);
const sub = (stateDir: string, gpu: string, kind: "holders" | "waiters") => path.join(dir(stateDir, gpu), kind);

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readAll(d: string): GpuHolder[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(d).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const out: GpuHolder[] = [];
  for (const n of names) {
    try {
      out.push(JSON.parse(fs.readFileSync(path.join(d, n), "utf-8")));
    } catch {
      // a file being written or removed: skip it this time
    }
  }
  return out;
}

function log(stateDir: string, rec: Record<string, unknown>): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(path.join(stateDir, "gpu-locks.log"), `${JSON.stringify({ ts: new Date().toISOString(), ...rec })}\n`);
}

const rank = (p: Priority) => PRIORITIES.indexOf(p);
// Same priority: the longer weighted wait first (gpuShare; equal weights: first come, first served).
const order = (a: GpuHolder, b: GpuHolder, now = Date.now()) => {
  const w = (h: GpuHolder) => (now - Date.parse(h.since)) * (h.weight ?? 1);
  return rank(a.priority) - rank(b.priority) || Number(!!b.short) - Number(!!a.short) || w(b) - w(a) || Date.parse(a.since) - Date.parse(b.since) || a.id.localeCompare(b.id);
};
/** How long a waiter may wait before it goes ahead of higher priorities (gpuLocks.maxWaitMin). */
export const DEFAULT_MAX_WAIT_MIN = 20;
const aged = (w: GpuHolder, now: number, maxWaitMin: number) => maxWaitMin > 0 && now - Date.parse(w.since) > maxWaitMin * 60_000;
const mine = (h: GpuHolder) => h.host === os.hostname();

/** The queue's order: release ALWAYS first (FIFO within release), fill jobs last, then aged waiters, then priority & arrival. */
const waiterOrder = (now: number, maxWaitMin: number) => (a: GpuHolder, b: GpuHolder) => {
  const ar = a.priority === "release";
  const br = b.priority === "release";
  if (ar !== br) return ar ? -1 : 1;
  if (ar && br) return Date.parse(a.since) - Date.parse(b.since) || a.id.localeCompare(b.id);
  if (!!a.fill !== !!b.fill) return a.fill ? 1 : -1;
  const aa = aged(a, now, maxWaitMin);
  const bb = aged(b, now, maxWaitMin);
  if (aa !== bb) return aa ? -1 : 1;
  return aa ? Date.parse(a.since) - Date.parse(b.since) || a.id.localeCompare(b.id) : order(a, b, now);
};

/** Run fn holding the GPU's mutex (a few file operations; a mutex left by a dead process is broken after 10 s). */
function withMutex<T>(stateDir: string, gpu: string, fn: () => T): T {
  const d = dir(stateDir, gpu);
  fs.mkdirSync(path.join(d, "holders"), { recursive: true });
  fs.mkdirSync(path.join(d, "waiters"), { recursive: true });
  const m = path.join(d, "mutex");
  const t0 = Date.now();
  for (;;) {
    try {
      fs.writeFileSync(m, String(process.pid), { flag: "wx" });
      break;
    } catch {
      let stale = false;
      try {
        const pid = Number(fs.readFileSync(m, "utf-8"));
        stale = !alive(pid) || Date.now() - fs.statSync(m).mtimeMs > 10_000;
      } catch {
        // removed meanwhile
      }
      if (stale) fs.rmSync(m, { force: true });
      if (Date.now() - t0 > 30_000) throw new Error(`gpu lock ${gpu}: mutex busy for 30 s`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(m, { force: true });
  }
}

/** Remove holders and waiters whose process died (on this host). Detached remote holders expire only at expiresAt. */
function clearDead(stateDir: string, gpu: string): void {
  const now = Date.now();
  for (const kind of ["holders", "waiters"] as const) {
    for (const h of readAll(sub(stateDir, gpu, kind))) {
      if (h.detached) {
        const exp = h.expiresAt ? Date.parse(h.expiresAt) : NaN;
        if (Number.isFinite(exp) && now > exp) {
          fs.rmSync(path.join(sub(stateDir, gpu, kind), `${h.id}.json`), { force: true });
          if (kind === "holders") log(stateDir, { gpu, event: "clear", id: h.id, who: h.who, purpose: h.purpose, heldS: Math.round((now - Date.parse(h.since)) / 1000), why: `detached lock expired at ${h.expiresAt}` });
        }
        continue;
      }
      if (mine(h) && !alive(h.pid)) {
        fs.rmSync(path.join(sub(stateDir, gpu, kind), `${h.id}.json`), { force: true });
        if (kind === "holders") log(stateDir, { gpu, event: "clear", id: h.id, who: h.who, purpose: h.purpose, heldS: Math.round((now - Date.parse(h.since)) / 1000), why: `holder pid ${h.pid} died` });
      }
    }
  }
}

/**
 * A box hold (lib/box.ts holdBox: an A/A, a P0.1 run, a box job), kept for compatibility: to every lock user it is a
 * holder of that GPU with priority quality, exclusive. It is released only the old way (removing hold.json, or its
 * process ending), never through release().
 */
export const BOX_HOLD = "box-hold";
function boxHoldHolder(stateDir: string, gpu: string): GpuHolder | undefined {
  try {
    const h = JSON.parse(fs.readFileSync(path.join(lockRootFor(stateDir), "box", gpu, "hold.json"), "utf-8"));
    if (!alive(h.pid)) return undefined;
    return { id: BOX_HOLD, who: "box hold", purpose: String(h.reason ?? "held"), priority: "quality", timing: true, pid: h.pid, host: os.hostname(), since: h.since ?? new Date().toISOString() };
  } catch {
    return undefined;
  }
}

/** A GPU's holders and queue; for a name GPU:DEV, only those that use DEV (or the whole GPU). */
export function gpuStatus(stateDir: string, name: string, maxWaitMin = DEFAULT_MAX_WAIT_MIN, now = Date.now()): { holders: GpuHolder[]; waiters: GpuHolder[] } {
  const { gpu, devices } = parseLockName(name);
  const mineDev = (h: GpuHolder) => overlaps(h.devices, devices);
  const live = (h: GpuHolder) => (h.detached ? (!h.expiresAt || now <= Date.parse(h.expiresAt)) : (!mine(h) || alive(h.pid)));
  const hold = boxHoldHolder(stateDir, gpu);
  // Each lane has its own box (2026-12-03), so there is no cross-lane alternation — pure strict priority (release > trial > quality > replay > other).
  return {
    holders: [...(hold ? [hold] : []), ...readAll(sub(stateDir, gpu, "holders")).filter(live)].filter(mineDev).sort(order),
    waiters: readAll(sub(stateDir, gpu, "waiters")).filter(live).filter(mineDev).sort(waiterOrder(now, maxWaitMin)),
  };
}

/** A shell command that runs `cmd` holding `gpu`'s lock (loom-pi gpu run), for job_start gpu with gpuLocks.enabled. */
export function gpuRunCommand(harnessRoot: string, gpu: string, opts: { purpose: string; who: string; priority?: Priority; timing?: boolean }, cmd: string): string {
  const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return [
    "node --disable-warning=ExperimentalWarning",
    sq(path.join(harnessRoot, "scripts", "launch.mjs")),
    "gpu run", sq(gpu), "--purpose", sq(opts.purpose), "--who", sq(opts.who), "--priority", opts.priority ?? "other", ...(opts.timing ? ["--timing"] : []),
    "--", sq(cmd),
  ].join(" ");
}

export type TryResult = { ok: true; id: string } | { ok: false; id: string; why: string; position: number };

/**
 * One attempt: join the queue (or keep the place `id` already has) and take the lock if this request is at the head of
 * the queue and compatible with the holders. Not taken: the place is kept; call again, or release(id) to leave.
 */
/**
 * A GPU that must refuse some work (gpuLocks.refuse in loom-distro.json): a request whose who, purpose and command match
 * `match` is refused on `gpu` when it also matches `deny`, or does not match `allow` (e.g. a model too large for a
 * laptop's memory, allowed only for microbenchmarks). Patterns are case-insensitive regexes.
 */
export interface GpuRefusal {
  gpu: string;
  match: string;
  allow?: string;
  deny?: string;
  why: string;
}

const refusals = new Map<string, GpuRefusal[]>();

/** The refusals of the workspace with this state directory (resolveConfig registers gpuLocks.refuse). */
export function registerGpuRefusals(stateDir: string, rules: GpuRefusal[] | undefined): void {
  refusals.set(path.resolve(stateDir), rules ?? []);
}

/** Throw if a refusal of this workspace (registerGpuRefusals) covers the request on `gpu`. */
export function assertGpuAllowed(stateDir: string, gpu: string, who: string, purpose: string, cmdText = ""): void {
  const hay = `${who} ${purpose} ${cmdText}`;
  for (const r of refusals.get(path.resolve(stateDir)) ?? []) {
    if (r.gpu !== gpu || !new RegExp(r.match, "i").test(hay)) continue;
    const denied = r.deny ? new RegExp(r.deny, "i").test(hay) : false;
    const allowed = r.allow ? new RegExp(r.allow, "i").test(hay) : false;
    if (denied || !allowed) {
      throw new Error(`GPU_REFUSED: ${gpu}: ${r.why} (gpuLocks.refuse; got who="${who}", purpose="${purpose.slice(0, 80)}")`);
    }
  }
}

export function tryAcquire(stateDir: string, name: string, req: GpuRequest, opts: { id?: string; share?: boolean; maxWaitMin?: number; maxQueuedPerLane?: number } = {}): TryResult {
  const parsed = parseLockName(name);
  const gpu = parsed.gpu;
  const devices = req.devices?.length ? [...new Set(req.devices)].sort() : parsed.devices;
  assertGpuAllowed(stateDir, gpu, req.who, req.purpose);
  return withMutex(stateDir, gpu, () => {
    clearDead(stateDir, gpu);
    const id = opts.id ?? `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
    const wfile = path.join(sub(stateDir, gpu, "waiters"), `${id}.json`);
    let me: GpuHolder;
    try {
      me = JSON.parse(fs.readFileSync(wfile, "utf-8"));
    } catch {
      me = { id, who: req.who, purpose: req.purpose, priority: req.priority, timing: req.timing, pid: req.pid ?? process.pid, host: os.hostname(), since: new Date().toISOString(), ...(req.etaMin !== undefined ? { etaMin: req.etaMin } : {}), ...(req.ws ? { ws: req.ws } : {}), ...(req.weight && req.weight !== 1 ? { weight: req.weight } : {}), ...(req.detached ? { detached: true } : {}), ...(req.expiresAt ? { expiresAt: req.expiresAt } : {}), ...(devices ? { devices } : {}), ...(req.short ? { short: true } : {}), ...(req.fill ? { fill: true } : {}) };
      // boxRun.maxQueuedPerLane: one lane cannot fill a box's queue (one lane once queued 10+ long sweeps).
      const cap = opts.maxQueuedPerLane ?? 0;
      if (cap > 0) {
        const mineQueued = gpuStatus(stateDir, gpu).waiters.filter((w) => w.who === me.who && overlaps(w.devices, devices));
        if (mineQueued.length >= cap) throw new QueueFullError(`${me.who} already has ${mineQueued.length} job(s) queued for ${name} (boxRun.maxQueuedPerLane ${cap}): ${mineQueued.map((w) => w.purpose.slice(0, 40)).join("; ")}`);
      }
      fs.writeFileSync(wfile, JSON.stringify(me));
    }
    const { holders: allHolders, waiters } = gpuStatus(stateDir, gpu, opts.maxWaitMin ?? DEFAULT_MAX_WAIT_MIN);
    const position = waiters.findIndex((w) => w.id === id);
    // Ahead of it: earlier waiters that use one of its devices (all of them on a GPU without devices).
    const ahead = waiters.slice(0, Math.max(0, position)).filter((w) => overlaps(w.devices, me.devices));
    if (ahead.length) return { ok: false, id, why: `queued behind ${devTag(ahead[0])}${ahead[0].who} (${ahead[0].priority}: ${ahead[0].purpose})${aged(ahead[0], Date.now(), opts.maxWaitMin ?? DEFAULT_MAX_WAIT_MIN) ? `, waiting since ${ahead[0].since.slice(11, 16)} UTC: it goes first` : ""}`, position };
    const holders = allHolders.filter((h) => overlaps(h.devices, me.devices));
    const compatible = !holders.length || (!!opts.share && !me.timing && holders.every((h) => !h.timing));
    if (!compatible) {
      const h = holders[0];
      return { ok: false, id, why: `held by ${devTag(h)}${h.who} (${h.priority}${h.timing ? ", timing" : ""}: ${h.purpose}) since ${h.since.slice(11, 16)} UTC${h.etaMin !== undefined ? `, ETA ${h.etaMin} min` : ""}`, position: 0 };
    }
    fs.rmSync(wfile, { force: true });
    const held = { ...me, since: new Date().toISOString() };
    fs.writeFileSync(path.join(sub(stateDir, gpu, "holders"), `${id}.json`), JSON.stringify(held));
    log(stateDir, { gpu, event: "acquire", id, who: me.who, purpose: me.purpose, priority: me.priority, timing: me.timing, ...(me.devices ? { devices: me.devices } : {}), waitedS: Math.round((Date.now() - Date.parse(me.since)) / 1000) });
    return { ok: true, id };
  });
}

/**
 * Turn a held lock into a detached one (loom-pi gpu acquire, lock --hold-min): it outlives the process that took it
 * until release or `expiresAt`. A lock-only machine (gpuLocks.lockOnly) has no runner whose life it could follow.
 */
export function detachHolder(stateDir: string, name: string, id: string, expiresAt: string): string {
  const gpu = parseLockName(name).gpu;
  return withMutex(stateDir, gpu, () => {
    const f = path.join(sub(stateDir, gpu, "holders"), `${id}.json`);
    const h = JSON.parse(fs.readFileSync(f, "utf-8"));
    fs.writeFileSync(f, JSON.stringify({ ...h, detached: true, expiresAt }));
    return expiresAt;
  });
}

/** Give up the lock, or the place in the queue. */
export function release(stateDir: string, name: string, id: string): boolean {
  const gpu = parseLockName(name).gpu;
  return withMutex(stateDir, gpu, () => {
    const hfile = path.join(sub(stateDir, gpu, "holders"), `${id}.json`);
    let held: GpuHolder | undefined;
    try {
      held = JSON.parse(fs.readFileSync(hfile, "utf-8"));
    } catch {
      // not a holder
    }
    fs.rmSync(hfile, { force: true });
    const wfile = path.join(sub(stateDir, gpu, "waiters"), `${id}.json`);
    const waiting = fs.existsSync(wfile);
    fs.rmSync(wfile, { force: true });
    if (held) log(stateDir, { gpu, event: "release", id, who: held.who, purpose: held.purpose, priority: held.priority, timing: held.timing, ...(held.devices ? { devices: held.devices } : {}), heldS: Math.round((Date.now() - Date.parse(held.since)) / 1000) });
    return !!held || waiting;
  });
}

/** Wait in the queue until the lock is taken (or timeoutMs passes: the place is given up and an error thrown). */
/**
 * A lock this process (or its parent) holds, from LOOM_GPU_LOCK_HELD ("gpu=id,gpu=id"), if its holder record still
 * exists: a command run under a held lock that asks for the same GPU (the finish's gates-full wraps itself in
 * loom-pi gpu run) takes it as its own instead of waiting behind its parent forever (local GPU deadlock 01:45-02:30).
 */
export function inheritedLock(stateDir: string, name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const gpu = parseLockName(name).gpu;
  for (const part of (env.LOOM_GPU_LOCK_HELD ?? "").split(",")) {
    const [g, id] = part.split("=");
    if (g === gpu && id && fs.existsSync(path.join(sub(stateDir, gpu, "holders"), `${id}.json`))) return id;
  }
  return undefined;
}

export const setHeld = (name: string, id: string | undefined) => {
  const gpu = parseLockName(name).gpu;
  const rest = (process.env.LOOM_GPU_LOCK_HELD ?? "").split(",").filter((x) => x && !x.startsWith(`${gpu}=`));
  const next = id ? [...rest, `${gpu}=${id}`] : rest;
  if (next.length) process.env.LOOM_GPU_LOCK_HELD = next.join(",");
  else delete process.env.LOOM_GPU_LOCK_HELD;
};

export async function acquire(stateDir: string, gpu: string, req: GpuRequest, opts: { share?: boolean; maxWaitMin?: number; maxQueuedPerLane?: number; sleep?: (ms: number) => Promise<void>; pollMs?: number; timeoutMs?: number; onWait?: (why: string, position: number) => void } = {}): Promise<{ id: string; release: () => boolean }> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const inherited = inheritedLock(stateDir, gpu);
  if (inherited) return { id: inherited, release: () => false };
  const t0 = Date.now();
  let id: string | undefined;
  let lastWhy = "";
  for (;;) {
    const r = tryAcquire(stateDir, gpu, req, { id, share: opts.share, maxWaitMin: opts.maxWaitMin, ...(id ? {} : { maxQueuedPerLane: opts.maxQueuedPerLane }) });
    id = r.id;
    if (r.ok) {
      // Children of this process inherit the lock (LOOM_GPU_LOCK_HELD) instead of queueing behind it.
      setHeld(gpu, r.id);
      return {
        id,
        release: () => {
          setHeld(gpu, undefined);
          return release(stateDir, gpu, r.id);
        },
      };
    }
    if (r.why !== lastWhy) opts.onWait?.(r.why, r.position);
    lastWhy = r.why;
    if (opts.timeoutMs !== undefined && Date.now() - t0 > opts.timeoutMs) {
      release(stateDir, gpu, id);
      throw new Error(`gpu ${gpu}: not acquired after ${Math.round((Date.now() - t0) / 1000)} s: ${r.why}`);
    }
    await sleep(opts.pollMs ?? 2000);
  }
}

/**
 * Status lines: each GPU's holders and queue. A GPU with devices (devicesOf, from boxes[].devices) gets a line per
 * device: what holds or waits for it, whole-box requests on every device's line.
 */
export function formatGpuLocks(stateDir: string, gpus: string[], now = Date.now(), devicesOf: (gpu: string) => string[] | undefined = () => undefined): string[] {
  const age = (iso: string) => `${Math.max(0, Math.round((now - Date.parse(iso)) / 60_000))} min`;
  const fmt = (h: GpuHolder) => `${devTag(h)}${h.ws ? `[${h.ws}] ` : ""}${h.who} (${h.priority}${h.timing ? ", timing" : ""}${h.short ? ", short" : ""}: ${h.purpose.slice(0, 60)}; ${age(h.since)}${h.etaMin !== undefined ? `, ETA ${h.etaMin} min` : ""})`;
  const line = (indent: string, label: string, s: { holders: GpuHolder[]; waiters: GpuHolder[] }) => `${indent}${label}: ${s.holders.length ? `held by ${s.holders.map(fmt).join(" + ")}` : "free"}${s.waiters.length ? `; queue: ${s.waiters.map(fmt).join(", ")}` : ""}`;
  return gpus.flatMap((g) => {
    const devs = parseLockName(g).devices ? undefined : devicesOf(g);
    if (!devs?.length) return [line("  ", g, gpuStatus(stateDir, g, DEFAULT_MAX_WAIT_MIN, now))];
    const all = gpuStatus(stateDir, g, DEFAULT_MAX_WAIT_MIN, now);
    return [`  ${g}: ${all.holders.length ? `${all.holders.length} holder(s)` : "free"}${all.waiters.length ? `, ${all.waiters.length} queued` : ""}`, ...devs.map((d) => line("    ", `${g}:${d}`, gpuStatus(stateDir, `${g}:${d}`, DEFAULT_MAX_WAIT_MIN, now)))];
  });
}

/**
 * A waiter that has waited longer than maxWaitMin for this GPU (aged ahead of every priority), other than `except`: a
 * holder that keeps the GPU across tasks (a trial runner) must let it go before its next task, or aging never takes
 * effect (qwen35 2026-11-26: runner-rig3 held rig3 from 09:25 through t35, t37, ... while auto-main aged at 09:50).
 */
export function agedWaiter(stateDir: string, gpu: string, maxWaitMin = DEFAULT_MAX_WAIT_MIN, now = Date.now(), except?: string): GpuHolder | undefined {
  return gpuStatus(stateDir, gpu, maxWaitMin, now).waiters.find((w) => w.id !== except && aged(w, now, maxWaitMin));
}
