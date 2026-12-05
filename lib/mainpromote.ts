// Automatic dev -> main promotion (USER POLICY 2026-11-26, harness_tasks/auto_main_20261126.md): for a dev release,
// three checks on that exact package (full gates, self-consistency, a measured perf gain over the current main), an
// evidence file in the agreed format (loom-main-evidence/1; ~/.cache/loom-harness/proposal-main-evidence-20261126.md)
// that hf_push_main.py verifies, and the verdict PROMOTE only when every check passes. This module is pure apart from
// reading the finish directory and writing the evidence.
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Decided } from "./measure.ts";
import type { LoomConfig } from "./config.ts";
import { pct, words } from "./hfmessage.ts";

export interface Sdk {
  hrx_loom: string;
  source?: string | null;
  wheel_sha256?: string | null;
  hrx_system_sha?: string | null;
}

export interface CheckBase {
  pass: boolean;
  at: string;
  machine: string;
  sdk: Sdk | null;
}

export interface GatesFull extends CheckBase {
  level: string;
  gates: Record<string, { pass: boolean; count?: string; tokens?: number; context?: number }>;
  source: string;
  source_sha256: string;
}

export interface SelfConsistency extends CheckBase {
  t1_identical: string;
  logits_bitwise: string;
  logits_max_abs: number | null;
  source_sha256: string;
}

export interface PerfVsMain extends CheckBase {
  pairs: number;
  min_gain_pct: number;
  candidate: { sha: string; programs_sha256: string };
  /** stand_in: the package measured in place of main (autoRelease.main.standIn), named. */
  baseline: { sha: string; programs_sha256: string; stand_in?: string };
  metrics: Record<string, { delta_pct: number; ci_low_pct: number; ci_high_pct: number; verdict: string }>;
  decision: string;
  trade: Decided["trade"] | null;
}

export interface MainEvidence {
  schema: "loom-main-evidence/1";
  workspace: string;
  model: string;
  repo: string;
  dev_sha: string;
  main_sha_before: string;
  package: { programs_sha256: string; dir: string };
  sdk: Sdk | null;
  checks: { gates_full: GatesFull; self_consistency: SelfConsistency; perf_vs_main: PerfVsMain; strict_gate?: { pass: boolean; head: string; main: string | null; releases: string[]; checks: Array<{ check: string; status: string; detail: string }>; gpu_min: number; cost: string } };
  verdict: "PROMOTE" | "HOLD";
  reasons: string[];
  created: string;
  harness: string;
}

const sha256 = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");

/** The full gates of a finish run (its gates.json and logs): each gate's result with counts, and context admission. */
export function gatesFromFinish(finishdir: string, machine: string, sdk: Sdk | null): GatesFull {
  const file = path.join(finishdir, "gates.json");
  const raw = fs.readFileSync(file, "utf-8");
  const g = JSON.parse(raw);
  const log = (n: string) => {
    try {
      return fs.readFileSync(path.join(finishdir, `gates_${n}.log`), "utf-8");
    } catch {
      return "";
    }
  };
  const lastJson = (t: string, key: string) => {
    for (const line of t.trim().split("\n").reverse()) {
      const i = line.indexOf("{");
      if (i < 0) continue;
      try {
        const j = JSON.parse(line.slice(i));
        if (key in j) return j;
      } catch {
        // not JSON
      }
    }
    return undefined;
  };
  const count = (n: string): string | undefined => {
    const t = log(n);
    if (n === "compare") {
      const j = lastJson(t, "prompts");
      return j ? `${j.prompts - (j.bad ?? 0)}/${j.prompts}` : undefined;
    }
    if (n === "vision") {
      const j = lastJson(t, "cases");
      return j ? `${j.cases - (j.failed?.length ?? 0)}/${j.cases}` : undefined;
    }
    const m = t.match(/(\d+) turns, (\d+) failing/);
    return m ? `${Number(m[1]) - Number(m[2])}/${m[1]}` : undefined;
  };
  const gates: GatesFull["gates"] = {};
  for (const [n, v] of Object.entries(g.gates ?? {}) as Array<[string, { pass?: boolean }]>) gates[n] = { pass: !!v.pass, ...(count(n) ? { count: count(n) } : {}) };
  if (g.context_admit) gates.context_admit = { pass: !!g.context_admit.admitted, tokens: g.context_admit.tokens, context: g.context_admit.context };
  const pass = String(g.verdict ?? "").toUpperCase() === "PASS" && String(g.level ?? "") === "full" && Object.values(gates).every((x) => x.pass);
  return { pass, at: String(g.ts ?? new Date(fs.statSync(file).mtimeMs).toISOString()), machine, sdk, level: String(g.level ?? "?"), gates, source: file, source_sha256: sha256(raw) };
}

/** The self-consistency gate's JSON (scripts/gate_self_consistency.py): T=1 identical 100/100 and logits bitwise. */
export function selfConsistencyFrom(output: string, machine: string, sdk: Sdk | null, at = new Date().toISOString()): SelfConsistency {
  let j: any;
  for (const line of output.trim().split("\n").reverse()) {
    const i = line.indexOf("{");
    if (i < 0) continue;
    try {
      const x = JSON.parse(line.slice(i));
      if (x.t1_backstop || x.logit_parity) {
        j = x;
        break;
      }
    } catch {
      // not JSON
    }
  }
  // T=1 identical: one count (Inkling's gate: t1_backstop.identical), or one per comparison (qwen35's:
  // t1_backstop.comparisons.d0_vs_d3.identical), summed; its own pass flag must not say otherwise.
  const tb = j?.t1_backstop;
  let t1 = tb?.identical !== undefined ? String(tb.identical) : undefined;
  if (t1 === undefined && tb?.comparisons && typeof tb.comparisons === "object") {
    const parts = Object.values(tb.comparisons as Record<string, { identical?: string }>).map((c) => String(c?.identical ?? "").split("/").map(Number));
    if (parts.length && parts.every((p) => p.length === 2 && p.every(Number.isFinite))) t1 = `${parts.reduce((s, p) => s + p[0], 0)}/${parts.reduce((s, p) => s + p[1], 0)}`;
  }
  t1 ??= "0/0";
  const bw = String(j?.logit_parity?.bitwise ?? "0/0");
  const full = (s: string) => {
    const [a, b] = s.split("/").map(Number);
    return b > 0 && a === b;
  };
  const maxAbs = typeof j?.logit_parity?.max_abs_diff === "number" ? j.logit_parity.max_abs_diff : null;
  const pass = String(j?.verdict ?? "").toUpperCase() === "PASS" && full(t1) && tb?.pass !== false && full(bw) && maxAbs === 0;
  return { pass, at, machine, sdk, t1_identical: t1, logits_bitwise: bw, logits_max_abs: maxAbs, source_sha256: sha256(output) };
}

/**
 * The perf A/B of the candidate against the current main package: passes only when the decision is better (or an
 * accepted trade) AND at least one primary metric resolved better with its CI clear of zero and its gain at least
 * min_gain_pct (no promotion on noise).
 */
/**
 * The measure settings main's perf_vs_main decides with: autoRelease.main.primary and anyPrimaryWins over measure's
 * (a resolved win on any primary, no primary or throughput metric worse beyond measure.tradeoff).
 */
export function mainMeasure<C extends { measure: LoomConfig["measure"]; autoRelease: LoomConfig["autoRelease"] }>(cfg: C): C {
  const m = cfg.autoRelease.main;
  return { ...cfg, measure: { ...cfg.measure, ...(m?.primary?.length ? { primary: m.primary } : {}), ...(m?.anyPrimaryWins !== undefined ? { anyPrimaryWins: m.anyPrimaryWins } : {}) } };
}

export function perfVsMain(d: Decided, o: { primary: string[]; machine: string; sdk: Sdk | null; minGainPct: number; candidate: PerfVsMain["candidate"]; baseline: PerfVsMain["baseline"]; at?: string; higherIsBetter: (k: string) => boolean }): PerfVsMain {
  const metrics: PerfVsMain["metrics"] = {};
  for (const [k, c] of Object.entries(d.comparisons)) metrics[k] = { delta_pct: c.deltaPct, ci_low_pct: c.ciLowPct, ci_high_pct: c.ciHighPct, verdict: c.verdict };
  const gainLow = (k: string) => (o.higherIsBetter(k) ? metrics[k].ci_low_pct : -metrics[k].ci_high_pct);
  const gain = (k: string) => (o.higherIsBetter(k) ? metrics[k].delta_pct : -metrics[k].delta_pct);
  const resolved = o.primary.filter((k) => metrics[k]?.verdict === "better" && gainLow(k) > 0 && gain(k) >= o.minGainPct);
  const pass = d.verdict === "better" && resolved.length > 0;
  return { pass, at: o.at ?? new Date().toISOString(), machine: o.machine, sdk: o.sdk, pairs: d.pairs, min_gain_pct: o.minGainPct, candidate: o.candidate, baseline: o.baseline, metrics, decision: d.verdict, trade: d.trade ?? null };
}

/** The stand-in for main (autoRelease.main.standIn) when main is still its commit, else undefined (fetch main). */
export function standInFor(s: { mainSha: string; pkg: string; label: string } | undefined, mainSha: string): { mainSha: string; pkg: string; label: string } | undefined {
  return s?.mainSha && s.pkg && mainSha.startsWith(s.mainSha) ? s : undefined;
}

export function buildEvidence(e: Omit<MainEvidence, "schema" | "verdict" | "reasons" | "created">, now = new Date()): MainEvidence {
  const reasons: string[] = [];
  const { gates_full: g, self_consistency: s, perf_vs_main: p } = e.checks;
  if (!g.pass) reasons.push(`gates_full: ${Object.entries(g.gates).filter(([, v]) => !v.pass).map(([k]) => k).join(", ") || `level ${g.level}`} not passing`);
  if (!s.pass) reasons.push(`self_consistency: T1 ${s.t1_identical}, logits bitwise ${s.logits_bitwise}, max_abs ${s.logits_max_abs}`);
  if (e.checks.strict_gate && !e.checks.strict_gate.pass) reasons.push(`strict_gate: ${e.checks.strict_gate.checks.filter((c) => c.status !== "pass").map((c) => `${c.check} ${c.status}`).join(", ")}`);
  if (!p.pass) reasons.push(`perf_vs_main: ${p.decision}; no primary resolved better (CI clear of zero, >= ${p.min_gain_pct}%) over main ${p.baseline.sha.slice(0, 12)}`);
  return { schema: "loom-main-evidence/1", ...e, verdict: reasons.length ? "HOLD" : "PROMOTE", reasons, created: now.toISOString() };
}

/** <workspace>/bench/main/<dev_sha>/evidence.json and evidence.json.sha256 (sha256 of the file bytes). */
export function writeEvidence(workspace: string, ev: MainEvidence): string {
  const dir = path.join(workspace, "bench", "main", ev.dev_sha);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "evidence.json");
  const text = `${JSON.stringify(ev, null, 2)}\n`;
  fs.writeFileSync(file, text);
  fs.writeFileSync(`${file}.sha256`, `${sha256(text)}  evidence.json\n`);
  return file;
}

/**
 * The main commit message (hf_push_main.py --message-file): a title, then "Promoted from dev <sha>" and the three
 * checks with their numbers, then the release notes (lib/hfmessage.ts, target main) below them.
 */
export function mainMessage(ev: MainEvidence, notes: string): string {
  const [notesTitle, , ...rest] = notes.split("\n");
  const title = mainTitle(ev.checks.perf_vs_main, notesTitle);
  const g = ev.checks.gates_full;
  const gates = Object.entries(g.gates).map(([k, v]) => `${k.replace(/_/g, " ")} ${v.pass ? "pass" : "FAIL"}${v.count ? ` (${v.count})` : v.tokens ? ` (${v.tokens.toLocaleString("en-US")}/${(v.context ?? 0).toLocaleString("en-US")})` : ""}`).join(", ");
  const s = ev.checks.self_consistency;
  const p = ev.checks.perf_vs_main;
  const won = Object.entries(p.metrics).filter(([, m]) => m.verdict === "better").map(([k, m]) => `${k} ${m.delta_pct >= 0 ? "+" : ""}${m.delta_pct.toFixed(2)}% [${m.ci_low_pct.toFixed(2)}, ${m.ci_high_pct.toFixed(2)}]`).join(", ");
  return [
    title,
    "",
    `Promoted from dev ${ev.dev_sha} (main was ${ev.main_sha_before.slice(0, 12)}), after these checks on the same package (programs ${ev.package.programs_sha256.slice(0, 12)}):`,
    `- Full gates (LEVEL=${g.level}, ${g.machine}, hrx-loom ${g.sdk?.hrx_loom ?? "?"}): ${gates}.`,
    `- Self-consistency (${s.machine}, hrx-loom ${s.sdk?.hrx_loom ?? "?"}): drafted == undrafted ${s.t1_identical} seed for seed, logits bitwise ${s.logits_bitwise} (max abs ${s.logits_max_abs}).`,
    `- Faster than ${p.baseline.stand_in ? `the original main (${p.baseline.stand_in}, measured in place of main ${p.baseline.sha.slice(0, 12)})` : "the previous main"} (${p.machine}, ${p.pairs} pairs, hrx-loom ${p.sdk?.hrx_loom ?? "?"}): ${won}${p.trade ? ` (trade-off: ${p.trade.losses.map((l) => `${l.metric} -${l.pct.toFixed(2)}%`).join(", ")})` : ""}.`,
    "",
    ...rest,
  ].join("\n");
}

/**
 * A fetched package staged like a built one, under pkgs/<10 hex> (box-exec ships only those): small files copied, each
 * parameter file replaced by a symlink to the local file with the same inode (the models directory, mapped to the
 * box's), so a box gets its own weights instead of 18 GB over ssh; a parameter with no local twin is hard-linked.
 */
export function stageFetchedPackage(fetched: string, dest: string, candidates: string[]): { linked: number; copied: number } {
  const byInode = new Map<string, string>();
  for (const c of candidates) {
    try {
      const st = fs.statSync(c);
      byInode.set(`${st.dev}:${st.ino}`, c);
    } catch {
      // not there
    }
  }
  let linked = 0;
  let copied = 0;
  const walk = (from: string, to: string, rel: string) => {
    fs.mkdirSync(to, { recursive: true });
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      if (e.name.startsWith(".loom-fetch")) continue;
      const a = path.join(from, e.name);
      const b = path.join(to, e.name);
      if (e.isDirectory()) walk(a, b, path.join(rel, e.name));
      else if (rel === "parameter") {
        const st = fs.statSync(a);
        const twin = byInode.get(`${st.dev}:${st.ino}`);
        fs.rmSync(b, { force: true });
        if (twin) {
          fs.symlinkSync(twin, b);
          linked++;
        } else {
          fs.linkSync(a, b);
          copied++;
        }
      } else fs.copyFileSync(a, b);
    }
  };
  walk(fetched, dest, "");
  return { linked, copied };
}

/**
 * The main commit title: the gains measured against the previous main (perf_vs_main: throughput metrics with verdict
 * better), not the release notes' chained gains (the first promotion's title said "+15.4%", chained since the run's
 * baseline; the measured gain over the previous main was +1.6%). "correctness fixes" when the notes list any.
 */
export function mainTitle(p: MainEvidence["checks"]["perf_vs_main"], notesTitle = ""): string {
  const gains = Object.entries(p.metrics)
    .filter(([k, m]) => m.verdict === "better" && /_tps$/.test(k) && m.delta_pct > 0)
    .sort((a, b) => b[1].delta_pct - a[1].delta_pct);
  const fixes = /correctness fixes/i.test(notesTitle);
  let title = "";
  for (let n = Math.min(3, gains.length); n >= 0; n--) {
    const ph = gains.slice(0, n).map(([k, m]) => `${words(k)} (${pct(m.delta_pct)})`);
    const g = ph.length ? `Faster ${ph.length > 1 ? `${ph.slice(0, -1).join(", ")} and ${ph.at(-1)}` : ph[0]} than the ${p.baseline?.stand_in ? "original" : "previous"} main` : "";
    title = [g, fixes ? (g ? "correctness fixes" : "Correctness fixes over the previous main") : ""].filter(Boolean).join(", ") || "Promoted from dev: same speed as the previous main";
    if (title.length <= 100) break;
  }
  return title;
}

/**
 * The pinned local origins for loom-fetch (bench/fetch_origins.txt, written by the finish's card-evidence: hf_shadow
 * --pin-lock): a model whose weights are not in the Hugging Face cache (qwen35) fetches its main package from them instead
 * of downloading 23 GB. Only --origin=NAME=/absolute/dir flags whose directory exists are passed.
 */
export function fetchOriginArgs(workspace: string): string[] {
  // A card with several presets (qwen35: chat, chat-r9700) needs one named: the first, which is this machine's.
  let preset: string[] = [];
  try {
    const p = Object.keys(JSON.parse(fs.readFileSync(path.join(workspace, "pub", "model.json"), "utf-8")).presets ?? {});
    if (p.length > 1) preset = [`--preset=${p[0]}`];
  } catch {
    // no published card here
  }
  let text = "";
  try {
    text = fs.readFileSync(path.join(workspace, "bench", "fetch_origins.txt"), "utf-8");
  } catch {
    return preset;
  }
  return [...preset, ...text.split(/\s+/).filter((a) => {
    const m = /^--origin=([A-Za-z0-9_.-]+)=(\/.+)$/.exec(a);
    return !!m && fs.existsSync(m[2]);
  })];
}
