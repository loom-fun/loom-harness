// Fair placement over the trial runners (one per machine): an idle runner stays up for trial.runnerLingerMin instead
// of exiting on an empty queue, so a box pays its preflight once, and when several idle runners see a queued trial the
// one idle longest takes it. Before this, every submission started all runners at once and the box with the slowest
// preflight (rig3, ~40 s) always found the queue empty and exited: rig3 ran no trial for 6 h (2026-11-25).
import * as fs from "node:fs";
import * as path from "node:path";
import { type LoomConfig, readConfigRaw } from "./config.ts";

/** A runner's marker: idle since `idleSince`, refreshed at every poll (`seen`). */
export interface IdleMark {
  name: string;
  pid: number;
  idleSince: number;
  seen: number;
}

/** A marker not refreshed for this long belongs to a runner that is not polling (waiting for its GPU or box, or gone). */
export const FRESH_MS = 15_000;

const dir = (stateDir: string) => path.join(stateDir, "runners");
const file = (stateDir: string, name: string) => path.join(dir(stateDir), `${name}.json`);

export function markIdle(stateDir: string, name: string, idleSince: number, now = Date.now(), pid = process.pid): void {
  fs.mkdirSync(dir(stateDir), { recursive: true });
  const tmp = `${file(stateDir, name)}.${pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ name, pid, idleSince, seen: now } satisfies IdleMark));
  fs.renameSync(tmp, file(stateDir, name));
}

export function clearIdle(stateDir: string, name: string): void {
  fs.rmSync(file(stateDir, name), { force: true });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function idlePeers(stateDir: string, now = Date.now(), isAlive: (pid: number) => boolean = alive): IdleMark[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir(stateDir)).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  return names.flatMap((f) => {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir(stateDir), f), "utf-8")) as IdleMark;
      return now - m.seen <= FRESH_MS && isAlive(m.pid) ? [m] : [];
    } catch {
      return [];
    }
  });
}

/** The idle runner that should take the next trial: idle longest, ties by name. Undefined when none is polling. */
export function whoTakes(peers: IdleMark[]): string | undefined {
  return [...peers].sort((a, b) => a.idleSince - b.idleSince || a.name.localeCompare(b.name))[0]?.name;
}

/** Whether `name` leaves the queued trial to another idle runner this poll (only to one that may run it). */
export function shouldYield(stateDir: string, name: string, now = Date.now(), isAlive?: (pid: number) => boolean, canRun: (runner: string) => boolean = () => true): boolean {
  const first = whoTakes(idlePeers(stateDir, now, isAlive).filter((m) => m.name === name || canRun(m.name)));
  return first !== undefined && first !== name;
}

/** Fresh enabled/disabled box names from `<workspace>/loom-distro.json` when present on disk, falling back to `cfg.boxes`. */
export function freshBoxStates(cfg: LoomConfig): { enabled: string[]; disabled: string[] } {
  const file = path.join(cfg.workspace, "loom-distro.json");
  if (fs.existsSync(file)) {
    try {
      const raw = readConfigRaw(file); // with its extends chain
      const targetPlatform: string | undefined =
        typeof raw?.trial?.targetPlatform === "string" ? raw.trial.targetPlatform : cfg.trial.targetPlatform;
      if (Array.isArray(raw?.boxes)) {
        const disk = new Map<string, { enabled: boolean; platform?: string }>();
        for (const b of raw.boxes) if (b?.name) disk.set(String(b.name), { enabled: b.enabled !== false, platform: b.platform });
        const allNames = new Set<string>([...cfg.boxes.map((b) => b.name), ...disk.keys()]);
        const enabled: string[] = [];
        const disabled: string[] = [];
        for (const name of allNames) {
          const cb = cfg.boxes.find((b) => b.name === name);
          const db = disk.get(name);
          const cfgEnabled = cb?.enabled ?? true;
          const diskEnabled = db ? db.enabled : cfgEnabled;
          const plat = db?.platform ?? cb?.platform ?? "linux";
          const platOk = !targetPlatform || plat === targetPlatform;
          if (cfgEnabled && diskEnabled && platOk) enabled.push(name);
          else disabled.push(name);
        }
        return { enabled, disabled };
      }
    } catch {
      // fall through to cfg.boxes
    }
  }
  const tp = cfg.trial.targetPlatform;
  const ok = (b: { enabled: boolean; platform?: string }) => b.enabled && (!tp || (b.platform ?? "linux") === tp);
  return {
    enabled: cfg.boxes.filter(ok).map((b) => b.name),
    disabled: cfg.boxes.filter((b) => !ok(b)).map((b) => b.name),
  };
}

/**
 * Whether `local` is allowed to run timed trials/guards (perf, perfFocus, guards, confirm, profile).
 * Re-reads `trial.localTimed` from `<workspace>/loom-distro.json` when present; returns false when `localTimed === false`
 * and at least one enabled quiet box exists (laptop = timing-free stages only; boxes run all timed stages).
 */
export function localTimedAllowed(cfg: LoomConfig): boolean {
  const { enabled } = freshBoxStates(cfg);
  if (!enabled.length) return true;
  const file = path.join(cfg.workspace, "loom-distro.json");
  if (fs.existsSync(file)) {
    try {
      const raw = readConfigRaw(file); // with its extends chain
      if (raw?.trial?.localTimed === false) return false;
      if (raw?.trial?.localTimed === true) return true;
    } catch {
      // fall through to cfg.trial.localTimed
    }
  }
  return cfg.trial.localTimed !== false;
}

/**
 * Strip a disabled box preference (e.g. `box: "rig2"` when `rig2` has `enabled: false`, or `box: "local"` when
 * `trial.localTimed === false`) so trials still place cleanly on an enabled timed machine instead of stranding in queue.
 */
export function stripDisabledBox<T extends { box?: string; pinBox?: boolean }>(cfg: LoomConfig, input: T): { input: T; strippedBox?: string } {
  if (!input.box) return { input };
  if (input.box === "local") {
    if (localTimedAllowed(cfg)) return { input };
    const { box: dropped, pinBox: _pin, ...rest } = input;
    return { input: rest as T, strippedBox: dropped };
  }
  const { disabled } = freshBoxStates(cfg);
  if (!disabled.includes(input.box)) return { input };
  const { box: dropped, pinBox: _pin, ...rest } = input;
  return { input: rest as T, strippedBox: dropped };
}

/** True when a trial proves a correctness fix / within-noise equivalence and must never run on noisy local GPU. */
export function requiresQuietBox(input: { fix?: boolean; perfExemptReason?: string }): boolean {
  return Boolean(input.fix || (typeof input.perfExemptReason === "string" && input.perfExemptReason.trim()));
}

/** The machines that may run a trial: its own box (loom_try box), else trial.focusBoxes for its focus; undefined: any. */
export function allowedBoxes(cfg: LoomConfig, input: { box?: string; focus?: string; fix?: boolean; perfExemptReason?: string }): string[] | undefined {
  const { enabled: enabledBoxes, disabled } = freshBoxStates(cfg);
  const localOk = localTimedAllowed(cfg);
  const enabledMachines = [...(localOk ? ["local"] : []), ...enabledBoxes];
  const reqBox =
    input.box && (disabled.includes(input.box) || (input.box === "local" && !localOk))
      ? undefined
      : input.box;
  if ((requiresQuietBox(input) || !localOk) && enabledBoxes.length) {
    if (reqBox && enabledBoxes.includes(reqBox)) return [reqBox];
    const fb = input.focus ? cfg.trial.focusBoxes?.[input.focus]?.filter((m) => m !== "local" && enabledBoxes.includes(m)) : undefined;
    return fb?.length ? fb : enabledBoxes;
  }
  if (reqBox) return [reqBox];
  const fb = input.focus ? cfg.trial.focusBoxes?.[input.focus]?.filter((m) => enabledMachines.includes(m)) : undefined;
  return fb?.length ? fb : undefined;
}

/** Whether the runner of `machine` ("local" or a box name) may take this trial. */
export function eligible(cfg: LoomConfig, input: { box?: string; pinBox?: boolean; focus?: string; fix?: boolean; perfExemptReason?: string }, machine: string): boolean {
  const { enabled: enabledBoxes, disabled } = freshBoxStates(cfg);
  const localOk = localTimedAllowed(cfg);
  if (machine === "local" && !localOk) return false;
  if (machine !== "local" && !enabledBoxes.includes(machine)) return false;
  if (requiresQuietBox(input) && enabledBoxes.length && machine === "local") return false;
  const reqBox = input.box && (disabled.includes(input.box) || (input.box === "local" && !localOk)) ? undefined : input.box;
  if (cfg.trial.softBoxPreference && reqBox && !input.pinBox) {
    const fb = input.focus ? cfg.trial.focusBoxes?.[input.focus]?.filter((m) => (m === "local" && localOk) || enabledBoxes.includes(m)) : undefined;
    return !fb?.length || fb.includes(machine);
  }
  const allowed = allowedBoxes(cfg, { ...input, box: reqBox });
  return !allowed || allowed.includes(machine);
}

/**
 * Whether `machine` may run a spread stage task:
 * - timing-free `gate` correctness tasks MAY run on `local` even when `trial.localTimed === false`;
 * - timed `guard` tasks obey full `eligible()` (so `local` never runs timed guards when `trial.localTimed === false`).
 */
export function acceptSpreadTask(cfg: LoomConfig, task: { kind: "gate" | "guard"; owner?: string; focus?: string; box?: string }, machine: string): boolean {
  if (task.owner === machine) return false;
  if (task.kind === "gate") {
    if (machine === "local") return true;
    return freshBoxStates(cfg).enabled.includes(machine);
  }
  return eligible(cfg, { focus: task.focus, box: task.box }, machine);
}

/** Why a trial cannot be placed (an unknown or disabled box, or one its focus excludes), or undefined. */
export function placementError(cfg: LoomConfig, input: { box?: string; focus?: string }): string | undefined {
  const { enabled: enabledBoxes } = freshBoxStates(cfg);
  const machines = [...(localTimedAllowed(cfg) ? ["local"] : []), ...enabledBoxes];
  const fb = input.focus ? cfg.trial.focusBoxes?.[input.focus] : undefined;
  if (input.box && !machines.includes(input.box)) return `Unknown box ${input.box}: use one of ${machines.join(", ")}. Nothing was started.`;
  if (input.box && fb?.length && !fb.includes(input.box)) return `Focus ${input.focus} runs only on ${fb.join(", ")} (trial.focusBoxes), not ${input.box}. Nothing was started.`;
  if (fb?.length && !fb.some((m) => machines.includes(m))) return `Focus ${input.focus} runs only on ${fb.join(", ")} (trial.focusBoxes), and none of them is an enabled box. Nothing was started.`;
  return undefined;
}

/**
 * Machines that could measure but sit idle: no trial running there, no GPU lock holder, and no queued trial it may
 * take; plus whether fewer trials are in flight than machines. For job_status: a wait must not let GPUs idle.
 */
export function idleMachines(cfg: LoomConfig): { idle: string[]; inFlight: number; machines: number } {
  const st = JSON.parse(fs.existsSync(path.join(cfg.stateDir, "state.json")) ? fs.readFileSync(path.join(cfg.stateDir, "state.json"), "utf-8") : "{}");
  const machines = [...(localTimedAllowed(cfg) ? ["local"] : []), ...freshBoxStates(cfg).enabled];
  const listDir = (d: string) => (fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith(".json")) : []);
  const queuedInputs = listDir(path.join(cfg.stateDir, "queue")).map((f) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(cfg.stateDir, "queue", f), "utf-8")).input ?? {};
    } catch {
      return {};
    }
  });
  const running = listDir(path.join(cfg.stateDir, "running")).length;
  const idle = machines.filter((m) => {
    const busy = m === "local" ? !!st.busy || !!st.measuring : !!st.boxes?.[m];
    const held = listDir(path.join(cfg.stateDir, "gpu", m, "holders")).length > 0;
    return !busy && !held && !queuedInputs.some((i: { focus?: string; box?: string }) => eligible(cfg, i, m));
  });
  return { idle, inFlight: running + queuedInputs.length, machines: machines.length };
}
