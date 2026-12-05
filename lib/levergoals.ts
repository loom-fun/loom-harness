/**
 * Large levers go first. Every opportunity-map bound of at least opportunity.goalPct (5%) becomes a goal in the work
 * queue, closed only with a measured stop reason (the trials that measured it). While a goal is open, a trial whose
 * forecast is below what a trial here can resolve (the minimum detectable effect: the calibrated noise floor of its
 * metric) is refused, unless it works on an open goal: the Inkling run spent 8.7 h on sub-1% kernel trials while a
 * +12-16% drafting change waited.
 */

import type { LoomConfig } from "./config.ts";
import { deviceKey, floorsFrom, readCalibration } from "./calibrate.ts";
import { sdkVersion } from "./conditions.ts";
import { leadStates } from "./leads.ts";
import type { Ledger } from "./ledger.ts";
import { type Opportunity, opportunityMap, profileFocus } from "./opportunity.ts";
import { expectedPct, latestForecasts } from "./ranker.ts";
import type { TryInput } from "./trial.ts";
import { type WorkItem, addItem, everAddedDetails, items } from "./workqueue.ts";

const TAG = (o: Pick<Opportunity, "lever" | "target">) => `[lever-goal ${o.lever}:${o.target}]`;
const goalKey = (it: WorkItem) => /\[lever-goal ([^\]]+)\]/.exec(it.detail ?? "")?.[1];

export const isLeverGoal = (it: WorkItem) => goalKey(it) !== undefined;

// Words too common in lever names to tie an item to one lever.
const GENERIC = new Set(["draft", "drafts", "drafter", "drafting", "depth", "acceptance", "verify", "verification", "kernel", "kernels", "prefill", "decode", "lever"]);

/**
 * An open or active item (not itself a lever goal) already working this lever (the Inkling run got the coupled/Gumbel
 * sub-lever added as q20 next to the user's q17 on it). Primarily one tagged `[lever CLASS:TARGET]`; as a fallback,
 * one whose title names two of the lever's distinctive words (all of them when it has fewer): one shared word such
 * as "coupled" is too loose to suppress a goal.
 */
export function coveringItem(o: Pick<Opportunity, "lever" | "target" | "parent">, list: WorkItem[]): WorkItem | undefined {
  const live = list.filter((x) => (x.status === "open" || x.status === "active") && !isLeverGoal(x));
  const tag = `[lever ${o.lever}:${o.target}]`;
  const tagged = live.find((x) => x.title.includes(tag) || (x.detail ?? "").includes(tag));
  if (tagged) return tagged;
  const name = o.parent && o.target.startsWith(`${o.parent}: `) ? o.target.slice(o.parent.length + 2) : o.target;
  const words = name.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !GENERIC.has(w));
  const need = Math.min(2, words.length);
  if (!need) return undefined;
  return live.find((x) => {
    const t = new Set(x.title.toLowerCase().split(/[^a-z0-9]+/));
    return words.filter((w) => t.has(w)).length >= need;
  });
}

/**
 * The item a prefill kernel-family goal belongs under: the user's own prefill goal if one is open (Inkling's q19
 * "prefill to the ceiling"), else the open lever goal on the same prefill metric. Shown in the goal's title, so the
 * queue reads as sub-goals of one prefill effort rather than parallel items.
 */
export function prefillParent(o: Pick<Opportunity, "lever" | "metric">, list: WorkItem[]): WorkItem | undefined {
  if (o.lever !== "kernel" || o.metric === "dec_tps") return undefined;
  const live = list.filter((x) => x.status === "open" || x.status === "active");
  return live.find((x) => !isLeverGoal(x) && /prefill/i.test(x.title)) ?? live.find((x) => goalKey(x) === `prefill:${o.metric}`);
}

/**
 * Add a queue goal for each bound at or above goalPct that has none yet (open or closed), and that no open item
 * already works (that one is not recorded: if it closes without covering the lever, the goal comes later). Returns
 * the new ones.
 */
export function syncLeverGoals(cfg: LoomConfig, ledger: Ledger): WorkItem[] {
  const map = opportunityMap(cfg, ledger);
  const list = items(cfg.stateDir);
  // Every goal ever added counts, closed or dropped: a dropped goal stays dropped.
  const known = new Set(everAddedDetails(cfg.stateDir).map((d) => /\[lever-goal ([^\]]+)\]/.exec(d)?.[1]).filter(Boolean));
  const added: WorkItem[] = [];
  for (const o of map) {
    if (o.boundPct < cfg.opportunity.goalPct) continue;
    if (map.some((x) => x.parent === o.target)) continue; // its named sub-levers are the goals
    if (known.has(`${o.lever}:${o.target}`)) continue;
    if (coveringItem(o, list)) continue;
    // After every item already queued (largest first among the new ones): the queue's own items are the user's and the
    // supervisor's (quality and correctness work among them), and a goal must not push them down. The Inkling run's
    // q33-q35 went in right after the active item, ahead of the full-vocabulary fix and the readback hooks.
    const parent = prefillParent(o, list);
    added.push(
      addItem(cfg.stateDir, `Lever: ${o.target} (${o.lever}, up to +${o.boundPct.toFixed(0)}% ${o.metric})${parent ? `, under ${parent.id}` : ""}`, {
        detail: `${parent ? `Part of ${parent.id} (${parent.title}) [parent ${parent.id}]. ` : ""}${o.why}. A large lever: work it before sub-MDE tweaks, and close it only with a measured stop reason (the trials that measured it, and what they showed). ${TAG(o)}`,
      }),
    );
  }
  return added;
}

/**
 * The trial's forecast: its idea's or lead's forecast, else its own predicted throughput gain. With a focus that names
 * its primaries (measure.focusPrimary), only a forecast on one of those counts: a decode forecast says nothing about a
 * long-context idea (AUDIT P3: q12 coop-LDS was parked on +0.15% dec_tps while it measured +1.7-2.4% dec64k).
 */
function forecastOf(cfg: LoomConfig, input: TryInput): { pct: number; metric: string; lever?: string } | undefined {
  const fc = latestForecasts(cfg.stateDir);
  const focus = input.focus ? cfg.measure.focusPrimary?.[input.focus] : undefined;
  const on = (metric: string) => !focus?.length || focus.includes(metric);
  const ids = [...(input.lead ? [input.lead] : []), ...(input.idea === undefined ? [] : Array.isArray(input.idea) ? input.idea : [input.idea])];
  const fs = ids.map((id) => fc.get(id)).filter((f) => f !== undefined && on(f.metric));
  if (fs.length) {
    // Stacked ideas add up.
    const pct = fs.reduce((a, f) => a + expectedPct(f!), 0);
    return { pct, metric: fs[0]!.metric, lever: fs[0]!.lever };
  }
  const p = input.predict?.find((x) => /_tps$/.test(x.probe) && on(x.probe) && x.expect === "up" && x.pct !== undefined);
  return p ? { pct: p.pct!, metric: p.probe } : undefined;
}

/** Does the trial work on this goal? By lever class, and for a kernel family by the kernels it touches. */
function works(cfg: LoomConfig, ledger: Ledger, input: TryInput, lever: string | undefined, goal: string): boolean {
  const [cls, ...rest] = goal.split(":");
  const target = rest.join(":");
  const leadLever = input.lead ? leadStates(cfg.stateDir).get(input.lead)?.lead.lever : undefined;
  const l = lever ?? leadLever;
  if (cls !== "kernel") return l === cls || (input.focus === "prefill" && cls === "prefill");
  // A kernel family goal: the trial declares one of its kernels (a prefill family's goal is named "<family> (prefill)").
  const prefill = target.endsWith(" (prefill)");
  const name = prefill ? target.slice(0, -" (prefill)".length) : target;
  const fam = ledger.query({ kind: "variant" }).filter((r) => r.profileFamilies?.length && profileFocus(r) === (prefill ? "prefill" : "decode")).at(-1)?.profileFamilies?.find((f) => f.name === name);
  return !!fam && (input.kernels ?? []).some((k) => fam.kernels.some((fk) => fk === k || fk.startsWith(k) || k.startsWith(fk)));
}

/** Refuse a trial forecast below the MDE while a lever goal is open, unless it works on one. */
export function underMdeRefusal(cfg: LoomConfig, ledger: Ledger, input: TryInput): string | undefined {
  return mdeGate(cfg, ledger, input)?.why;
}

/** The MDE gate's finding: why, and the forecast it judged (an exact change is parked on the stack with it). */
export function mdeGate(cfg: LoomConfig, ledger: Ledger, input: TryInput): { why: string; pct: number; metric: string } | undefined {
  if (input.fix || input.stack?.length) return undefined;
  const open = items(cfg.stateDir).filter((x) => isLeverGoal(x) && (x.status === "open" || x.status === "active"));
  if (!open.length) return undefined;
  const f = forecastOf(cfg, input);
  if (!f) return undefined;
  const floors = floorsFrom(readCalibration(cfg.stateDir, deviceKey(sdkVersion(cfg.venv))), cfg);
  const mde = floors[f.metric] ?? cfg.noiseFloorPct;
  if (f.pct >= mde) return undefined;
  if (open.some((it) => works(cfg, ledger, input, f.lever, goalKey(it)!))) return undefined;
  const why = `its forecast (${f.pct >= 0 ? "+" : ""}${f.pct.toFixed(2)}% ${f.metric}) is below what a trial here can resolve (${mde.toFixed(2)}%), and large levers are open: ${open
    .slice(0, 3)
    .map((x) => `${x.id} ${x.title}`)
    .join("; ")}. Work an open lever first (close it with a measured stop reason); an exact change (exact: true) is parked on the stack instead`;
  return { why, pct: f.pct, metric: f.metric };
}
