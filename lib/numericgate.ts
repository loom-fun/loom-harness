/**
 * The strict quality gate (quality.numericGate; docs/numeric-gate.md): the user's bar for numeric changes (2026-11-26;
 * qwen35 AGENTS.md; research_staging/engine_quality_standards.md), run at dev -> main promotion, not per trial (trials
 * keep their bitwise invariants and gates; a numeric change still needs the user's approval, quality.needsUser, to be
 * kept). Before main moves, the dev head is checked tier by tier, cheapest first, against the exact build of its own
 * tree (the numeric knobs off: referenceEnv) and against the current main (rebuilt from main's champion commit). On a
 * failure the dev releases since the last main are bisected on the failing tier and comparison to find the first one
 * that fails; main is held and a revert-or-fix item is opened for the agent. Thresholds are never relaxed.
 *
 * The thresholds are the bar's constants (BAR): the config may only tighten them, and a looser value refuses to run.
 * A tier whose instrument is missing cannot run, which holds main; it never passes. Every package's measurements are
 * cached by its programs' hash (reference arms, main, and each release reused across runs and the bisect); a comparison
 * whose two packages have the same programs passes without measuring. Each GPU block holds the GPU lock on its own for at
 * most blockMin (<= 15) minutes. GPU and build minutes are reported per run. The measurements are
 * scripts/loom/numeric_gate.py's; this module decides.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { cpuLock } from "./box.ts";
import { programDiff } from "./cleanchoices.ts";
import { HARNESS_ROOT, type LoomConfig, fillTemplate } from "./config.ts";
import type { Runner } from "./exec.ts";
import { tailText } from "./exec.ts";
import type { Git } from "./git.ts";
import type { Ledger } from "./ledger.ts";
import { emitEvent } from "./events.ts";
import { localEnv, shell } from "./platform.ts";
import { readState, updateState } from "./state.ts";
import { addItem } from "./workqueue.ts";

/** The user's bar (2026-11-26). Lower is stricter for the first group, higher for the second; confidentLead is fixed. */
export const BAR = {
  nmse: 1e-7,
  kldMean: 5e-4,
  kldMedian: 2e-4,
  floorMult: 4,
  nearTie: 0.25,
  gsm8kDropPts: 3,
  top1: 0.985,
  top1Confident: 0.995,
  minPositions: 2000,
  minGreedy: 50,
  bootstrap: 2000,
  confidentLead: 1.0,
} as const;
export type Bar = { -readonly [K in keyof typeof BAR]: number };
const LOWER_STRICTER = ["nmse", "kldMean", "kldMedian", "floorMult", "nearTie", "gsm8kDropPts"];
const HIGHER_STRICTER = ["top1", "top1Confident", "minPositions", "minGreedy", "bootstrap"];

export interface NumericGateConfig {
  /** Run the strict gate before every dev -> main promotion (autoRelease.main; scripts/main-promote.mjs). */
  enabled: boolean;
  /** Env for the exact reference build of a release's own tree (the numeric knobs off), e.g. {"GDN_FUSED2": "0"}. */
  referenceEnv: Record<string, string>;
  /** The GPU the P01 measurements run on (local: the readback channel). */
  gpu: string;
  /** Minutes one GPU block may hold the lock (<= 15). */
  blockMin: number;
  tokenizer: string;
  /** Tighter thresholds than BAR (never looser). */
  bar?: Partial<Bar>;
  /** Tier 3: a command template run on the release's tree ({src}, {python}, {out}); prints {cases: [{op, shape, nmse, finite}]}. */
  opNmse?: { cmd: string };
  /** Tier 2: split prompts ([{id, messages, at: [...]}]). */
  split?: { prompts: string };
  /** Tier 4: the fixed corpus ([{id, category, messages, positions}]). */
  corpus?: { file: string };
  /** Tier 5: greedy prompts, tokens per prompt, and the agent fixtures' command ({pkg}; prints {failures: [names]}). */
  greedy?: { prompts: string; tokens?: number; agentCmd?: string };
  /** Tier 6: the pinned GSM8K jsonl, a long-context haystack text and its lengths. */
  backstop?: { gsm8k?: string; gsm8kLimit?: number; haystack?: string; lengths?: number[] };
  /** Seconds one capture takes at a short length (the block deadline's estimate). */
  estS?: number;
}

/** The thresholds to apply: the bar, tightened by the config. A looser value is a refusal, not a setting. */
export function effectiveBar(conf: Pick<NumericGateConfig, "bar">): { bar: Bar; refused?: string } {
  const bar: Bar = { ...BAR };
  const loose: string[] = [];
  for (const [k, v] of Object.entries(conf.bar ?? {})) {
    if (typeof v !== "number" || !(k in BAR)) continue;
    const base = (BAR as Record<string, number>)[k];
    if (k === "confidentLead" ? v !== base : LOWER_STRICTER.includes(k) ? v > base : HIGHER_STRICTER.includes(k) && v < base) loose.push(`${k} ${v} (the bar: ${base})`);
    else (bar as Record<string, number>)[k] = v;
  }
  return loose.length ? { bar, refused: `quality.numericGate.bar relaxes the user's bar: ${loose.join(", ")}; never relax a threshold to accept a speed-up` } : { bar };
}

export type TierStatus = "pass" | "fail" | "cannot";
export interface TierResult {
  tier: string;
  /** The reference it was compared with: the exact build of its own tree, or the current main. */
  vs?: "exact" | "main";
  status: TierStatus;
  detail: string;
  lines?: string[];
}

const e = (x: number) => (x === 0 ? "0" : x.toExponential(2));
const pct = (x: number) => `${(x * 100).toFixed(2)}%`;

/** Tier 3: op-level NMSE vs an independent F32/F64 reference. */
export function opVerdict(out: { cases?: Array<{ op: string; shape: unknown; nmse: number; finite: boolean }> } | undefined, bar: Bar): TierResult {
  const cases = out?.cases ?? [];
  if (!cases.length) return { tier: "op", status: "cannot", detail: "kit/tests/numeric_ops.py reported no cases" };
  const bad = cases.filter((c) => !c.finite || !(c.nmse <= bar.nmse));
  const worst = cases.reduce((a, b) => (b.nmse > a.nmse ? b : a));
  const lines = bad.slice(0, 8).map((c) => `${c.op} ${JSON.stringify(c.shape)}: NMSE ${e(c.nmse)}${c.finite ? "" : ", non-finite outputs"}`);
  return bad.length
    ? { tier: "op", status: "fail", detail: `${bad.length} of ${cases.length} op cases over NMSE ${e(bar.nmse)} or non-finite (worst ${worst.op} ${e(worst.nmse)})`, lines }
    : { tier: "op", status: "pass", detail: `${cases.length} op cases, worst NMSE ${e(worst.nmse)} (<= ${e(bar.nmse)})` };
}

/** Tier 2: every row from the split point has the one-pass row's checksum. */
export function splitVerdict(out: { items: Array<{ key: string; first_pos: number | null; rows: number; mismatched: number; first_bad: number | null }> }): TierResult {
  const items = out.items ?? [];
  if (!items.length) return { tier: "split", status: "cannot", detail: "no split runs" };
  const empty = items.filter((x) => !x.rows);
  if (empty.length) return { tier: "split", status: "cannot", detail: `no rows computed after the split for ${empty.map((x) => x.key).join(", ")} (the prefix cache served the whole prompt?)` };
  const bad = items.filter((x) => x.mismatched);
  return bad.length
    ? { tier: "split", status: "fail", detail: `not split-invariant: ${bad.map((x) => `${x.key} from position ${x.first_bad} (${x.mismatched} of ${x.rows} rows differ)`).join("; ")}` }
    : { tier: "split", status: "pass", detail: `${items.length} split runs, every row bitwise equal to one pass (${items.map((x) => `${x.key} from ${x.first_pos}`).join(", ")})` };
}

export interface CorpusSummary {
  positions: number;
  kld_mean?: number;
  kld_median?: number;
  kld_p99?: number;
  kld_max?: number;
  tail_mean?: number;
  top1?: number;
  confident?: number;
  top1_confident?: number;
  dnll?: number;
  ci?: [number, number];
  by_category?: Record<string, { positions: number; dnll: number; ci: [number, number] }>;
}

/** Tier 4: the corpus, all positions, against the exact build's own noise floor. */
export function corpusVerdict(out: { cand: CorpusSummary; floor?: CorpusSummary }, bar: Bar): TierResult {
  const c = out.cand;
  if (c.positions < bar.minPositions) return { tier: "corpus", status: "cannot", detail: `${c.positions} positions compared, fewer than ${bar.minPositions}` };
  const floor = out.floor && out.floor.positions ? out.floor : undefined;
  const meanMax = Math.max(bar.kldMean, bar.floorMult * (floor?.kld_mean ?? 0));
  const medMax = Math.max(bar.kldMedian, bar.floorMult * (floor?.kld_median ?? 0));
  const reasons: string[] = [];
  if (c.kld_mean! > meanMax) reasons.push(`mean KLD ${e(c.kld_mean!)} > ${e(meanMax)}`);
  if (c.kld_median! > medMax) reasons.push(`median KLD ${e(c.kld_median!)} > ${e(medMax)}`);
  if (c.top1! < bar.top1) reasons.push(`top-1 ${pct(c.top1!)} < ${pct(bar.top1)}`);
  if (c.top1_confident! < bar.top1Confident) reasons.push(`top-1 where the reference leads by > ${bar.confidentLead} logit ${pct(c.top1_confident!)} < ${pct(bar.top1Confident)} (${c.confident} positions)`);
  const excl = (ci: [number, number]) => ci[0] > 0 || ci[1] < 0;
  if (c.ci && excl(c.ci)) reasons.push(`NLL change ${c.dnll!.toFixed(4)} nats, 95% CI [${c.ci[0].toFixed(4)}, ${c.ci[1].toFixed(4)}] excludes 0`);
  for (const [cat, x] of Object.entries(c.by_category ?? {})) if (excl(x.ci)) reasons.push(`${cat}: NLL change ${x.dnll.toFixed(4)} nats, CI [${x.ci[0].toFixed(4)}, ${x.ci[1].toFixed(4)}] excludes 0`);
  const lines = [
    `${c.positions} positions: KLD mean ${e(c.kld_mean!)} (max ${e(meanMax)}), median ${e(c.kld_median!)} (max ${e(medMax)}), p99 ${e(c.kld_p99!)}, max ${e(c.kld_max!)}; reference tail mass outside top-K ${pct(c.tail_mean!)} (KLD is a lower bound)`,
    `noise floor (exact vs exact, another split): ${floor ? `mean ${e(floor.kld_mean!)}, median ${e(floor.kld_median!)} over ${floor.positions} positions` : "not measured"}`,
    `top-1 ${pct(c.top1!)}; where the reference leads by > ${bar.confidentLead}: ${pct(c.top1_confident!)} of ${c.confident}`,
    `NLL change ${c.dnll!.toFixed(4)} nats [${c.ci![0].toFixed(4)}, ${c.ci![1].toFixed(4)}]; ${Object.entries(c.by_category ?? {}).map(([k, x]) => `${k} ${x.dnll.toFixed(4)} [${x.ci[0].toFixed(4)}, ${x.ci[1].toFixed(4)}]`).join("; ")}`,
  ];
  return reasons.length ? { tier: "corpus", status: "fail", detail: reasons.join("; "), lines } : { tier: "corpus", status: "pass", detail: `${c.positions} positions within the bar`, lines };
}

/** Tier 5: greedy identity (near-ties listed) and the agent fixtures. */
export function greedyVerdict(
  g: { items: Array<{ id: string; identical?: boolean; at?: number; missing?: boolean }> },
  leads: Record<string, number | undefined>,
  agent: { ref?: string[]; cand?: string[] } | undefined,
  bar: Bar,
): TierResult {
  const items = g.items ?? [];
  const compared = items.filter((x) => !x.missing);
  if (compared.length < bar.minGreedy) return { tier: "greedy", status: "cannot", detail: `${compared.length} greedy prompts compared, fewer than ${bar.minGreedy}` };
  if (!agent?.ref || !agent.cand) return { tier: "greedy", status: "cannot", detail: "no agent fixture results (quality.numericGate.greedy.agentCmd)" };
  const div = compared.filter((x) => !x.identical);
  const ties = div.filter((x) => (leads[x.id] ?? Infinity) < bar.nearTie);
  const flips = div.filter((x) => !((leads[x.id] ?? Infinity) < bar.nearTie));
  const newFail = agent.cand.filter((f) => !agent.ref!.includes(f));
  const lines = [
    `${compared.length - div.length} of ${compared.length} greedy outputs identical`,
    ...ties.map((x) => `near-tie (listed): ${x.id} at token ${x.at}, the reference leads by ${leads[x.id]!.toFixed(3)} logit`),
    ...flips.map((x) => `divergence: ${x.id} at token ${x.at}, the reference leads by ${leads[x.id] === undefined ? "unknown" : leads[x.id]!.toFixed(3)} logit`),
    `agent fixtures: ${agent.cand.length} failing on the candidate, ${agent.ref.length} on the reference${newFail.length ? `; new: ${newFail.join(", ")}` : ""}`,
  ];
  const reasons = [...(flips.length ? [`${flips.length} greedy divergence(s) at a lead of ${bar.nearTie} logit or more`] : []), ...(newFail.length ? [`new agent fixture failures: ${newFail.join(", ")}`] : [])];
  return reasons.length ? { tier: "greedy", status: "fail", detail: reasons.join("; "), lines } : { tier: "greedy", status: "pass", detail: `greedy identical except ${ties.length} listed near-tie(s); no new agent failures`, lines };
}

/** Tier 6: GSM8K within gsm8kDropPts of the reference; no long-context case lost. */
export function backstopVerdict(gsm: { ref: number; cand: number; n: number } | undefined, niah: { ref: Record<string, boolean>; cand: Record<string, boolean> } | undefined, bar: Bar): TierResult {
  if (!gsm || !gsm.n) return { tier: "backstop", status: "cannot", detail: "no GSM8K results" };
  if (!niah || !Object.keys(niah.ref).length) return { tier: "backstop", status: "cannot", detail: "no long-context results" };
  const drop = (gsm.ref - gsm.cand) * 100;
  const lost = Object.keys(niah.ref).filter((k) => niah.ref[k] && !niah.cand[k]);
  const lines = [`GSM8K ${(gsm.cand * 100).toFixed(1)}% vs the reference ${(gsm.ref * 100).toFixed(1)}% (n=${gsm.n})`, `long context: ${Object.values(niah.cand).filter(Boolean).length} of ${Object.keys(niah.cand).length} cases (the reference ${Object.values(niah.ref).filter(Boolean).length})${lost.length ? `; lost ${lost.join(", ")}` : ""}`];
  const reasons = [...(drop > bar.gsm8kDropPts ? [`GSM8K ${drop.toFixed(1)} points below the reference (at most ${bar.gsm8kDropPts})`] : []), ...(lost.length ? [`long-context cases lost: ${lost.join(", ")}`] : [])];
  return reasons.length ? { tier: "backstop", status: "fail", detail: reasons.join("; "), lines } : { tier: "backstop", status: "pass", detail: lines.join("; "), lines };
}


/** A dev release (or main): its champion's commit and env, and its shipped package when it is still kept. */
export interface Release {
  label: string;
  commit: string;
  env: Record<string, string>;
  sha?: string;
  pkg?: string;
}

export interface GateDeps {
  cfg: LoomConfig;
  git: Git;
  run: Runner;
  /** Holds the GPU for one block (lib/gpulock.ts acquire); none: no lock (tests, gpuLocks off). */
  gpu?: (purpose: string) => Promise<() => void>;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

/** Minutes of GPU (lock held) per check, build minutes, and the measurements reused from the cache. */
export interface Cost {
  gpuMin: Record<string, number>;
  buildMin: number;
  cached: string[];
}
export const totalGpuMin = (c: Cost) => Object.values(c.gpuMin).reduce((a, b) => a + b, 0);
export function costLine(c: Cost): string {
  const parts = Object.entries(c.gpuMin).filter(([, m]) => m > 0).map(([k, m]) => `${k} ${m.toFixed(1)}`);
  return `GPU ${totalGpuMin(c).toFixed(1)} min${parts.length ? ` (${parts.join(", ")})` : ""}; builds ${c.buildMin.toFixed(1)} min${c.cached.length ? `; reused ${c.cached.length} cached measurement(s)` : ""}`;
}

export type Check = { tier: "op" | "decode" | "split" | "corpus" | "greedy" | "backstop"; vs?: "exact" | "main" };
export const CHECKS: Check[] = [
  { tier: "op" },
  { tier: "decode" },
  { tier: "split" },
  { tier: "corpus", vs: "exact" },
  { tier: "corpus", vs: "main" },
  { tier: "greedy", vs: "exact" },
  { tier: "greedy", vs: "main" },
  { tier: "backstop", vs: "exact" },
  { tier: "backstop", vs: "main" },
];
export const checkName = (c: Check) => (c.vs ? `${c.tier}/${c.vs}` : c.tier);

class Cannot extends Error {}

function programsKey(pkg: string): string {
  const dir = path.join(pkg, "program");
  const h = crypto.createHash("sha256");
  for (const f of fs.readdirSync(dir).sort()) h.update(f).update(fs.readFileSync(path.join(dir, f)));
  return h.digest("hex").slice(0, 16);
}
/** P01 readback needs llm.logits on in every service of the package. */
export function enableLogits(pkg: string): void {
  const p = path.join(pkg, "model.json");
  const m = JSON.parse(fs.readFileSync(p, "utf-8"));
  for (const v of Object.values<any>(m.variants ?? {})) for (const s of Object.values<any>(v.services ?? {})) s.config = { ...(s.config ?? {}), "llm.logits": true };
  fs.writeFileSync(p, JSON.stringify(m, null, 1));
}
function lastJson(s: string): any {
  try {
    return JSON.parse(s.trim().split("\n").at(-1) ?? "");
  } catch {
    return undefined;
  }
}
function readRun(dir: string): any[] {
  const f = path.join(dir, "run.jsonl");
  return fs.existsSync(f) ? fs.readFileSync(f, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.ok) : [];
}

/** One release, as the candidate or as its exact reference: its tree and its packages, built when first needed. */
interface Arm {
  name: string;
  src: string;
  pkg: () => Promise<string>;
  hooks: () => Promise<string>;
}

/** The strict gate's run context: config, the bar, the cost, and the arms built so far. */
class Gate {
  readonly conf: NumericGateConfig;
  readonly bar: Bar;
  readonly cost: Cost = { gpuMin: {}, buildMin: 0, cached: [] };
  readonly root: string;
  readonly py = path.join(HARNESS_ROOT, "scripts", "loom", "numeric_gate.py");
  private arms = new Map<string, Arm>();
  readonly d: GateDeps;
  constructor(d: GateDeps) {
    this.d = d;
    const conf = d.cfg.quality.numericGate;
    if (!conf?.enabled) throw new Error("quality.numericGate is off");
    const { bar, refused } = effectiveBar(conf);
    if (refused) throw new Error(refused);
    if (conf.blockMin > 15) throw new Error(`quality.numericGate.blockMin ${conf.blockMin} > 15: GPU blocks stay at 15 minutes or less`);
    if (!d.cfg.commands.build) throw new Error("no commands.build");
    this.conf = conf;
    this.bar = bar;
    this.root = path.join(d.cfg.stateDir, "numeric-gate");
  }
  ws = (f: string) => path.resolve(this.d.cfg.workspace, f);
  log = (l: string) => (this.d.log ?? ((x: string) => console.log(x)))(l);

  /** The release's own build ("cand") or its exact reference ("exact": the numeric knobs off). */
  async arm(rel: Release, kind: "cand" | "exact"): Promise<Arm> {
    const name = kind === "cand" ? rel.label : `${rel.label}-exact`;
    if (this.arms.has(name)) return this.arms.get(name)!;
    const src = path.join(this.root, "trees", rel.label);
    if (!fs.existsSync(path.join(src, ".exported"))) {
      fs.rmSync(src, { recursive: true, force: true });
      await this.d.git.exportTo(rel.commit, src);
      fs.writeFileSync(path.join(src, ".exported"), rel.commit);
    }
    const env = kind === "cand" ? rel.env : { ...rel.env, ...this.conf.referenceEnv };
    const built = new Map<string, string>();
    const build = async (hooks: boolean) => {
      const key = hooks ? "hooks" : "pkg";
      if (built.has(key)) return built.get(key)!;
      // The shipped package of a kept release is measured as shipped (its programs are what main would get).
      if (!hooks && kind === "cand" && rel.pkg && fs.existsSync(path.join(rel.pkg, "program"))) {
        built.set(key, rel.pkg);
        return rel.pkg;
      }
      const pkg = path.join(this.root, "pkgs", `${name}${hooks ? "-hooks" : ""}`);
      if (!fs.existsSync(path.join(pkg, ".built"))) {
        fs.rmSync(pkg, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(pkg), { recursive: true });
        const t0 = Date.now();
        const release = await cpuLock(this.d.cfg.stateDir, `strict gate ${name}${hooks ? " hooks" : ""} build`, () => !readState(this.d.cfg.stateDir).measuring, this.d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))));
        try {
          const cmd = fillTemplate(this.d.cfg.commands.build!, { label: name, pkg, src, workspace: this.d.cfg.workspace, python: this.d.cfg.python, venv: this.d.cfg.venv, skills: this.d.cfg.skillsDir, hash: crypto.createHash("sha256").update(JSON.stringify(env)).digest("hex").slice(0, 10) });
          const r = await this.d.run(...shell(cmd), { cwd: this.d.cfg.workspace, env: { ...localEnv(this.d.cfg), ...env, ...(hooks ? { P01_HOOKS: "1" } : {}) }, timeoutMs: 3_600_000 });
          if (r.code !== 0) throw new Error(`the ${name}${hooks ? " hooks" : ""} build failed: ${tailText(r.stderr || r.stdout, 400)}`);
        } finally {
          release();
        }
        if (hooks) enableLogits(pkg);
        fs.writeFileSync(path.join(pkg, ".built"), "");
        this.cost.buildMin += (Date.now() - t0) / 60_000;
      }
      built.set(key, pkg);
      return pkg;
    };
    const a: Arm = { name, src, pkg: () => build(false), hooks: () => build(true) };
    this.arms.set(name, a);
    return a;
  }

  /** A package's measurement directory, shared by every run that measures the same programs. */
  async measured(pkg: string, what: string): Promise<string> {
    return path.join(this.root, "arms", programsKey(pkg), what);
  }

  /** One GPU measurement in blocks of at most blockMin minutes, resumed until complete; skipped when cached. */
  async blocks(check: string, what: string, out: string, args: string[]): Promise<void> {
    const done = path.join(out, ".complete");
    if (fs.existsSync(done)) {
      this.cost.cached.push(`${check}: ${what}`);
      return;
    }
    let last = -1;
    for (let block = 1; ; block++) {
      const release = this.d.gpu ? await this.d.gpu(`strict gate: ${what}, block ${block} (<= ${this.conf.blockMin} min)`) : () => undefined;
      const t0 = Date.now();
      let r;
      try {
        r = await this.d.run(this.d.cfg.python, [this.py, ...args, "--out", out, "--tokenizer", this.ws(this.conf.tokenizer), "--venv", this.d.cfg.venv, "--deadline-s", String(Math.max(120, this.conf.blockMin * 60 - 45)), "--est-s", String(this.conf.estS ?? 45)], {
          cwd: this.d.cfg.workspace,
          env: { ...localEnv(this.d.cfg), LOOM_VENV: this.d.cfg.venv },
          timeoutMs: (this.conf.blockMin + 10) * 60_000,
          reapOnExit: true,
          memoryMax: this.d.cfg.jobs?.memoryMaxGB,
        });
      } finally {
        release();
        this.cost.gpuMin[check] = (this.cost.gpuMin[check] ?? 0) + (Date.now() - t0) / 60_000;
      }
      const res = lastJson(r.stdout);
      if (r.code === 3) throw new Cannot(res?.cannot ?? tailText(r.stdout, 300));
      if (r.code !== 0 || !res) throw new Error(`${what} failed (exit ${r.code}): ${tailText(r.stderr || r.stdout, 500)}`);
      this.log(`${what} block ${block}: ${res.done} done, ${res.left} left (${res.s ?? 0} s)`);
      if (res.complete) {
        fs.writeFileSync(done, new Date().toISOString());
        return;
      }
      if (res.done <= last) throw new Error(`${what} made no progress in block ${block}: ${tailText(r.stderr, 300)}`);
      last = res.done;
    }
  }

  async analyze(args: string[]): Promise<any> {
    const r = await this.d.run(this.d.cfg.python, [this.py, ...args], { cwd: this.d.cfg.workspace, timeoutMs: 1_800_000 });
    if (r.code !== 0) throw new Error(`numeric_gate.py ${args[0]} failed: ${tailText(r.stderr || r.stdout, 400)}`);
    return lastJson(r.stdout);
  }

  /** One command under one GPU block (op tests, the self-consistency gate, the agent fixtures). */
  async gpuCommand(check: string, what: string, cmd: string, cwd: string, timeoutMs: number) {
    const release = this.d.gpu ? await this.d.gpu(`strict gate: ${what}`) : () => undefined;
    const t0 = Date.now();
    try {
      return await this.d.run(...shell(cmd), { cwd, env: localEnv(this.d.cfg), timeoutMs, reapOnExit: true, memoryMax: this.d.cfg.jobs?.memoryMaxGB });
    } finally {
      release();
      this.cost.gpuMin[check] = (this.cost.gpuMin[check] ?? 0) + (Date.now() - t0) / 60_000;
    }
  }

  /** One check of a candidate against its references. */
  async check(c: Check, cand: Arm, refs: { exact: Arm; main?: Arm }): Promise<TierResult> {
    const conf = this.conf;
    const name = checkName(c);
    const kit = path.join(cand.src, "kit");
    if (c.tier === "op") {
      if (!conf.opNmse?.cmd) throw new Cannot("no quality.numericGate.opNmse.cmd (kit/tests/numeric_ops.py, queue item q13)");
      if (/numeric_ops\.py/.test(conf.opNmse.cmd) && !fs.existsSync(path.join(cand.src, "kit", "tests", "numeric_ops.py"))) throw new Cannot(`${cand.name}'s tree has no kit/tests/numeric_ops.py (queue item q13)`);
      const out = path.join(this.root, "op", `${cand.name}.json`);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      const r = await this.gpuCommand(name, `${cand.name} op NMSE tests`, fillTemplate(conf.opNmse.cmd, { src: cand.src, python: this.d.cfg.python, out, workspace: this.d.cfg.workspace, venv: this.d.cfg.venv }), cand.src, conf.blockMin * 60_000);
      const j = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf-8")) : lastJson(r.stdout);
      if (r.code !== 0 && !j?.cases) throw new Error(`the op tests failed to run (exit ${r.code}): ${tailText(r.stderr || r.stdout, 400)}`);
      return opVerdict(j, this.bar);
    }
    if (c.tier === "decode") {
      if (!this.d.cfg.commands.gate) throw new Cannot("no commands.gate (the self-consistency gate)");
      const pkg = await cand.pkg();
      const r = await this.gpuCommand(name, `${cand.name} decode self-consistency`, fillTemplate(this.d.cfg.commands.gate, { pkg, src: cand.src, workspace: this.d.cfg.workspace, python: this.d.cfg.python, venv: this.d.cfg.venv, skills: this.d.cfg.skillsDir, harness: HARNESS_ROOT, label: cand.name }), this.d.cfg.workspace, 3_600_000);
      return r.code === 0 ? { tier: "decode", status: "pass", detail: "decode bitwise: the self-consistency gate passed" } : { tier: "decode", status: "fail", detail: `the self-consistency gate failed: ${tailText(r.stdout + r.stderr, 400)}` };
    }
    if (c.tier === "split") {
      if (!conf.split?.prompts) throw new Cannot("no quality.numericGate.split.prompts");
      const pkg = await cand.hooks();
      const set = this.ws(conf.split.prompts);
      const one = await this.measured(pkg, "split-one");
      const cut = await this.measured(pkg, "split-cut");
      await this.blocks(name, `${cand.name} split prompts in one pass`, one, ["digest", "--pkg", pkg, "--set", set, "--kit", kit, "--checksums"]);
      await this.blocks(name, `${cand.name} split runs`, cut, ["split", "--pkg", pkg, "--set", set, "--kit", kit]);
      return splitVerdict(await this.analyze(["splitcheck", "--one", one, "--split", cut]));
    }
    // Logit-level checks: against the exact reference or the current main.
    const ref = c.vs === "main" ? refs.main : refs.exact;
    if (!ref) return { tier: c.tier, vs: c.vs, status: "pass", detail: "no main release yet: nothing to compare with" };
    const [cp, rp] = [await cand.pkg(), await ref.pkg()];
    if (programsKey(cp) === programsKey(rp)) return { tier: c.tier, vs: c.vs, status: "pass", detail: `the same programs as ${ref.name}: bitwise, nothing to measure` };
    const r = await this.logits(c, cand, ref, refs.exact);
    return { ...r, vs: c.vs };
  }

  private async logits(c: Check, cand: Arm, ref: Arm, exact: Arm): Promise<TierResult> {
    const conf = this.conf;
    const name = checkName(c);
    if (c.tier === "corpus") {
      if (!conf.corpus?.file) throw new Cannot("no quality.numericGate.corpus.file");
      const set = this.ws(conf.corpus.file);
      const run = async (arm: Arm, what: string, extra: string[] = []) => {
        const pkg = await arm.hooks();
        const out = await this.measured(pkg, what);
        await this.blocks(name, `${arm.name} ${what}`, out, ["digest", "--pkg", pkg, "--set", set, "--kit", path.join(arm.src, "kit"), ...extra]);
        return out;
      };
      const r = await run(ref, "corpus");
      const floor = await run(exact, "corpus-split", ["--split-half"]);
      const exactOne = await run(exact, "corpus");
      const cnd = await run(cand, "corpus");
      const out = await this.analyze(["stats", "--ref", r, "--cand", cnd, "--set", set, "--boot", String(this.bar.bootstrap), "--lead", String(this.bar.confidentLead)]);
      // The noise floor: the exact path against itself with another prefill split.
      out.floor = (await this.analyze(["stats", "--ref", exactOne, "--cand", floor, "--set", set, "--boot", String(this.bar.bootstrap), "--lead", String(this.bar.confidentLead)])).cand;
      return corpusVerdict(out, this.bar);
    }
    if (c.tier === "greedy") {
      if (!conf.greedy?.prompts) throw new Cannot("no quality.numericGate.greedy.prompts");
      const set = this.ws(conf.greedy.prompts);
      const tokens = String(conf.greedy.tokens ?? 256);
      const run = async (arm: Arm) => {
        const pkg = await arm.pkg();
        const out = await this.measured(pkg, `greedy-${tokens}`);
        await this.blocks(name, `${arm.name} greedy`, out, ["greedy", "--pkg", pkg, "--set", set, "--tokens", tokens, "--min-items", String(this.bar.minGreedy)]);
        return out;
      };
      const g = await this.analyze(["greedycheck", "--ref", await run(ref), "--cand", await run(cand), "--tokenizer", this.ws(conf.tokenizer)]);
      // The reference's lead at each divergence: its logits at that decode step (identical inputs up to it).
      const at = Object.fromEntries(g.items.filter((x: any) => x.identical === false).map((x: any) => [x.id, x.at]));
      const leads: Record<string, number | undefined> = {};
      if (Object.keys(at).length) {
        const pkg = await ref.hooks();
        const out = path.join(await this.measured(pkg, "leads"), crypto.createHash("sha256").update(JSON.stringify(at)).digest("hex").slice(0, 12));
        await this.blocks(name, `${ref.name} leads at ${Object.keys(at).length} divergence(s)`, out, ["lead", "--pkg", pkg, "--set", set, "--kit", path.join(ref.src, "kit"), "--at", JSON.stringify(at)]);
        for (const l of readRun(out)) leads[String(l.key).split("@")[0]] = l.lead;
      }
      const agent = conf.greedy.agentCmd ? { ref: await this.agent(name, ref), cand: await this.agent(name, cand) } : undefined;
      return greedyVerdict(g, leads, agent, this.bar);
    }
    const b = conf.backstop;
    if (!b?.gsm8k || !b.haystack) throw new Cannot("no quality.numericGate.backstop.gsm8k or .haystack");
    const lengths = (b.lengths ?? [16384, 32768]).join(",");
    const run = async (arm: Arm) => {
      const pkg = await arm.pkg();
      const g = await this.measured(pkg, `gsm8k-${b.gsm8kLimit ?? "all"}`);
      const n = await this.measured(pkg, `niah-${lengths}`);
      await this.blocks(name, `${arm.name} GSM8K`, g, ["gsm8k", "--pkg", pkg, "--file", this.ws(b.gsm8k!), ...(b.gsm8kLimit ? ["--limit", String(b.gsm8kLimit)] : [])]);
      await this.blocks(name, `${arm.name} long context`, n, ["niah", "--pkg", pkg, "--haystack", this.ws(b.haystack!), "--lengths", lengths]);
      const rs = readRun(g).filter((x) => "correct" in x);
      return { acc: rs.filter((x) => x.correct).length / Math.max(1, rs.length), n: rs.length, niah: Object.fromEntries(readRun(n).map((x) => [x.key, !!x.pass])) };
    };
    const [r0, c0] = [await run(ref), await run(cand)];
    return backstopVerdict({ ref: r0.acc, cand: c0.acc, n: Math.min(r0.n, c0.n) }, { ref: r0.niah, cand: c0.niah }, this.bar);
  }

  private async agent(check: string, arm: Arm): Promise<string[]> {
    const pkg = await arm.pkg();
    const cache = path.join(await this.measured(pkg, "agent"), "result.json");
    if (fs.existsSync(cache)) {
      this.cost.cached.push(`${check}: ${arm.name} agent fixtures`);
      return JSON.parse(fs.readFileSync(cache, "utf-8")).failures;
    }
    const r = await this.gpuCommand(check, `${arm.name} agent fixtures`, fillTemplate(this.conf.greedy!.agentCmd!, { pkg, src: arm.src, workspace: this.d.cfg.workspace, python: this.d.cfg.python, venv: this.d.cfg.venv, skills: this.d.cfg.skillsDir, harness: HARNESS_ROOT }), this.d.cfg.workspace, this.conf.blockMin * 60_000);
    const j = lastJson(r.stdout);
    if (!j || !Array.isArray(j.failures)) throw new Error(`the agent fixtures printed no {failures} (exit ${r.code}): ${tailText(r.stderr || r.stdout, 300)}`);
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    fs.writeFileSync(cache, JSON.stringify(j));
    return j.failures.map(String);
  }
}

export interface GateRun {
  status: TierStatus;
  tiers: TierResult[];
  cost: Cost;
}

/**
 * The strict gate on one release: every check in order (or only `only`), stopping at the first that does not pass
 * unless `opts.allTiers` is true (report-only mode: runs every tier and still fails closed with `fail` > `cannot`).
 */
export async function strictGate(d: GateDeps, cand: Release, main: Release | undefined, only?: Check, gate = new Gate(d), opts: { allTiers?: boolean } = {}): Promise<GateRun> {
  const tiers: TierResult[] = [];
  let status: TierStatus = "pass";
  try {
    const arm = await gate.arm(cand, "cand");
    const refs = { exact: await gate.arm(cand, "exact"), main: main ? await gate.arm(main, "cand") : undefined };
    for (const c of only ? [only] : CHECKS) {
      gate.log(`strict gate ${cand.label}: ${checkName(c)}`);
      let r: TierResult;
      try {
        r = await gate.check(c, arm, refs);
      } catch (err) {
        if (!(err instanceof Cannot)) throw err;
        r = { tier: c.tier, ...(c.vs ? { vs: c.vs } : {}), status: "cannot", detail: err.message };
      }
      tiers.push(r);
      gate.log(`strict gate ${cand.label}: ${checkName(c)} ${r.status}: ${r.detail}`);
      if (r.status !== "pass") {
        if (r.status === "fail" || status === "pass") status = r.status;
        if (!opts.allTiers) break;
      }
    }
  } catch (err) {
    tiers.push({ tier: "setup", status: "cannot", detail: String((err as Error).message ?? err).slice(0, 500) });
    status = "cannot";
  }
  return { status, tiers, cost: gate.cost };
}

export interface Bisect {
  firstBad?: Release;
  lastGood?: Release;
  tested: Array<{ label: string; status: TierStatus; detail: string }>;
  cost: Cost;
}

/**
 * The first dev release since the last main that fails `failing` (the head is known to fail): a binary search over the
 * releases, oldest first, running only that check; the reference arms and every measured package come from the cache.
 * A release that cannot be checked stops the search (reported, not guessed).
 */
export async function bisectReleases(d: GateDeps, releases: Release[], main: Release | undefined, failing: Check): Promise<Bisect> {
  const gate = new Gate(d);
  const tested: Bisect["tested"] = [];
  let lo = -1;
  let hi = releases.length - 1;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    const r = await strictGate(d, releases[mid], main, failing, gate);
    const t = r.tiers.at(-1)!;
    tested.push({ label: releases[mid].label, status: r.status, detail: t.detail });
    if (r.status === "cannot") return { tested, cost: gate.cost };
    if (r.status === "fail") hi = mid;
    else lo = mid;
  }
  return { firstBad: releases[hi], lastGood: lo >= 0 ? releases[lo] : main, tested, cost: gate.cost };
}

/** Dev releases since the last main promotion (oldest first), from the ledger's release task rows. */
export function devReleasesSinceMain(ledger: Ledger): { pending: Array<{ label: string; sha?: string; pkg?: string; ts: string }>; lastMain?: { label: string; ts: string; sha?: string } } {
  // Ledger order, not timestamps: rows written in the same millisecond keep their order.
  const tasks = ledger.query({ kind: "task" });
  const at = tasks.findLastIndex((r) => r.label === "release-main" && r.verdict === "PASS");
  const lastMain = at >= 0 ? tasks[at] : undefined;
  const pending = tasks
    .slice(at + 1)
    .filter((r) => r.label === "release-dev" && r.verdict === "PASS")
    .map((r) => ({ label: r.evidence ?? "?", sha: (r as any).sha, pkg: (r as any).pkg, ts: r.ts }));
  return { pending, ...(lastMain ? { lastMain: { label: lastMain.evidence ?? "?", ts: lastMain.ts, sha: (lastMain as any).sha } } : {}) };
}

/**
 * autoRelease.main.batch: promote once minReleases dev releases have accumulated since the last main, or once maxHours
 * have passed since it with at least one. Without batch: every dev release (as before).
 */
export function mainBatchDue(pending: Array<{ ts: string }>, lastMainTs: string | undefined, nowMs: number, batch?: { minReleases?: number; maxHours?: number }): { due: boolean; why: string } {
  if (!batch) return { due: true, why: "every dev release (no autoRelease.main.batch)" };
  if (!pending.length) return { due: false, why: "no dev release since the last main" };
  const n = batch.minReleases ?? 3;
  const h = batch.maxHours ?? 12;
  const since = Date.parse(lastMainTs ?? pending[0].ts);
  const hours = (nowMs - since) / 3_600_000;
  if (pending.length >= n) return { due: true, why: `${pending.length} dev releases since the last main (at least ${n})` };
  if (hours >= h) return { due: true, why: `${hours.toFixed(1)} h since ${lastMainTs ? "the last main" : "the first dev release"} with ${pending.length} dev release(s) waiting (at most ${h} h)` };
  return { due: false, why: `${pending.length} of ${n} dev releases, ${hours.toFixed(1)} of ${h} h since ${lastMainTs ? "the last main" : "the first dev release"}` };
}

/** A release's commit and env from the workspace: its "champion <label>:" commit and its ledger row's env. */
export async function releaseOf(cfg: LoomConfig, git: Git, ledger: Ledger, r: { label: string; sha?: string; pkg?: string }, run: Runner): Promise<Release | undefined> {
  const st = readState(cfg.stateDir);
  const commit = st.champion?.label === r.label && st.champion.commit ? st.champion.commit : (await run("git", ["log", "--all", "--format=%H", "-1", `--grep=^champion ${r.label}:`], { cwd: cfg.workspace })).stdout.trim();
  const row = ledger.query({ kind: "variant", label: r.label }).filter((x) => x.env).at(-1);
  if (!commit || !row?.env) return undefined;
  const pkg = r.pkg ? path.join(cfg.stateDir, "pkgs", path.basename(r.pkg)) : undefined;
  void git;
  return { label: r.label, commit, env: row.env, ...(r.sha ? { sha: r.sha } : {}), ...(pkg ? { pkg } : {}) };
}

export interface MainGateResult {
  status: TierStatus;
  head: Release;
  gate: GateRun;
  bisect?: Bisect;
  cost: Cost;
  text: string;
}

const addCost = (a: Cost, b: Cost): Cost => {
  const gpuMin = { ...a.gpuMin };
  for (const [k, m] of Object.entries(b.gpuMin)) gpuMin[`bisect ${k}`] = (gpuMin[`bisect ${k}`] ?? 0) + m;
  return { gpuMin, buildMin: a.buildMin + b.buildMin, cached: [...a.cached, ...b.cached] };
};

/**
 * The strict gate before a main promotion: the dev head against the exact build of its own tree and the current main;
 * on a failure, the bisect over the dev releases since the last main. Recorded (ledger task "strict-gate", with its cost);
 * on a failure main is held (state.mainHold), an event says why, and a revert-or-fix item is opened for the agent; a
 * check that cannot run holds main too. Thresholds are never relaxed.
 */
export async function gateForMain(d: GateDeps & { ledger: Ledger; now?: () => Date }, releases: Release[], main: Release | undefined): Promise<MainGateResult> {
  const { cfg, ledger } = d;
  const head = releases.at(-1)!;
  const gate = await strictGate(d, head, main);
  let bisect: Bisect | undefined;
  const last = gate.tiers.at(-1);
  if (gate.status === "fail" && last) {
    const failing: Check = { tier: last.tier as Check["tier"], ...(last.vs ? { vs: last.vs } : {}) };
    bisect = releases.length > 1 ? await bisectReleases(d, releases, main, failing) : { firstBad: head, lastGood: main, tested: [], cost: { gpuMin: {}, buildMin: 0, cached: [] } };
  }
  const cost = bisect ? addCost(gate.cost, bisect.cost) : gate.cost;
  const lines = gate.tiers.flatMap((t) => [`${checkName({ tier: t.tier as Check["tier"], vs: t.vs })}: ${t.status}: ${t.detail}`, ...(t.lines ?? []).map((l) => `  ${l}`)]);
  const check = last ? checkName({ tier: last.tier as Check["tier"], vs: last.vs }) : "?";
  const found = bisect?.firstBad ? `first failing dev release: ${bisect.firstBad.label}${bisect.firstBad.sha ? ` (${bisect.firstBad.sha.slice(0, 12)})` : ""}, after ${bisect.lastGood ? `${bisect.lastGood.label} passed` : "no passing release"}` : bisect ? `the bisect stopped: ${bisect.tested.at(-1)?.label} could not be checked (${bisect.tested.at(-1)?.detail})` : "";
  const head1 = gate.status === "pass" ? `passed every check on ${head.label}` : gate.status === "fail" ? `failed ${check} on ${head.label}: ${last!.detail}` : `cannot run ${check} on ${head.label}: ${last!.detail}`;
  const text = [`strict gate: ${head1}`, ...(found ? [found] : []), ...(bisect?.tested.length ? [`bisect: ${bisect.tested.map((t) => `${t.label} ${t.status}`).join(", ")}`] : []), `cost: ${costLine(cost)}`, ...lines].join("\n");
  const at = (d.now?.() ?? new Date()).toISOString();
  fs.mkdirSync(path.join(cfg.stateDir, "numeric-gate"), { recursive: true });
  fs.writeFileSync(path.join(cfg.stateDir, "numeric-gate", `main-${head.label}.json`), JSON.stringify({ head: head.label, main: main?.label, status: gate.status, tiers: gate.tiers, bisect: bisect && { ...bisect, firstBad: bisect.firstBad?.label, lastGood: bisect.lastGood?.label }, cost, at }, null, 1));
  ledger.append({ kind: "task", label: "strict-gate", evidence: head.label, verdict: gate.status === "pass" ? "PASS" : `${gate.status === "fail" ? "FAIL" : "CANNOT RUN"}: ${check}${bisect?.firstBad ? `; first failing ${bisect.firstBad.label}` : ""}`, text: text.slice(0, 4000), gpuMin: Number(totalGpuMin(cost).toFixed(1)) } as any);
  if (gate.status === "pass") {
    updateState(cfg.stateDir, (s) => void delete s.mainHold);
    return { status: "pass", head, gate, ...(bisect ? { bisect } : {}), cost, text };
  }
  updateState(cfg.stateDir, (s) => {
    s.mainHold = { ...(head.sha ? { devSha: head.sha } : {}), head: head.label, check, status: gate.status as "fail" | "cannot", ...(bisect?.firstBad ? { firstBad: bisect.firstBad.label } : {}), detail: last!.detail.slice(0, 500), at };
  });
  emitEvent(cfg, "promote-main-failed", `main held: the strict quality gate ${head1}${found ? `; ${found}` : ""} (cost: ${costLine(cost)})`.slice(0, 1500), { head: head.label, check, firstBad: bisect?.firstBad?.label });
  if (gate.status === "fail") {
    const bad = bisect?.firstBad ?? head;
    addItem(cfg.stateDir, `Revert or fix ${bad.label}: it fails the strict quality gate (${check}); main is held`, {
      detail: `The strict quality gate (docs/numeric-gate.md; the user's bar, never relaxed) failed ${check} on dev head ${head.label}${found ? `; ${found}` : ""}. ${last!.detail}. Either revert ${bad.label}'s change on the current champion, or fix it so it passes (for a numeric change: e.g. F32 state with hi/lo 16-bit operands, llama.cpp #29353). Main promotes again once a dev head passes. Evidence: ${path.join(cfg.stateDir, "numeric-gate", `main-${head.label}.json`)}`.slice(0, 2000),
    });
  }
  return { status: gate.status, head, gate, ...(bisect ? { bisect } : {}), cost, text };
}
