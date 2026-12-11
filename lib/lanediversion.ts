/**
 * Lane DevLab diversion policy (`~/.cache/loom-harness/lane/diversion_policy.json`): who may dispatch while the user
 * diverts the shared DevLab window, by lane role (devlab.lanes.NAME.role):
 *  - priorityFull: every primary and shared lane is held, even P0; priority lanes take the whole window;
 *  - primaryPaused / sharedPaused: that role is held, even P0;
 *  - primaryP0Only: primary lanes dispatch P0 only; primaryOnlyLabels: their non-P0 jobs only when the label matches
 *    (a wrap-up of named work);
 *  - sharedFullShare: shared lanes are never held back by the fair share and get the whole window.
 * `mode` and `reason` are labels for people; no file: normal operation.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DevlabLaneCfg } from "./config.ts";

export interface DiversionPolicy {
  mode: string;
  updatedAt: string;
  reason: string;
  primaryP0Only: boolean;
  primaryPaused?: boolean;
  /** Label regex (case-insensitive) a primary lane's non-P0 job must match to dispatch; unset: any. */
  primaryOnlyLabels?: string;
  sharedPaused?: boolean;
  sharedFullShare: boolean;
  priorityFull?: boolean;
}

export const DEFAULT_DIVERSION_POLICY_PATH = path.join(
  os.homedir(), ".cache", "loom-harness", "lane", "diversion_policy.json",
);

export function defaultDiversionPolicy(): DiversionPolicy {
  return {
    mode: "normal",
    updatedAt: new Date().toISOString(),
    reason: "default symmetric operation",
    primaryP0Only: false,
    sharedFullShare: false,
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

/** Whether a primary lane's DevLab job may dispatch under `policy`. */
export function isPrimaryDevlabJobAllowed(
  job: { jobClass: string; kind?: string; label?: string },
  policy: DiversionPolicy,
): boolean {
  if (policy.priorityFull || policy.primaryPaused) return false; // even P0 is held
  if (job.jobClass === "P0") return true; // P0 correctness of main/dev is allowed otherwise
  if (policy.primaryP0Only) return false;
  if (policy.primaryOnlyLabels) return new RegExp(policy.primaryOnlyLabels, "i").test(String(job.label || ""));
  return true;
}

/** Whether a job of a lane with `role` may dispatch under `policy`. */
export function isLaneDevlabAllowed(
  role: DevlabLaneCfg["role"],
  job: { jobClass: string; kind?: string; label?: string },
  policy: DiversionPolicy,
): boolean {
  if (role === "priority") return true;
  if (role === "shared") return !(policy.priorityFull || policy.sharedPaused);
  return isPrimaryDevlabJobAllowed(job, policy);
}
