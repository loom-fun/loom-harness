/**
 * `loom-pi status`: what the run is doing now and how close it is, for the user, on one screen. The agent has
 * loom_status; the user had only the pane, the queue and the event log, and no notion of "how close" without targets.
 */

import { formatLeverHealth, leverHealth } from "./levernotes.ts";
import { stageLines } from "./stages.ts";
import { codeLines, diskVersion } from "./version.ts";
import { costToday, formatCost, priceTable } from "./cost.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { type LoomConfig, boxDevices, gpuNames } from "./config.ts";
import { formatGpuLocks } from "./gpulock.ts";
import { formatSources, sourceStats } from "./creativity.ts";
import { formatEvent, type LoomEvent, readEvents } from "./events.ts";
import { Ledger } from "./ledger.ts";
import { readPause } from "./pause.ts";
import { rankCandidates } from "./creativity.ts";
import { opportunityMap } from "./opportunity.ts";
import { calibration, formatCalibration } from "./ranker.ts";
import { higherIsBetter } from "./stats.ts";
import { deadRunningOwner, liveInFlight, liveRunning, pidAlive } from "./queue.ts";
import { budgetLeftMin, progressMetrics, readState } from "./state.ts";
import { formatStack } from "./stack.ts";
import { liveActivity } from "./status.ts";
import { typicalTrialMinutes } from "./submit.ts";
import { formatQueue, itemTimes, items } from "./workqueue.ts";

const mins = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m >= 90 ? `${(m / 60).toFixed(1)} h` : `${m} min`;
};

const CONCLUDING_EVENTS = new Set(["result", "kept", "fix", "baseline", "fast-track"]);

type IndexedEvent = LoomEvent & { index: number };

function stalledTrial(e: LoomEvent): string | undefined {
  if (e.type !== "stalled") return undefined;
  if (typeof e.data?.trial === "string" && /^t\d+$/.test(e.data.trial)) return e.data.trial;
  return /^(?:trial\s+)?(t\d+)\b/.exec(e.text)?.[1];
}

function isAttentionActive(
  e: IndexedEvent,
  all: IndexedEvent[],
  stateDir: string,
  liveRun: Set<string>,
  concluded: Set<string>,
  alive: (pid: number) => boolean,
): boolean {
  if (e.type !== "stalled") return true;
  const trial = stalledTrial(e);
  if (!trial) return true;
  // Once a later event records a verdict for this trial, or the trial is concluded / its runner died, the stall is over.
  if (all.some((x) => x.index > e.index && CONCLUDING_EVENTS.has(x.type) && (x.data?.trial === trial || x.text.startsWith(`${trial} `)))) return false;
  if (concluded.has(trial) && !liveRun.has(trial)) return false;
  if (deadRunningOwner(stateDir, trial, alive)) return false;
  return true;
}

export function dashboard(cfg: LoomConfig, now = Date.now(), opts?: { alive?: (pid: number) => boolean }): string {
  const alive = opts?.alive ?? pidAlive;
  const rawSt = readState(cfg.stateDir);
  const ledger = new Ledger(cfg.ledgerPath);
  const { state: st, liveRun, concluded } = liveActivity(rawSt, cfg.stateDir, ledger, alive);
  const out: string[] = [];

  // Now
  const q = items(cfg.stateDir);
  const times = itemTimes(cfg.stateDir);
  const active = q.find((x) => x.status === "active");
  out.push("NOW");
  const pause = readPause(cfg.stateDir);
  if (pause) out.push(`  ${pause.phase === "paused" ? "PAUSED" : pause.phase.toUpperCase()} since ${(pause.pausedAt ?? pause.requestedAt).slice(0, 16).replace("T", " ")} UTC${pause.reason ? ` (${pause.reason})` : ""}: loom-pi resume`);
  if (active) out.push(`  working on ${active.id} ${active.title}${times[active.id]?.started ? ` (for ${mins(now - Date.parse(times[active.id].started!))})` : ""}`);
  else out.push(q.some((x) => x.status === "open") ? "  no queue item in progress" : "  the queue is finished (or empty)");
  const typical = typicalTrialMinutes(ledger);
  const run = liveRunning(cfg.stateDir, alive);
  if (st.measuring) {
    const since = now - Date.parse(st.measuring.since);
    out.push(`  measuring ${st.measuring.trial} (${st.measuring.stage}) for ${mins(since)}${st.measuring.detail ? `: ${st.measuring.detail}` : ""}`);
  } else if (st.busy) out.push(`  running ${st.busy}`);
  for (const [box, b] of Object.entries(st.boxes ?? {})) out.push(`  on ${box}: ${b.stage ? `measuring ${b.trial} (${b.stage})` : `running ${b.trial}`} for ${mins(now - Date.parse(b.since))}${b.detail ? `: ${b.detail}` : ""}`);
  for (const l of stageLines(cfg.stateDir, now, { alive, concluded })) out.push(`  ${l}`);
  const flight = liveInFlight(cfg.stateDir, alive).filter((i) => !concluded.has(i.frozen.trial) || liveRun.has(i.frozen.trial));
  if (flight.length) {
    const r = run[0];
    const eta = r && typical !== undefined ? Math.max(0, typical * 60_000 - (now - Date.parse(r.frozen.submittedAt))) : undefined;
    out.push(`  trials in flight: ${flight.map((i) => `${i.frozen.trial} ${i.input.lever}`).join("; ")}${eta !== undefined ? ` (first result in about ${mins(eta)})` : ""}`);
  }
  if (st.championCheck?.verdict === "fail" && st.championCheck.label === st.champion?.label) out.push(`  CHAMPION FAILS THE GATE: ${st.championCheck.label} (checked ${st.championCheck.at.slice(0, 16).replace("T", " ")} UTC): ${(st.championCheck.detail ?? "").split("\n").at(-1)?.slice(0, 160)}`);
  for (const p of Object.values(st.pendingApproval ?? {})) out.push(`  AWAITING APPROVAL ${p.trial} ${p.lever}: a fix slower than ${p.base} (${p.deltas}); reason: ${p.reason}. loom-pi approve ${p.trial} | loom-pi decline ${p.trial}`);
  out.push(...codeLines(st, diskVersion()));
  const allEvents = readEvents(cfg.stateDir);
  const last = allEvents.slice(-4);
  const attention = allEvents
    .filter((e) => ["question", "stalled", "stopped"].includes(e.type) && isAttentionActive(e, allEvents, cfg.stateDir, liveRun, concluded, alive))
    .at(-1);
  if (attention && last.some((e) => e.index === attention.index)) out.push(`  NEEDS ATTENTION: ${formatEvent(attention)}`);

  // Progress
  out.push("", "PROGRESS");
  const champ = st.champion;
  const base = st.baseline;
  const primary = cfg.measure.primary.length ? cfg.measure.primary : Object.keys(champ?.metrics ?? {}).filter((k) => /_tps$/.test(k));
  if (!champ) out.push("  no champion yet");
  else {
    out.push(`  champion ${champ.label}${base && base.label !== champ.label ? ` (baseline ${base.label})` : ""}${champ.perfExempt ? `, kept as a perf-exempt fix (${champ.perfExempt.deltas}; reason: ${champ.perfExempt.reason})` : ""}`);
    // Progress chains each keep's same-session gain onto the baseline (lib/state.ts progressMetrics).
    const pm = progressMetrics(st);
    for (const k of new Set([...primary, ...Object.keys(st.targets ?? {})])) {
      const v = pm[k];
      if (v === undefined) continue;
      const b = base?.metrics[k];
      const vs = b && /_tps$/.test(k) ? ` (${(((st.claimed?.[k] ?? 1) - 1) * 100).toFixed(1)}% vs baseline, chained)` : "";
      const t = st.targets?.[k];
      const toGo = t ? `, target ${t}: ${higherIsBetter(k) ? ((v / t) * 100).toFixed(0) : ((t / v) * 100).toFixed(0)}% there` : "";
      out.push(`  ${k} ${v.toFixed(2)}${vs}${toGo}`);
    }
    if (!st.targets) out.push("  no targets set: loom-pi targets name=value,... gives a % there per metric");
  }
  const trials = ledger.query({ kind: "variant" }).filter((r) => !r.verdict?.startsWith("baseline"));
  out.push(`  ${trials.length} trials since the baseline, ${trials.filter((r) => r.verdict === "better" || r.verdict?.startsWith("fix")).length} kept`);
  // Lanes conclude levers with loom_note (lib/levernotes.ts): their keep rate, streak and champion-curve AUC.
  const lh = leverHealth(ledger, cfg.leverRules.aucWindowH, now);
  if (lh.concluded) out.push(`  ${formatLeverHealth(lh)}`);
  out.push(`  ${formatSources(sourceStats(ledger, cfg.leads.window))}`);
  out.push(`  ${formatStack(cfg)}`);
  const left = budgetLeftMin(st, now);
  if (left !== undefined) out.push(`  budget: ${Math.round(left)} min left of ${st.budget!.totalMin}`);

  // Where the levers are, and what is ranked next
  out.push("", "OPPORTUNITIES (upper bounds)");
  const map = opportunityMap(cfg, ledger);
  const top = map.filter((o) => !o.parent).slice(0, 5);
  out.push(...(top.length ? top.flatMap((o) => [`  ${o.lever} ${o.target}: up to +${o.boundPct.toFixed(0)}% ${o.metric}`, ...map.filter((x) => x.parent === o.target).map((x) => `    ${x.target.slice(o.target.length + 2)}: up to +${x.boundPct.toFixed(0)}%`)]) : ["  none yet (needs a profiled champion; set targets for acceptance and prefill)"]));
  out.push("", "NEXT BY EXPECTED GAIN");
  const cands = rankCandidates(cfg.stateDir, ledger, cfg, champ?.label).filter((c) => !c.masked).slice(0, 5);
  out.push(...(cands.length ? cands.map((c) => `  ${c.locked ? "lead (locked)" : `${c.kind} ${c.id}`}: ${c.locked ? "" : c.title.slice(0, 60)} (${c.score.toFixed(3)})${!c.locked && c.priorTrials?.length ? ` [prior: ${c.priorTrials.join(", ")}]` : ""}`) : ["  no open leads or untried ideas"]));
  out.push(`  ${formatCalibration(calibration(ledger, cfg.stateDir))}`);

  // Queue
  const done = q.filter((x) => x.status === "done" || x.status === "stopped").length;
  const durations = q.map((x) => times[x.id]).filter((t) => t?.started && t.finished).map((t) => Date.parse(t!.finished!) - Date.parse(t!.started!)).sort((a, b) => a - b);
  const median = durations.length ? durations[Math.floor(durations.length / 2)] : undefined;
  const remaining = q.length - done;
  out.push("", `QUEUE ${done}/${q.length} done${median !== undefined && remaining ? `; at the median item time (${mins(median)}) the rest takes about ${mins(median * remaining)}` : ""}`);
  out.push(...formatQueue(q).map((l) => `  ${l}`));

  if (cfg.gpuLocks.enabled || fs.existsSync(path.join(cfg.stateDir, "gpu"))) out.push("", "GPU LOCKS", ...formatGpuLocks(cfg.stateDir, gpuNames(cfg), now, (g) => boxDevices(cfg, g)));
  if (cfg.cost.status) out.push("", "COST TODAY", ...formatCost(costToday(cfg.traceDir, priceTable(cfg.cost.prices), new Date(now))));
  out.push("", "RECENT EVENTS", ...last.map((e) => `  ${formatEvent(e).slice(0, 200)}`));
  return out.join("\n");
}
