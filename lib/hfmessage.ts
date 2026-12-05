// The Hugging Face commit message of a release (harness_tasks/hf_commit_message_20261125.md): a title saying what a
// user gains, with measured numbers, and a short description: the kept changes since the previous release (what each
// does, its measured gain, its credits), the quality gates with their counts, the requirements (hrx-loom, GGUF pin) and
// whether the card's performance section was re-measured. Numbers come only from the ledger and the finish's evidence.
// hf_push_dev.py --message-file takes it (first line: the title; the rest: the description; it appends provenance).
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import type { Ledger, LedgerEntry } from "./ledger.ts";
import { buildCommand } from "./companion.ts";
import { readEvents } from "./events.ts";
import type { Runner } from "./exec.ts";
import { sdkIdentity } from "./sdkcheck.ts";

const WORDS: Record<string, string> = {
  dec_tps: "decode",
  code_tps: "code decode",
  pf2k_tps: "prefill at 2k",
  pf8k_tps: "prefill at 8k",
  pf32k_tps: "prefill at 32k",
  pf64k_tps: "prefill at 64k",
  dec32k_tps: "decode at 32k context",
  dec64k_tps: "decode at 64k context",
  c4_tps: "4-stream throughput",
};
export const words = (m: string) => WORDS[m] ?? m.replace(/_tps$/, "").replace(/_/g, " ");
export const pct = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(1)}%`;
const isFix = (r: LedgerEntry) => (!!r.verdict?.startsWith("fix") && !r.verdict.startsWith("fix not kept")) || !!(r as any).perfExempt;
const kept = (r: LedgerEntry) => r.verdict === "better" || isFix(r);

/**
 * Measured gains of a kept trial, largest first: from the harness's "kept" event ("t58 lever: pf2k_tps +0.49%, ..."),
 * written from the trial's own A/B, else its kept lever rows.
 */
export function gainsOf(ledger: Ledger, label: string, events: Array<{ type: string; text: string }> = []): Array<{ metric: string; pct: number }> {
  const ev = events.filter((e) => e.type === "kept" && e.text.startsWith(`${label} `)).at(-1)?.text;
  const levers = ledger.query({ kind: "lever" }).filter((e) => e.outcome === "kept" && (e.evidence ?? "").startsWith(`${label} `));
  const text = ev ?? levers.map((l) => `${l.evidence ?? ""} ${l.reason ?? ""}`).join(" ");
  const out = new Map<string, number>();
  for (const m of text.matchAll(/\b(\w+_tps) ([+-]\d+(?:\.\d+)?)%/g)) if (!out.has(m[1])) out.set(m[1], Number(m[2]));
  return [...out].map(([metric, p]) => ({ metric, pct: p })).filter((g) => g.pct > 0).sort((a, b) => b.pct - a.pct);
}

/** What a change does, in its author's words without queue or trial ids: its first clause. */
export function plain(text: string | undefined, max = 120): string {
  // Ids: trials t12, stack entries s3, queue items q19 (two digits or more: q4/q8 are quantization formats), rounds r2.1.
  const id = String.raw`\b(?:[ts]\d+|q\d{2,}|r\d+\.\d+)\b`;
  let s = (text ?? "").replace(new RegExp(String.raw`\([^()]*${id}[^()]*\)`, "g"), "").replace(new RegExp(`${id}[:,]?`, "g"), "");
  s = s.replace(/\s+/g, " ").replace(/\s+([,.;:])/g, "$1").trim();
  const first = (s.match(/^.*?[.!?;](\s|$)/)?.[0]?.trim() ?? s).split(/ (?:via|while|because|so that) /)[0].replace(/[;,.]$/, "");
  const one = first.length > max ? `${first.slice(0, max - 1).replace(/\s+\S*$/, "")}…` : first;
  return one.replace(/sweet/gi, "good");
}

/** Gate lines with counts from a finish directory (gates.json and the gates_*.log files). */
export function qualityLines(finishdir: string | undefined): string[] {
  if (!finishdir) return ["Quality: no finish evidence found for this package."];
  let g: any;
  try {
    g = JSON.parse(fs.readFileSync(path.join(finishdir, "gates.json"), "utf-8"));
  } catch {
    return ["Quality: no finish evidence found for this package."];
  }
  const log = (n: string) => {
    try {
      return fs.readFileSync(path.join(finishdir, `gates_${n}.log`), "utf-8");
    } catch {
      return "";
    }
  };
  const lastJson = (text: string, key: string) => {
    for (const line of text.trim().split("\n").reverse()) {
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
    const turns = t.match(/(\d+) turns, (\d+) failing/);
    if (turns) return `${Number(turns[1]) - Number(turns[2])}/${turns[1]}`;
    return undefined;
  };
  const gates = Object.entries(g.gates ?? {}) as Array<[string, { pass?: boolean }]>;
  const parts = gates.filter(([n]) => n !== "spec").map(([n, v]) => `${n.replace(/_/g, " ")} ${v.pass ? "pass" : "FAIL"}${count(n) ? ` (${count(n)})` : ""}`);
  const spec = log("spec");
  const ident = spec.match(/(\d+)\/(\d+) completions identical/);
  const seeded = spec.match(/seed-for-seed (\d+)\/(\d+)/);
  const lines = [`Quality: gates at LEVEL=${g.level ?? "?"}: ${parts.join(", ")}.`];
  if (g.gates?.spec) {
    lines.push(`Self-consistency (drafted == undrafted, seed for seed): ${g.gates.spec.pass ? "pass" : "FAIL"}${ident ? `, ${ident[1]}/${ident[2]} completions identical` : ""}${seeded ? `, sampled ${seeded[1]}/${seeded[2]}` : ""}.`);
  }
  const ca = g.context_admit;
  if (ca?.tokens && ca?.context) lines.push(`Context admission: ${ca.admitted ? "admitted" : "NOT admitted"} ${ca.tokens.toLocaleString("en-US")}/${ca.context.toLocaleString("en-US")} tokens.`);
  return lines;
}

/** The GGUF source pin in the package's model.json: "<repository>@<revision>". */
export function sourcePin(pubDir: string): string | undefined {
  let m: any;
  try {
    m = JSON.parse(fs.readFileSync(path.join(pubDir, "model.json"), "utf-8"));
  } catch {
    return undefined;
  }
  let found: string | undefined;
  const walk = (o: any) => {
    if (found || !o || typeof o !== "object") return;
    if (typeof o.repository === "string" && typeof o.revision === "string") found = `${o.repository}@${o.revision}`;
    for (const v of Object.values(o)) walk(v);
  };
  walk(m);
  return found;
}

/** The newest finish directory of this champion's package that passed (its DONE file). */
export function finishDirOf(cfg: LoomConfig, label: string, pkg?: string): string | undefined {
  const root = path.join(cfg.workspace, cfg.finish.dir);
  let best: { dir: string; t: number } | undefined;
  for (const d of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    if (!d.startsWith(`${label}-`)) continue;
    try {
      const done = JSON.parse(fs.readFileSync(path.join(root, d, "DONE"), "utf-8"));
      if (done.verdict !== "PASS" || (pkg && done.pkg && done.pkg !== path.basename(pkg))) continue;
      const t = fs.statSync(path.join(root, d, "DONE")).mtimeMs;
      if (!best || t > best.t) best = { dir: path.join(root, d), t };
    } catch {
      // no DONE: not a finished run
    }
  }
  return best?.dir;
}

/** What the package needs: built on the current SDK, "X or newer"; built on an older one, "X (also runs on Y)". */
export function needs(built: string | undefined, current: string | undefined): string {
  if (!built) return "hrx-loom (version not recorded)";
  const cmp = (a: string, b: string) => {
    const x = a.split(".").map(Number);
    const y = b.split(".").map(Number);
    for (let k = 0; k < Math.max(x.length, y.length); k++) if ((x[k] ?? 0) !== (y[k] ?? 0)) return (x[k] ?? 0) - (y[k] ?? 0);
    return 0;
  };
  const older = !!current && cmp(built, current) < 0;
  return older ? `hrx-loom ${built} (also runs on ${current})` : `hrx-loom ${built} or newer`;
}

/**
 * Kept trials the champion does not contain: its first-parent history of "champion tN:" commits replayed, where
 * "champion tP: restored" drops everything kept after tP (a demotion), a git revert of "champion tN:" drops tN, and a
 * trial whose champion commit is neither on that history nor after it was dropped too. qwen35 dev 721983b8 (t70) was titled
 * "Faster prefill at 8k (+8.3%), prefill at 2k (+6.9%)": t68's gains, demoted to t62 before t70 was built. Empty when
 * the workspace has no such history (nothing is dropped then).
 */
export function droppedTrials(workspace: string, champion: string): Set<string> {
  const git = (args: string[]) => spawnSync("git", args, { cwd: workspace, encoding: "utf-8", maxBuffer: 64 << 20 });
  const dropped = new Set<string>();
  const head = git(["log", "--all", "--format=%H", "-1", "--grep", `^champion ${champion}:`]);
  if (head.status !== 0 || !head.stdout.trim()) return dropped;
  const log = git(["log", "--first-parent", "--reverse", "--format=%s", head.stdout.trim()]);
  if (log.status !== 0) return dropped;
  let lineage: string[] = [];
  for (const s of log.stdout.split("\n")) {
    const rv = /^Revert "champion (t\d+):/.exec(s);
    if (rv) {
      lineage = lineage.filter((x) => x !== rv[1]);
      dropped.add(rv[1]);
      continue;
    }
    const m = /^champion (t\d+):( restored\b)?/.exec(s);
    if (!m) continue;
    const at = lineage.lastIndexOf(m[1]);
    if (m[2] && at >= 0) {
      for (const x of lineage.splice(at + 1)) dropped.add(x);
      continue;
    }
    if (at < 0) lineage.push(m[1]);
    dropped.delete(m[1]);
  }
  // Later champions (descendants of this one) are not dropped: they come after it.
  const later = git(["log", "--all", "--format=%s", "--ancestry-path", `^${head.stdout.trim()}`]);
  const on = new Set([...lineage, ...(later.status === 0 ? later.stdout.split("\n").map((s) => /^champion (t\d+):/.exec(s)?.[1]).filter((x): x is string => !!x) : [])]);
  const all = git(["log", "--all", "--format=%s", "--grep", "^champion t[0-9]*:"]);
  for (const s of all.status === 0 ? all.stdout.split("\n") : []) {
    const m = /^champion (t\d+):/.exec(s);
    if (m && !on.has(m[1])) dropped.add(m[1]);
  }
  return dropped;
}

/**
 * The kept changes a release lists: since the previous release of that target, up to the champion, newest first;
 * never one the champion does not contain (droppedTrials).
 */
export function releaseChanges(ledger: Ledger, champion: string, target: "dev" | "main", dropped: ReadonlySet<string> = new Set()): { changes: LedgerEntry[]; prev?: LedgerEntry; champRow?: LedgerEntry } {
  const rows = ledger.query({ kind: "variant" });
  const champRow = rows.filter((r) => r.label === champion).at(-1);
  const prev = ledger.query({ kind: "task" }).filter((r) => r.label === `release-${target}` && r.verdict === "PASS" && r.evidence !== champion).at(-1);
  const since = prev?.ts ?? "";
  const upTo = champRow?.ts ?? "\uffff";
  return { changes: rows.filter((r) => kept(r) && !r.verdict?.startsWith("baseline") && !dropped.has(r.label ?? "") && r.ts > since && r.ts <= upTo).reverse(), prev, champRow };
}

/**
 * Corrections to an earlier release of a target, printed in the next one (a Hugging Face commit cannot be rewritten):
 * one per line in stateDir/release/corrections-<target>.md, removed once a release of that target is pushed.
 */
export const correctionsFile = (cfg: LoomConfig, target: "dev" | "main") => path.join(cfg.stateDir, "release", `corrections-${target}.md`);
export function pendingCorrections(cfg: LoomConfig, target: "dev" | "main"): string[] {
  try {
    return fs.readFileSync(correctionsFile(cfg, target), "utf-8").split("\n").map((l) => l.trim().replace(/^- /, "")).filter(Boolean);
  } catch {
    return [];
  }
}
export function clearCorrections(cfg: LoomConfig, target: "dev" | "main"): void {
  fs.rmSync(correctionsFile(cfg, target), { force: true });
}

export interface HfMessageInput {
  cfg: LoomConfig;
  ledger: Ledger;
  champion: string;
  target: "dev" | "main";
  pubDir: string;
  finishdir?: string;
  maxChars?: number;
  /** Plain one-sentence descriptions by trial (lib/hfmessage.ts plainSummaries), used before the mechanism. */
  summaries?: Record<string, string>;
}

export function hfMessage(i: HfMessageInput): string {
  const { cfg, ledger, champion } = i;
  const events = readEvents(cfg.stateDir);
  const { changes, prev, champRow } = releaseChanges(ledger, champion, i.target, droppedTrials(cfg.workspace, champion));
  // The gain per metric since the previous release: each kept change's measured gain, chained (as status shows).
  const chain = new Map<string, number>();
  for (const r of changes) for (const g of gainsOf(ledger, r.label ?? "", events)) chain.set(g.metric, (chain.get(g.metric) ?? 1) * (1 + g.pct / 100));
  // A trade's losses count against their metrics too.
  for (const r of changes) for (const l of ((r as any).trade?.losses ?? []) as Array<{ metric: string; pct: number }>) chain.set(l.metric, (chain.get(l.metric) ?? 1) * (1 - l.pct / 100));
  const top = [...chain].map(([m, f]) => [m, (f - 1) * 100] as [string, number]).sort((a, b) => b[1] - a[1]);
  const fixes = changes.some(isFix);
  let title = "";
  for (let n = Math.min(3, top.length); n >= 0; n--) {
    const ph = top.slice(0, n).map(([m, p]) => `${words(m)} (${pct(p)})`);
    const gains = ph.length ? `Faster ${ph.length > 1 ? `${ph.slice(0, -1).join(", ")} and ${ph.at(-1)}` : ph[0]}` : "";
    title = [gains, fixes ? (gains ? "correctness fixes" : "Correctness fixes") : ""].filter(Boolean).join(", ") || "Maintenance release: no measured speed change";
    if (title.length <= 100) break;
  }
  const lines: string[] = [];
  for (const r of changes) {
    const g = gainsOf(ledger, r.label ?? "", events).slice(0, 3);
    const area = isFix(r) ? "Correctness fix" : g.length ? `Faster ${words(g[0].metric)}` : "Faster";
    const own = (r as any).summary || i.summaries?.[r.label ?? ""];
    // A plain summary is used as written (one sentence); only a mechanism is cut to its first clause.
    const sentence = (t: string) => (t.replace(/\s+/g, " ").trim().match(/^.*?[.!?](\s|$)/)?.[0] ?? t).trim().replace(/[.]$/, "").replace(/sweet/gi, "good");
    const what = `${area}: ${own ? sentence(own) : plain((r as any).mechanism || r.hypothesis) || "a kept change"}`;
    const lost = (r as any).trade?.losses?.length ? `; trade-off: ${(r as any).trade.losses.map((l: { metric: string; pct: number }) => `${words(l.metric)} ${pct(-l.pct)}`).join(", ")}` : "";
    const gain = (isFix(r) ? "kept for correctness, not speed" : g.length ? `measured ${g.map((x) => `${words(x.metric)} ${pct(x.pct)}`).join(", ")}` : "measured faster on its primary metrics") + lost;
    const cr = [...new Map((r.credits ?? []).map((c) => [c.ref ?? c.url, c])).values()].slice(0, 2).map((c) => `technique from ${c.author ?? "?"} (${c.ref ?? c.url})`);
    lines.push(`- ${what} (${gain}${cr.length ? `; ${cr.join("; ")}` : ""})`);
  }
  const head = `Changes since ${prev ? `the previous ${i.target} release ${String((prev as any).sha ?? prev.evidence ?? "").slice(0, 12)}` : "the main release"}, newest first:`;
  const ran = (() => {
    try {
      return JSON.parse(fs.readFileSync(path.join(i.finishdir ?? "", "stages-sdk.json"), "utf-8"))["gates-full"];
    } catch {
      return undefined;
    }
  })();
  // The SDK the gates ran on (the finish's record), else the one the champion was measured on (its ledger row), else
  // the configured venv's.
  const measured = champRow?.conditions?.sdk as string | undefined;
  const sdk = ran ?? (measured && measured !== "unknown" ? { hrx_loom: measured } : sdkIdentity(cfg.venv));
  const pin = sourcePin(i.pubDir);
  const card = (() => {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(i.finishdir ?? "", "card_inputs.json"), "utf-8"));
      if (j.perf === "current") return "Card: performance re-measured on these programs.";
    } catch {
      // no record of the card inputs: not re-measured as far as this release knows
    }
    return "Card: performance section pending re-measurement for these programs.";
  })();
  const corrections = pendingCorrections(cfg, i.target);
  const tail = [
    ...(corrections.length ? ["", "Corrections:", ...corrections.map((c) => `- ${c}`)] : []),
    "",
    ...qualityLines(i.finishdir),
    "",
    `Requirements: ${needs(sdk?.hrx_loom, sdkIdentity(cfg.venv)?.hrx_loom)}${pin ? `; GGUF source ${pin}` : ""}.`,
    card,
  ];
  const max = i.maxChars ?? 2000;
  let shown = lines.length;
  const body = () => [head, ...lines.slice(0, shown), ...(shown < lines.length ? [`- and ${lines.length - shown} earlier change(s)`] : []), ...tail].join("\n");
  while (shown > 1 && title.length + 2 + body().length > max) shown--;
  return `${title}\n\n${body()}\n`.replace(/sweet/gi, "good");
}

/** A rewrite keeps the source's numbers and adds none, names no trial or queue id, and is one short line. */
export function faithful(source: string, out: string): boolean {
  const nums = (t: string) => new Set(t.match(/\d+(?:\.\d+)?/g) ?? []);
  const src = nums(source);
  return !!out && out.length <= 220 && !out.includes("\n") && [...nums(out)].every((x) => src.has(x)) && !/\b(?:[ts]\d+|q\d{2,})\b/.test(out) && !/sweet/i.test(out);
}

/**
 * Plain one-sentence descriptions of kept changes that have no loom_try summary, rewritten from their mechanism by a
 * Sonnet companion at release time (config hfMessage.rewrite "sonnet"; one batched call, cached by trial in
 * stateDir/release-summaries.json). A rewrite that is not faithful (a number added or changed, an id, too long) is
 * dropped and the line falls back to the stripped mechanism. Numbers and credits are never taken from the rewrite.
 */
export async function plainSummaries(run: Runner, cfg: LoomConfig, ledger: Ledger, labels: string[]): Promise<Record<string, string>> {
  const file = path.join(cfg.stateDir, "release-summaries.json");
  let cache: Record<string, string> = {};
  try {
    cache = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    // none yet
  }
  const rewrite = (cfg as any).hfMessage?.rewrite;
  if (!rewrite || rewrite === "off") return cache;
  const rows = ledger.query({ kind: "variant" });
  const todo = labels
    .map((l) => ({ l, r: rows.filter((x) => x.label === l).at(-1) }))
    .filter(({ l, r }) => r && kept(r) && !(r as any).summary && !cache[l] && ((r as any).mechanism || r.hypothesis))
    .map(({ l, r }) => ({ l, src: String((r as any).mechanism || r!.hypothesis) }));
  if (!todo.length) return cache;
  const brief = [
    "Rewrite each numbered description of a change to an LLM inference engine as ONE plain sentence (at most 25 words) for readers of a Hugging Face model page who are not GPU experts: what it does and why it makes the model faster or more exact.",
    "Rules: do not add any number that is not in its description, and do not change any number; no variable, kernel, trial or queue names; no marketing words.",
    "Answer with exactly one line per item, in the form `N: sentence`, and nothing else.",
    "",
    ...todo.map((t, k) => `${k + 1}: ${t.src.replace(/\s+/g, " ").slice(0, 1200)}`),
  ].join("\n");
  const isClaude = rewrite === "sonnet";
  const c = isClaude
    ? { name: "release-notes", kind: "claude" as const, model: "sonnet", tools: [], timeoutS: 180 }
    : { name: "release-notes", kind: "pi" as const, model: rewrite === "on" ? cfg.piModel : String(rewrite), effort: "low", tools: [], timeoutS: 180 };
  if (!c.model) throw new Error('hfMessage.rewrite "on" needs piModel in loom-distro.json');
  const spec = buildCommand(c as any, cfg.workspace, isClaude ? {} : { noContext: true, prompt: "Rewrite the numbered items in the input above." });
  const r = await run(spec.cmd, spec.args, { input: brief, timeoutMs: c.timeoutS * 1000, cwd: cfg.workspace, env: spec.env }).catch(() => undefined);
  if (!r || r.code !== 0) return cache;
  for (const line of r.stdout.split("\n")) {
    const m = line.match(/^\s*(\d+)\s*:\s*(.+?)\s*$/);
    const t = m ? todo[Number(m[1]) - 1] : undefined;
    if (t && faithful(t.src, m![2])) cache[t.l] = m![2];
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(cache, null, 1)}\n`);
  return cache;
}
