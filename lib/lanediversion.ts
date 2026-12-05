/**
 * Lane GPU/DevLab Diversion Policy (`~/.cache/loom-harness/lane/diversion_policy.json`).
 *
 * User 2026-12-03 10:45 PT directive:
 *  - Mode `inkling_a567_wrapup`: finish ONLY:
 *      (1) A7R6_a2r5_only_pair4spec card + HF dev release,
 *      (2) in-flight DevLab kbench jobs for A5/A6/A7 ingested (#1915/#1916),
 *      (3) rig3 confirms + release of any A5-A7 candidate passing its kbench,
 *      (4) Inkling b1394 CPU-ref post-promotion check when due.
 *    No new non-A5/A6/A7 Inkling rounds.
 *  - Mode `qwen38_full_diversion`:
 *      - inkling2 DevLab lane set to P0-only (correctness of main/dev),
 *      - qwen38 receives FULL DevLab window (Inkling's share + Qwen's share),
 *      - rig3-direct turned OFF for Inkling,
 *      - rig3 + local GPU schedule Qwen at normal priority (Qwen also keeps rig-00),
 *      - Inkling CPU-ref post-promotion check remains permitted when due.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type DiversionMode = "normal" | "inkling_a567_wrapup" | "qwen38_full_diversion" | "qwen4_full_priority";

export interface DiversionPolicy {
  mode: DiversionMode;
  updatedAt: string;
  reason: string;
  inklingDevlabP0Only: boolean;
  inklingDevlabPaused?: boolean;
  qwen38DevlabPaused?: boolean;
  inklingRig3DirectEnabled: boolean;
  qwen38FullDevlabShare: boolean;
  qwen4FullPriority?: boolean;
  allowInklingCpuRefPostCheck: boolean;
  wrapupItems?: string[];
}

export const DEFAULT_DIVERSION_POLICY_PATH = path.join(
  os.homedir(), ".cache", "loom-harness", "lane", "diversion_policy.json",
);

export function defaultDiversionPolicy(): DiversionPolicy {
  return {
    mode: "normal",
    updatedAt: new Date().toISOString(),
    reason: "default symmetric operation",
    inklingDevlabP0Only: false,
    inklingRig3DirectEnabled: true,
    qwen38FullDevlabShare: false,
    allowInklingCpuRefPostCheck: true,
  };
}

export function loadDiversionPolicy(policyPath?: string): DiversionPolicy {
  if (!policyPath && process.env.LOOM_DISTRO_TEST === "1") {
    return defaultDiversionPolicy();
  }
  const p = policyPath || DEFAULT_DIVERSION_POLICY_PATH;
  if (fs.existsSync(p)) {
    try {
      const d = JSON.parse(fs.readFileSync(p, "utf-8"));
      if (d && typeof d.mode === "string") return { ...defaultDiversionPolicy(), ...d };
    } catch {}
  }
  return defaultDiversionPolicy();
}

export function saveDiversionPolicy(policy: DiversionPolicy, policyPath = DEFAULT_DIVERSION_POLICY_PATH): void {
  fs.mkdirSync(path.dirname(policyPath), { recursive: true });
  const tmp = `${policyPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(policy, null, 2) + "\n");
  fs.renameSync(tmp, policyPath);
}

export function buildWrapupPolicy(): DiversionPolicy {
  return {
    mode: "inkling_a567_wrapup",
    updatedAt: new Date().toISOString(),
    reason: "User 10:45 PT update: qwen38 gets FULL DevLab window NOW (inkling2 DevLab P0-only + in-flight #1915/#1916); ONLY rig3 waits for A7 pair4spec card (+ any A5-A7 passer); laptop GPU refuses full Qwen3.8",
    inklingDevlabP0Only: true,
    inklingRig3DirectEnabled: false,
    qwen38FullDevlabShare: true,
    allowInklingCpuRefPostCheck: true,
    wrapupItems: [
      "A7R6_a2r5_only_pair4spec CARD + HF dev release on rig3",
      "In-flight DevLab kbench PR #1915 & #1916 inspection",
      "rig3 confirms + release of any A5-A7 kbench passer",
      "b1394 CPU-ref build + post-promotion A2R5 verification",
    ],
  };
}

export function buildQwen38FullDiversionPolicy(): DiversionPolicy {
  return {
    mode: "qwen38_full_diversion",
    updatedAt: new Date().toISOString(),
    reason: "User 10:45 PT: A5-A7 wrap-up complete — ALL GPU resources (rig3 + local GPU + full DevLab share; Qwen also keeps rig-00) diverted to qwen38; inkling2 DevLab P0-only & rig3-direct OFF",
    inklingDevlabP0Only: true,
    inklingRig3DirectEnabled: false,
    qwen38FullDevlabShare: true,
    allowInklingCpuRefPostCheck: true,
  };
}

export function buildQwen4FullPriorityPolicy(): DiversionPolicy {
  return {
    mode: "qwen4_full_priority",
    updatedAt: new Date().toISOString(),
    reason: "Qwen4-35B-A3B launch: BOTH inkling2 (incl. P0) and qwen38 DevLab/rig3 lanes paused; 100% DevLab window dedicated to qwen4 (strix + r9700)",
    inklingDevlabP0Only: true,
    inklingDevlabPaused: true,
    qwen38DevlabPaused: true,
    inklingRig3DirectEnabled: false,
    qwen38FullDevlabShare: false,
    qwen4FullPriority: true,
    allowInklingCpuRefPostCheck: false,
  };
}

/** Check whether an Inkling DevLab job is permitted under the active diversion policy. */
export function isInklingDevlabJobAllowed(
  job: { jobClass: string; kind?: string; label?: string },
  policy: DiversionPolicy,
): boolean {
  if (policy.mode === "qwen4_full_priority" || policy.qwen4FullPriority || policy.inklingDevlabPaused) {
    return false; // Even Inkling P0 is held during qwen4_full_priority!
  }
  if (job.jobClass === "P0") return true; // P0 correctness of main/dev is allowed in other modes
  if (policy.inklingDevlabP0Only || policy.mode === "qwen38_full_diversion") return false;
  if (policy.mode === "inkling_a567_wrapup") {
    const lbl = String(job.label || "").toLowerCase();
    return /a5|a6|a7|far_prefill|moe_decode|pair4spec|longdec/.test(lbl);
  }
  return true;
}

/** Check whether a job from any lane (`inkling2` | `qwen38` | `qwen4`) is allowed to dispatch under `policy`. */
export function isLaneDevlabAllowed(
  lane: "inkling2" | "qwen38" | "qwen4",
  job: { jobClass: string; kind?: string; label?: string },
  policy: DiversionPolicy,
): boolean {
  if (lane === "qwen4") return true;
  if (lane === "qwen38") {
    if (policy.mode === "qwen4_full_priority" || policy.qwen4FullPriority || policy.qwen38DevlabPaused) {
      return false;
    }
    return true;
  }
  return isInklingDevlabJobAllowed(job, policy);
}
