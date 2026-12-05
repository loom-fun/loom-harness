/**
 * Keep-warm (keepWarm.enabled, default off; lib/keepwarm.ts): answers pi's cache_warming_decision while the worker waits
 * idle. Warm while the first awaited trial or job ends within keepWarm.maxWaitMin (at most maxWarms per wait), stop
 * otherwise, and stop for the session once too many refreshes missed the cache. While the worker runs, pi's own
 * decision stands. Needs pi's `cacheWarming` setting ("idle") and a `promptCache` lifetime on the worker's model: the
 * refresh cadence is 90% of that lifetime (e.g. promptCache.short 50 s -> every 40 s).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
import { type LoomConfig, loadConfig } from "../lib/config.ts";
import { JobStore } from "../lib/jobs.ts";
import { emitEvent } from "../lib/events.ts";
import { decideWarm, waitEtaMin, warmStats } from "../lib/keepwarm.ts";
import { Ledger } from "../lib/ledger.ts";
import { traceEmit } from "../lib/shared.ts";
import { readState } from "../lib/state.ts";
import { typicalTrialMinutes } from "../lib/submit.ts";

/** The output cap of a warm request (the tested value; pi's own is 1). */
const WARM_CAP = 64;

export default function (pi: ExtensionAPI) {
  // Helpers (companions, scouts, subagents) run their own short sessions: only the worker's cache is worth keeping.
  if (process.env.PI_SUBAGENT_DEPTH || process.env.PI_SUBAGENT_NAME) return;
  let cfg: LoomConfig | undefined;
  let warmsThisWait = 0;

  pi.on("session_start", (_e: any, ctx: any) => {
    cfg = loadConfig(ctx.cwd);
  });
  // A run starts: the wait is over (the next one counts its refreshes afresh).
  let lifetimeChecked = false;
  pi.on("agent_start", (_e: any, ctx: any) => {
    warmsThisWait = 0;
    // pi's warmer starts only if the model declares a promptCache lifetime for the retention in effect, and it says
    // nothing when it does not (it never asks cache_warming_decision). The retention is "long" when PI_CACHE_RETENTION
    // is, which pi-cached-compaction sets at runtime in interactive sessions (not visible in /proc/PID/environ): a model
    // with only promptCache.short then never warms. Checked once per session, at the first run, after every extension's
    // session_start.
    if (lifetimeChecked || !cfg?.keepWarm.enabled || readState(cfg.stateDir).loaded?.session?.pid !== process.pid) return;
    lifetimeChecked = true;
    const retention = process.env.PI_CACHE_RETENTION === "long" ? "long" : "short";
    const m = ctx?.model;
    if (m && m.promptCache?.[retention] === undefined) {
      const why = `${m.provider}/${m.id} declares no promptCache.${retention} lifetime (retention ${retention}${retention === "long" ? ": PI_CACHE_RETENTION=long, e.g. set by pi-cached-compaction" : ""}), so pi's cache warmer cannot start: add promptCache.${retention} to the model in ~/.pi/agent/models.json and restart the worker's pi (a reload does not re-read models.json)`;
      traceEmit("keepwarm", { phase: "inactive", why });
      emitEvent(cfg, "stalled", `keep-warm is inert: ${why}`, { keepWarm: "no-lifetime", retention, model: `${m.provider}/${m.id}` });
    }
  });

  // Diagnostics (keepWarm on): every question pi asks, and each warm request's HTTP status. pi records a warm only when it
  // succeeds, so a refresh that fails would otherwise leave no trace at all.
  let warmInFlight = false;
  // pi's own warms while the worker runs (a long tool call), since its last real request (maxRunningWarms).
  let runningWarms = 0;
  pi.on("before_provider_request", (e: any) => {
    const b = e?.payload as any;
    const field = ["max_output_tokens", "max_completion_tokens", "max_tokens"].find((k) => typeof b?.[k] === "number");
    const cap = field ? b[field] : undefined;
    warmInFlight = !!cfg?.keepWarm.enabled && cap !== undefined && cap <= 16;
    if (!warmInFlight) runningWarms = 0; // a real request: a new stretch
    // pi caps a warm at 1 output token (16 on the Responses API); the gateway test that hit 7 of 7 used 64 at the
    // worker's own reasoning effort, and a reasoning model may reject a 1-token cap. Everything else stays as sent.
    if (warmInFlight && cap < WARM_CAP) return { ...b, [field!]: WARM_CAP };
    return undefined;
  });
  pi.on("after_provider_response", (e: any) => {
    if (!warmInFlight) return;
    warmInFlight = false;
    traceEmit("keepwarm", { phase: "warm-response", status: e?.status });
  });
  pi.on("cache_warming_decision", async (e: any, ctx: any) => {
    if (cfg?.keepWarm.enabled && !ctx?.isIdle?.()) {
      // While the worker runs, pi decides each warm on its own (warm vs one miss) and would refresh every ~40 s for the
      // whole of a long tool call: allow maxRunningWarms per stretch, then stop until the next real request.
      const stop = e?.action === "warm" && runningWarms >= cfg.keepWarm.maxRunningWarms;
      if (!stop && e?.action === "warm") runningWarms++;
      traceEmit("keepwarm", { phase: "asked-running", piAction: e?.action, ...(stop ? { action: "stop", why: `${runningWarms} warms since the last request (maxRunningWarms)` } : {}), warmCost: e?.warmCost, missCost: e?.missCost, runningWarms });
      return stop ? { action: "stop" } : undefined;
    }
    if (!cfg?.keepWarm.enabled || !ctx?.isIdle?.()) return undefined;
    // Only the worker's own session (the one recorded as the session, which helpers never are): another session in the
    // same workspace keeps pi's own decision.
    if (readState(cfg.stateDir).loaded?.session?.pid !== process.pid) return undefined;
    const jobsDir = path.join(cfg.stateDir, "jobs");
    // The agent's own jobs: the harness's runners and supervisor jobs are not something it waits on.
    const jobs = new JobStore(jobsDir).list().filter((j) => !j.name.startsWith("loom-trials") && !j.name.startsWith("supervise-"));
    const etaMin = waitEtaMin(cfg.stateDir, typicalTrialMinutes(new Ledger(cfg.ledgerPath)), jobsDir, jobs);
    const stats = warmStats(ctx.sessionManager?.getBranch?.() ?? []);
    const d = decideWarm(cfg.keepWarm, { pending: !!ctx.hasPendingMessages?.(), etaMin, warmsThisWait, ...stats });
    if (d.action === "warm") warmsThisWait++;
    traceEmit("keepwarm", { action: d.action, why: d.why, piAction: e?.action, warmCost: e?.warmCost, missCost: e?.missCost, etaMin: etaMin === Infinity ? "unknown" : etaMin, warmsThisWait, ...stats });
    return { action: d.action };
  });
}
