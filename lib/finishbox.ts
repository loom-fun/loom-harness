/**
 * autoRelease's finish on a box (autoRelease.finishBoxes): the finish waits for the local GPU as before (release
 * priority, aged ahead of trials after gpuLocks.maxWaitMin), but a trial can hold it for 40 min (qwen35 2026-11-26: t23's
 * finish waited from 08:13 past 09:05 while rig3 sat idle). After afterMin (default 20) it takes a box that is free (no
 * holder, no waiters, no foreign model server) instead: the stages named in finishBoxes.stages run there
 * (lib/status.ts runOnBox), the rest here.
 */
import { foreignServers } from "./boxpreflight.ts";
import type { LoomConfig } from "./config.ts";
import type { Runner } from "./exec.ts";
import { type GpuRequest, gpuStatus, release, setHeld, tryAcquire } from "./gpulock.ts";

export interface FinishGpu {
  gpu: string;
  release: () => boolean;
}

export async function acquireFinishGpu(
  cfg: LoomConfig,
  req: GpuRequest,
  o: { run: Runner; stale?: () => boolean; onWait?: (why: string) => void; sleep?: (ms: number) => Promise<void>; pollMs?: number; now?: () => number },
): Promise<FinishGpu | undefined> {
  const fb = cfg.autoRelease.finishBoxes;
  const boxes = (fb?.boxes ?? []).filter((b) => cfg.boxes.some((x) => x.name === b && x.enabled) && Object.keys(fb?.stages ?? {}).length);
  const afterMs = (fb?.afterMin ?? 20) * 60_000;
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const share = cfg.gpuLocks?.share;
  const maxWaitMin = cfg.gpuLocks?.maxWaitMin;
  const t0 = now();
  let id: string | undefined;
  let last = "";
  const held = (gpu: string, hid: string): FinishGpu => {
    setHeld(gpu, hid);
    return { gpu, release: () => (setHeld(gpu, undefined), release(cfg.stateDir, gpu, hid)) };
  };
  for (;;) {
    if (o.stale?.()) {
      if (id) release(cfg.stateDir, "local", id);
      return undefined;
    }
    const r = tryAcquire(cfg.stateDir, "local", req, { id, share, maxWaitMin });
    id = r.id;
    if (r.ok) return held("local", r.id);
    if (now() - t0 >= afterMs) {
      for (const b of boxes) {
        const st = gpuStatus(cfg.stateDir, b, maxWaitMin);
        if (st.holders.length || st.waiters.length) continue;
        if (await foreignServers(cfg, b, o.run).catch(() => "check failed")) continue;
        const rb = tryAcquire(cfg.stateDir, b, { ...req, purpose: `${req.purpose} (local held ${Math.round((now() - t0) / 60_000)} min)` }, { share, maxWaitMin });
        if (rb.ok) {
          release(cfg.stateDir, "local", id);
          return held(b, rb.id);
        }
        release(cfg.stateDir, b, rb.id);
      }
    }
    if (r.why !== last) o.onWait?.(r.why);
    last = r.why;
    await sleep(o.pollMs ?? 5000);
  }
}
