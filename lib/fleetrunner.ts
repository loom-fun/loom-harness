/**
 * Per-GPU fleet scheduler & backlog depth (Item 2; self-contained, importable by both loom-distro and loom-lite).
 *
 * Replaces up to N_workspaces x N_gpus contending runners with ONE runner per GPU serving all workspaces by priority
 * and weighted fairness (`gpuShare`). Treats `input.box` as a preference rather than a hard pin unless `pinBox: true`
 * or `trial.focusBoxes` requires a specific box's environment.
 */

import type { LoomConfig } from "./config.ts";
import { holdsWork } from "./pause.ts";
import { type QueueItem, queued, running } from "./queue.ts";

export interface GpuBacklog {
  gpu: string;
  queued: number;
  running: number;
}

/** Enabled GPUs for a workspace: "local" plus every enabled configured box. */
export function enabledGpus(cfg: LoomConfig): string[] {
  return ["local", ...cfg.boxes.filter((b) => b.enabled).map((b) => b.name)];
}

/**
 * Whether `gpuName` may run `input` under soft box preference:
 *  - `trial.focusBoxes[focus]` remains a hard environment constraint (e.g. long-context focus needs a box with enough RAM);
 *  - `input.box` is a preference (scored higher on that GPU), becoming a hard pin ONLY when `input.pinBox === true`.
 */
export function fleetEligible(
  cfg: LoomConfig,
  input: { focus?: string; box?: string; pinBox?: boolean },
  gpuName: string,
): boolean {
  if (input.box && input.pinBox) return input.box === gpuName;
  const fb = input.focus ? cfg.trial.focusBoxes?.[input.focus] : undefined;
  if (fb?.length) return fb.includes(gpuName);
  return true;
}

/** Compute per-GPU queued and running counts for a workspace's enabled GPUs. */
export function queueDepthPerGpu(
  cfg: LoomConfig,
  queuedItems: QueueItem[] = queued(cfg.stateDir),
  runningItems: QueueItem[] = running(cfg.stateDir),
): GpuBacklog[] {
  return enabledGpus(cfg).map((gpu) => ({
    gpu,
    queued: queuedItems.filter((it) => fleetEligible(cfg, it.input as any, gpu)).length,
    running: runningItems.filter((it) => fleetEligible(cfg, it.input as any, gpu)).length,
  }));
}

/** Compact one-line summary for loom_try replies and loom_status. */
export function formatQueueDepth(depths: GpuBacklog[]): string {
  const parts = depths.map((d) => `${d.gpu} ${d.queued}q${d.running ? `/${d.running}r` : ""}`);
  const starved = depths.filter((d) => d.queued === 0).map((d) => d.gpu);
  return `backlog per GPU: ${parts.join(", ")}${starved.length ? ` (keep >= 1 queued; empty: ${starved.join(", ")})` : ""}`;
}

export interface WorkspaceQueueView {
  workspace: string;
  cfg: LoomConfig;
  queued: QueueItem[];
  paused: boolean;
}

export interface FleetPick {
  workspace: string;
  cfg: LoomConfig;
  item: QueueItem;
  /** Higher score won (for diagnostics/logging). */
  reason: string;
}

/**
 * Pick the next queued trial across ALL registered workspaces for a single GPU runner (`gpuName`).
 *
 * Ordering:
 *   1. Non-paused workspaces only, eligible on `gpuName` (`fleetEligible`).
 *   2. Agent-submitted trials (`!input.auto`) strictly preempt auto-fed trials (`input.auto === true`).
 *   3. `front` (e.g. superseded requeue / box-drop retry) strictly precedes normal trials in the same tier.
 *   4. Soft `input.box === gpuName` preference bonus (+10 min equivalent wait) so a trial prefers its requested box
 *      when available without stranding on a busy box when another GPU is free.
 *   5. Weighted waiting time (`waitMin * max(0.1, cfg.gpuShare)`), FIFO tie-break by `submittedAt`.
 */
export function pickNextAcrossWorkspaces(
  views: WorkspaceQueueView[],
  gpuName: string,
  now = Date.now(),
): FleetPick | undefined {
  type Scored = {
    view: WorkspaceQueueView;
    item: QueueItem;
    isAuto: boolean;
    isFront: boolean;
    preferred: boolean;
    score: number;
    submittedMs: number;
  };
  const cands: Scored[] = [];
  for (const view of views) {
    if (view.paused) continue;
    for (const item of view.queued) {
      const inp = item.input as { focus?: string; box?: string; pinBox?: boolean; auto?: boolean };
      if (!fleetEligible(view.cfg, inp, gpuName)) continue;
      const submittedMs = Date.parse(item.frozen.submittedAt) || now;
      const waitMin = Math.max(0, (now - submittedMs) / 60_000);
      const weight = Math.max(0.1, view.cfg.gpuShare ?? 1);
      const preferred = inp.box === gpuName;
      const score = (waitMin + (preferred ? 10 : 0)) * weight;
      cands.push({
        view,
        item,
        isAuto: !!inp.auto,
        isFront: !!item.front,
        preferred,
        score,
        submittedMs,
      });
    }
  }
  if (!cands.length) return undefined;
  cands.sort((a, b) => {
    if (a.isAuto !== b.isAuto) return a.isAuto ? 1 : -1;
    if (a.isFront !== b.isFront) return a.isFront ? -1 : 1;
    if (Math.abs(a.score - b.score) > 1e-6) return b.score - a.score;
    return a.submittedMs - b.submittedMs;
  });
  const win = cands[0];
  const tags = [win.isAuto ? "auto" : "agent", win.isFront ? "front" : "", win.preferred ? `pref:${gpuName}` : ""].filter(Boolean);
  return {
    workspace: win.view.workspace,
    cfg: win.view.cfg,
    item: win.item,
    reason: `${tags.join(",")} score=${win.score.toFixed(1)}`,
  };
}

/** Snapshot queue views from disk for a list of workspace configs. */
export function loadWorkspaceViews(configs: LoomConfig[]): WorkspaceQueueView[] {
  return configs.map((cfg) => ({
    workspace: cfg.workspace,
    cfg,
    queued: queued(cfg.stateDir),
    paused: !!holdsWork(cfg.stateDir),
  }));
}
