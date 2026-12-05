/**
 * Scouts: find techniques other people have published or shipped, check them against their source, and add them to
 * the lead inbox (lib/leads.ts) while the optimization runs (docs/borrowing-ideas.md).
 *
 * Searching and fetching are plain code (`gh`), not a model browsing with tools: the pilot's failures (gateway
 * errors mid-browse, a context overflow, a content-filter block) all came from tool loops, and keeping the fetched
 * text is what makes the checks possible. A cheap model only reads, in three text-in, text-out steps:
 *   plan     the hot kernels of the champion's profile -> short search terms per kernel
 *   extract  one source -> lead cards in prose, each with verbatim quotes from the source
 *   verify   a fresh context: does the card say what the source says, and does it fit this device?
 * Between extract and verify, code checks that every quote is in the source and that the card holds no code.
 * Credits come from the GitHub API, never from the model. Each source is recorded once done, so a run that dies
 * resumes where it stopped and a later run looks only at new sources.
 *
 * The fetched text is kept (scout/sources/), for the clean-room check at loom_try: added lines that match a source
 * the scouts read are flagged.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import type { Brief } from "./research.ts";
import type { Runner } from "./exec.ts";
import { type Lead, type Provenance, addLeads, checkLead, leadStates } from "./leads.ts";
import type { LeverClass, Opportunity } from "./opportunity.ts";

export interface Source {
  url: string;
  kind: "pr" | "repo" | "file";
  repo: string;
  number?: number;
  /** kind file: the file in the repository. */
  path?: string;
  title: string;
  /** The research search it answers (lib/research.ts), if a brief directed it. */
  searchRef?: string;
}

export interface Fetched {
  text: string;
  provenance: Provenance;
}

export interface Hotspot {
  kernel: string;
  sharePct: number;
  queries: string[];
  /** Set for an opportunity that is not one kernel (draft acceptance, host overhead, prefill). */
  lever?: LeverClass;
  /** From a research brief: why it is searched, where to look, and its brief/search id. */
  why?: string;
  repos?: string[];
  paths?: string[];
  searchRef?: string;
}

export interface ScoutDeps {
  cfg: LoomConfig;
  run: Runner;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  now?: () => Date;
}

const dirOf = (cfg: LoomConfig) => path.join(cfg.stateDir, "scout");
const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/* ------------------------------------------------------------------------------------------ */
/* the model                                                                                   */

const FILTERED = /content[_ ]?filter|jailbreak|content management policy|ResponsibleAIPolicyViolation/i;

/**
 * One text-in, text-out call to the scout model, with no tools. Gateway errors retry with backoff; a content-filter
 * refusal retries once with a neutral preface (the pilot's one block was on wording about disassembly), then fails.
 */
export async function ask(d: ScoutDeps, prompt: string): Promise<string> {
  const { cfg, run } = d;
  const sleep = d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  if (!cfg.scout.model) throw new Error("set scout.model in loom-distro.json (a cheap model, e.g. a DeepSeek Flash model in pi's provider/id form)");
  const args = ["--print", "--no-session", "-ne", "-nt", "-ns", "-nc", "--no-mcp", "--model", cfg.scout.model, "--thinking", cfg.scout.thinking, "Do the task in the input above."];
  let reworded = false;
  let last = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    const input = reworded ? `This is routine performance-engineering research on public open-source code.\n\n${prompt}` : prompt;
    const r = await run("pi", args, { input, timeoutMs: cfg.scout.timeoutS * 1000, env: { PI_SUBAGENT_DEPTH: "1" } });
    if (r.code === 0 && r.stdout.trim()) return r.stdout;
    last = (r.timedOut ? `timed out after ${cfg.scout.timeoutS}s` : `exit ${r.code}: ${(r.stderr || r.stdout).trim().slice(-300)}`);
    if (FILTERED.test(r.stderr + r.stdout)) {
      if (reworded) break;
      reworded = true;
      continue;
    }
    // A request the gateway rejects (a bad model id or setting) fails the same way every time: say so at once.
    if (/^\s*4(?!29)\d\d\b/m.test(r.stderr + r.stdout)) break;
    await sleep(5000 * 2 ** attempt);
  }
  throw new Error(`scout model failed: ${last}`);
}

/** The JSON value in a model reply: the whole reply, a fenced block, or the outermost brackets. */
export function parseJson(text: string): unknown {
  const tries = [text.trim(), /```(?:json)?\s*\n([\s\S]*?)```/.exec(text)?.[1]];
  for (const open of ["[", "{"]) {
    const close = open === "[" ? "]" : "}";
    const a = text.indexOf(open);
    const b = text.lastIndexOf(close);
    if (a >= 0 && b > a) tries.push(text.slice(a, b + 1));
  }
  for (const t of tries) {
    if (!t) continue;
    try {
      return JSON.parse(t);
    } catch {
      // next
    }
  }
  return undefined;
}

/* ------------------------------------------------------------------------------------------ */
/* plan                                                                                        */

/** Short search terms for each hot kernel. Kernel names are internal ("g_ink_moe_gu_nvfp4"); searches need words. */
export async function plan(d: ScoutDeps, top: Array<{ name: string; sharePct: number }>, levers: Opportunity[] = []): Promise<Hotspot[]> {
  // The largest opportunities that are not one kernel (lib/opportunity.ts) are searched for too: they can be worth
  // more than any kernel (the Inkling run's drafting acceptance).
  const items = [...top.map((k) => ({ name: k.name, sharePct: k.sharePct })), ...levers.map((o) => ({ name: `${o.lever}: ${o.target} (${o.why})`, sharePct: o.boundPct, lever: o.lever }))];
  if (!items.length) return [];
  const prompt = [
    `Model: ${d.cfg.model}. Device: ${d.cfg.scout.deviceTerms.join(", ") || "unknown"}.`,
    "The largest opportunities in an LLM inference engine: hot kernels by share of GPU time, and levers that are not one",
    "kernel, by the most they could give end to end:",
    ...items.map((k) => `- ${k.name}: ${k.sharePct.toFixed(0)}%`),
    "",
    "For each, give 2 to 4 short search terms (one or two words each, as people name such work in pull request titles:",
    'e.g. "mmvq", "mxfp4", "moe gemv", "flash attention", "speculative decoding", "draft acceptance") to find other',
    'people\'s work on it. Reply with JSON only: {"hotspots": [{"kernel": "<the item exactly as given>", "queries": ["...", "..."]}]}',
  ].join("\n");
  const j = parseJson(await ask(d, prompt)) as { hotspots?: Array<{ kernel?: string; queries?: unknown }> } | undefined;
  const out: Hotspot[] = [];
  for (const k of items) {
    const h = j?.hotspots?.find((x) => x.kernel === k.name);
    const queries = Array.isArray(h?.queries) ? h!.queries.map(String).filter((q) => q.trim() && q.length <= 40).slice(0, 4) : [];
    if (queries.length) out.push({ kernel: k.name, sharePct: k.sharePct, queries, ...("lever" in k ? { lever: k.lever } : {}) });
  }
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* search and fetch                                                                            */

async function gh(run: Runner, args: string[]): Promise<string> {
  const r = await run("gh", args, { timeoutMs: 120_000 });
  if (r.code !== 0) throw new Error(`gh ${args.slice(0, 3).join(" ")}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  return r.stdout;
}

/**
 * Candidate sources, best vein first: repositories that name the device (from-scratch engines for the same
 * hardware), then pull requests in the configured repositories that name the device, then ones matching the hot
 * kernels' terms. Sources already looked at (seen.jsonl) are left out.
 */
export async function search(d: ScoutDeps, hotspots: Hotspot[], extraQueries: string[] = []): Promise<Source[]> {
  const { cfg, run } = d;
  const n = String(cfg.scout.perSearch);
  const seen = seenUrls(cfg);
  const out = new Map<string, Source>();
  const add = (s: Source) => {
    if (!seen.has(s.url) && !out.has(s.url)) out.set(s.url, s);
  };
  // GitHub allows 30 searches a minute: pace them, and wait out a rate limit once instead of skipping the search.
  const sleep = d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  let first = true;
  const tryGh = async (args: string[]) => {
    for (let attempt = 0; ; attempt++) {
      if (!first) await sleep(SEARCH_GAP_MS);
      first = false;
      try {
        return JSON.parse(await gh(run, args)) as any[];
      } catch (e) {
        const msg = (e as Error).message;
        if (/rate limit/i.test(msg) && attempt === 0) {
          d.log?.("search rate limit: waiting a minute");
          await sleep(61_000);
          continue;
        }
        d.log?.(`search failed, skipped: ${msg.slice(0, 160)}`);
        return [];
      }
    }
  };
  for (const term of cfg.scout.deviceTerms) {
    for (const r of await tryGh(["search", "repos", term, "--json", "fullName,url,description", "--limit", n])) {
      add({ url: r.url, kind: "repo", repo: r.fullName, title: r.description ?? r.fullName });
    }
  }
  // A brief's searches first, each in its own repositories (reference implementations of the technique): the files
  // it names, the repositories themselves, and their pull requests matching its terms.
  const directed = hotspots.filter((h) => h.searchRef);
  for (const h of directed) {
    for (const p of h.paths ?? []) {
      const [repo, file] = [p.slice(0, p.indexOf(":")), p.slice(p.indexOf(":") + 1)];
      add({ url: `https://github.com/${repo}/blob/HEAD/${file}`, kind: "file", repo, path: file, title: `${repo}: ${file}`, searchRef: h.searchRef });
    }
    for (const repo of h.repos ?? []) {
      add({ url: `https://github.com/${repo}`, kind: "repo", repo, title: repo, searchRef: h.searchRef });
      for (const q of h.queries) {
        for (const p of await tryGh(["search", "prs", q, "--repo", repo, "--json", "number,title,url", "--limit", n])) {
          add({ url: p.url, kind: "pr", repo, number: p.number, title: p.title, searchRef: h.searchRef });
        }
      }
    }
  }
  const queries = [...cfg.scout.deviceTerms, ...extraQueries, ...hotspots.flatMap((h) => h.queries)];
  for (const repo of cfg.scout.repos) {
    for (const q of queries) {
      for (const p of await tryGh(["search", "prs", q, "--repo", repo, "--json", "number,title,url", "--limit", n])) {
        add({ url: p.url, kind: "pr", repo, number: p.number, title: p.title, searchRef: directed.find((h) => h.queries.includes(q))?.searchRef });
      }
    }
  }
  return [...out.values()];
}

export const SEARCH_GAP_MS = 2100;

const repoInfo = new Map<string, { license: string; owner: string; pushed?: string }>();

async function repoMeta(run: Runner, repo: string) {
  if (!repoInfo.has(repo)) {
    const j = JSON.parse(await gh(run, ["api", `repos/${repo}`, "--jq", "{l: .license.spdx_id, o: .owner.login, p: .pushed_at}"]));
    repoInfo.set(repo, { license: j.l || "NOASSERTION", owner: j.o, pushed: j.p });
  }
  return repoInfo.get(repo)!;
}

const CODE_FILE = /\.(hip|cu|cuh|cpp|cc|c|h|hpp|py|cl|comp|glsl|wgsl|metal|s|asm|mlir|ll)$/i;

/** The text a model reads for one source, and its provenance from the API. PRs include their diff, capped. */
export async function fetchSource(d: ScoutDeps, s: Source, terms: string[]): Promise<Fetched> {
  const { run, cfg } = d;
  const cap = cfg.scout.maxSourceChars;
  const meta = await repoMeta(run, s.repo);
  if (s.kind === "pr") {
    const j = JSON.parse(await gh(run, ["pr", "view", String(s.number), "--repo", s.repo, "--json", "title,body,author,createdAt,mergedAt,state,comments"]));
    const diff = await gh(run, ["pr", "diff", String(s.number), "--repo", s.repo]).catch(() => "");
    const comments = (j.comments ?? []).map((c: any) => `--- comment by ${c.author?.login ?? "?"}\n${c.body}`).join("\n\n");
    const head = `# ${s.repo}#${s.number}: ${j.title} (${j.state}${j.mergedAt ? ", merged" : ""})\n\n${j.body ?? ""}\n\n${comments}`;
    const text = `${head.slice(0, Math.floor(cap * 0.6))}\n\n# diff\n${diff}`.slice(0, cap);
    return { text, provenance: { url: s.url, author: j.author?.login, license: meta.license, ref: `${s.repo}#${s.number}`, date: (j.mergedAt || j.createdAt || "").slice(0, 10) } };
  }
  if (s.kind === "file") {
    const body = await gh(run, ["api", `repos/${s.repo}/contents/${s.path}`, "-H", "Accept: application/vnd.github.raw"]);
    return { text: `# ${s.repo}: ${s.path}\n\n${body}`.slice(0, cap), provenance: { url: s.url, author: meta.owner, license: meta.license, ref: `${s.repo}:${s.path}`, date: (meta.pushed ?? "").slice(0, 10) } };
  }
  const readme = await gh(run, ["api", `repos/${s.repo}/readme`, "-H", "Accept: application/vnd.github.raw"]).catch(() => "");
  const tree = (await gh(run, ["api", `repos/${s.repo}/git/trees/HEAD?recursive=1`, "--jq", ".tree[] | select(.type == \"blob\") | .path"]).catch(() => ""))
    .split("\n")
    .filter(Boolean);
  const words = terms.flatMap((t) => t.toLowerCase().split(/\s+/)).filter((w) => w.length >= 3);
  const code = tree.filter((p) => CODE_FILE.test(p));
  // Reference implementations document their technique: docs matching the terms come first.
  const docs = tree.filter((p) => /\.md$/i.test(p) && /doc/i.test(p) && words.some((w) => p.toLowerCase().includes(w)));
  const picked = [...docs.slice(0, 2), ...code.filter((p) => words.some((w) => p.toLowerCase().includes(w))), ...code.filter((p) => /kernel/i.test(p))].filter((p, i, a) => a.indexOf(p) === i).slice(0, 4);
  const files: string[] = [];
  for (const p of picked) {
    const body = await gh(run, ["api", `repos/${s.repo}/contents/${p}`, "-H", "Accept: application/vnd.github.raw"]).catch(() => "");
    if (body) files.push(`# file ${p}\n${body.slice(0, Math.floor(cap / 4))}`);
  }
  const text = [`# ${s.repo}: ${s.title}`, readme.slice(0, Math.floor(cap / 3)), `# files\n${code.slice(0, 200).join("\n")}`, ...files].join("\n\n").slice(0, cap);
  return { text, provenance: { url: s.url, author: meta.owner, license: meta.license, ref: s.repo, date: (meta.pushed ?? "").slice(0, 10) } };
}

/* ------------------------------------------------------------------------------------------ */
/* extract and verify                                                                          */

export interface Card {
  title: string;
  kernel?: string;
  lever?: string;
  expectedGain?: { metric: string; pct: number | [number, number] };
  /** Does it keep the model's output exactly (lossless), per the source? */
  exact?: "exact" | "lossy" | "unknown";
  /** The hardware the source measured on, as it says. */
  hardware?: string;
  idea: string;
  mechanism?: string;
  preconditions?: string;
  evidence?: string;
  quotes: string[];
}

const deviceBlock = (cfg: LoomConfig) => (cfg.scout.deviceFacts ? `Device facts (the target hardware):\n${cfg.scout.deviceFacts}` : "");

export async function extract(d: ScoutDeps, f: Fetched, hotspots: Hotspot[]): Promise<Card[]> {
  const prompt = [
    "You read other people's GPU kernel work to find techniques worth trying in a different engine.",
    `We optimize LLM inference for ${d.cfg.model}. What we are looking for (hot kernels and research questions):`,
    ...(hotspots.length ? hotspots.map((h) => (h.searchRef ? `- ${h.kernel} (why: ${h.why ?? "?"}; about: ${h.queries.join(", ")})` : `- ${h.kernel} (${h.sharePct}% of GPU time; about: ${h.queries.join(", ")})`)) : ["- (no profile yet)"]),
    deviceBlock(d.cfg),
    "",
    "From the source below, write up to 3 lead cards: concrete techniques (or measured negative results) that could",
    "speed up kernels like ours or answer the questions. Each card is prose only: never include code, only words and at most a one-line",
    "formula. A checker will compare every card with the source, so idea, mechanism, preconditions and evidence must",
    "say only what the source says: do not add our kernels, our device's numbers, or reasons the source does not give.",
    "Fields:",
    "  title: short name of the technique;",
    '  kernel: which item above (kernel or question, exactly as written) it answers, or "" (our mapping; the only field that is not the source\'s);',
    "  idea: what the source does, in two or three sentences; mechanism: why the source says it is faster, or \"\";",
    "  preconditions: what it needs, per the source, or \"\";",
    "  evidence: the gain the source reports, with its conditions (hardware, model, sizes), or \"none reported\";",
    "  lever: kernel, acceptance (speculative-decoding draft acceptance), overhead (launches, host work), prefill or other;",
    '  expectedGain: only if the source MEASURED tokens per second end to end on a model run, before and after:',
    '  {"metric": "dec_tps" or "pf8k_tps", "pct": [low, high]} from those measurements. Omit it for kernel-only timings,',
    "  bytes or bandwidth ratios, estimates and projections;",
    "  hardware: the GPU (and backend) the source measured on, as it names it, or \"\";",
    '  exact: "lossy" if it changes the model\'s outputs at all: weights requantized to fewer bits (int4, int8, GPTQ, AWQ,',
    "  FP8, NVFP4 from a higher-precision model), KV-cache or activation quantization, pruning (experts, layers, heads),",
    "  sparse or approximate attention, approximate math, a changed sampling procedure; \"exact\" if the outputs stay",
    '  the same (faster kernels on the same numbers, fusion, scheduling, lossless speculative decoding); "unknown" otherwise;',
    "  quotes: 1 to 3 passages of at most one sentence each, copied character for character from the source, that",
    "  support the idea and the evidence.",
    "Reply with a JSON array only ([] if nothing in it would help).",
    "",
    "--- source ---",
    f.text,
  ].join("\n");
  const j = parseJson(await ask(d, prompt));
  return Array.isArray(j) ? (j.filter((c) => c && typeof c === "object" && c.title && c.idea) as Card[]) : [];
}

/**
 * The strongest signs, in a card's own words, that a technique changes the model's outputs: a backstop for when the
 * extractor and the checker both miss it (the Inkling scouts announced "int4 dense layers via GPTQ GEMM, +69%").
 * Decoding a format the model already has (a Q8_0 or NVFP4 dequant kernel) is not on the list.
 */
export function lossySignal(text: string): string | undefined {
  const m = /\b(GPTQ|AWQ|re-?quantiz\w*|quantiz\w* (?:the )?(?:weights|kv|activations)|int[48] (?:weights|dense|layers|lm[_ ]head|gemm)|(?:fp8|int8|int4|q4|q8) kv|kv[- ]cache quantiz\w*|prun\w*|sparse attention|approximate attention|top-k attention|lossy)\b/i.exec(text);
  return m?.[0];
}

/**
 * Measured on hardware like ours? A gain from a different class (a V100 with cuBLAS, from a smaller baseline) does not
 * transfer: it stays in the card's evidence for the ranker to weigh, but it is not an expected gain here, so it raises
 * no high-value announcement (the Inkling scouts announced a V100 prefill-chunk +29.9%).
 */
export function comparableHardware(cfg: LoomConfig, text: string | undefined): boolean {
  if (!text?.trim()) return false;
  const terms = [...cfg.scout.deviceTerms, ...cfg.scout.comparableHardware].filter(Boolean);
  return terms.some((t) => new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s*"), "i").test(text));
}

/**
 * An existing card for the same technique from the same place: the same repository (or source) and most of the same
 * words (the Inkling scouts added ninfer-3090's DSpark as a new card beside one that credited its PR). One source can
 * hold several techniques, so the same URL alone is not a duplicate.
 */
export function duplicateOf(stateDir: string, url: string, card: Pick<Card, "title" | "idea">, minOverlap = 0.3): string | undefined {
  const repo = /github\.com\/([^/]+\/[^/#?]+)/.exec(url)?.[1]?.toLowerCase();
  const words = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
  const mine = words(`${card.title} ${card.idea}`);
  for (const s of leadStates(stateDir).values()) {
    const urls = s.lead.credits.map((c) => c.url);
    const sameRepo = urls.includes(url) || (repo && urls.some((u) => /github\.com\/([^/]+\/[^/#?]+)/.exec(u)?.[1]?.toLowerCase() === repo));
    if (!sameRepo) continue;
    const theirs = words(`${s.lead.title} ${s.lead.idea}`);
    const inter = [...mine].filter((w) => theirs.has(w)).length;
    if (inter / Math.max(1, new Set([...mine, ...theirs]).size) >= minOverlap) return s.lead.id;
  }
  return undefined;
}

/** An expected gain counts only when the card's evidence is a measured throughput, not a ratio or a projection. */
export const measuredThroughput = (evidence: string | undefined) => !!evidence && /\d[\d.,]*\s*(tok(en)?s?\s*\/\s*s|t\/s|tok\/s|tps)\b/i.test(evidence) && !/\b(estimat|project|expect|theoretical|would|could)\w*/i.test(evidence);

const norm = (s: string) => s.toLowerCase().replace(/[`*_>#]/g, "").replace(/\s+/g, " ").trim();

/** Quotes that are not in the source. A card needs at least one quote, and every quote must be found. */
export function missingQuotes(c: Card, text: string): string[] | undefined {
  const quotes = (Array.isArray(c.quotes) ? c.quotes : []).map(String).filter((q) => q.trim());
  if (!quotes.length) return ["(no quotes)"];
  const hay = norm(text);
  const missing = quotes.filter((q) => !hay.includes(norm(q).replace(/^\.\.\.|\.\.\.$/g, "").trim()));
  return missing.length ? missing : undefined;
}

export interface Verdict {
  faithful: boolean;
  lossless: boolean;
  fit: "applies" | "adapt" | "no";
  why: string;
}

export async function verify(d: ScoutDeps, c: Card, f: Fetched): Promise<Verdict> {
  // The kernel and lever mappings and the exactness class are ours, not the source's: the checker judges only what
  // the card says the source says (a live run dropped two cards as unfaithful for "adding" a prefill lever).
  const { quotes: _, kernel: __, lever: ___, exact: ____, ...claim } = c;
  const prompt = [
    "Check a summary of a technique against its source, then judge whether the technique fits a device.",
    "faithful: true if every claim in the summary (gains, numbers, mechanisms, conditions) is stated in the source;",
    "wording may differ. Judge this against the source alone, not the device.",
    "lossless: false if the technique changes the model's outputs at all: weights requantized to fewer bits (int4, int8,",
    "GPTQ, AWQ, FP8 from a higher-precision model), KV-cache or activation quantization, pruning, sparse or approximate",
    "attention, approximate math, a changed sampling procedure; true if the outputs stay exactly the same.",
    "fit: applies if it can be used on the device as described; adapt if it needs changes the device allows (e.g. a",
    "different instruction or tile size); no only if it depends on an instruction or hardware feature the device",
    "lacks. A data format without hardware support (FP4, NVFP4, Q8_0 and the like) can be decoded in software, so a",
    "format alone is not a reason for no. Also no if it changes the model's outputs (fewer bits for weights,",
    "activations or the KV cache than the model has, approximations, accuracy traded for speed): ours must be lossless.",
    deviceBlock(d.cfg),
    "",
    "Answer with JSON only:",
    '{"faithful": true|false, "lossless": true|false, "fit": "applies"|"adapt"|"no", "why": "<one sentence>"}',
    "",
    "--- summary ---",
    JSON.stringify(claim, null, 1),
    "",
    "--- source ---",
    f.text,
  ].join("\n");
  const j = parseJson(await ask(d, prompt)) as Partial<Verdict> | undefined;
  const fit = j?.fit === "applies" || j?.fit === "adapt" ? j.fit : "no";
  return { faithful: j?.faithful === true, lossless: j?.lossless !== false, fit, why: String(j?.why ?? "no verdict") };
}

/* ------------------------------------------------------------------------------------------ */
/* the run                                                                                     */

interface SeenRow {
  url: string;
  ts: string;
  outcome: string;
  leads?: string[];
  file?: string;
}

function seenRows(cfg: LoomConfig): SeenRow[] {
  try {
    return fs.readFileSync(path.join(dirOf(cfg), "seen.jsonl"), "utf-8").split("\n").filter(Boolean).flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

const seenUrls = (cfg: LoomConfig) => new Set(seenRows(cfg).map((r) => r.url));

function markSeen(cfg: LoomConfig, row: Omit<SeenRow, "ts">, now: () => Date): void {
  fs.mkdirSync(dirOf(cfg), { recursive: true });
  fs.appendFileSync(path.join(dirOf(cfg), "seen.jsonl"), JSON.stringify({ ...row, ts: now().toISOString() }) + "\n");
}

export interface ScoutReport {
  sources: number;
  added: string[];
  dropped: string[];
  errors: string[];
}

/**
 * The whole pipeline. Each source is fetched, extracted, checked and its leads added before the next one starts, so
 * leads reach the running session as they pass, and a run that stops loses at most the source in progress.
 */
export async function scout(d: ScoutDeps, top: Array<{ name: string; sharePct: number }>, opts: { queries?: string[]; maxSources?: number; levers?: Opportunity[]; brief?: Brief } = {}): Promise<ScoutReport> {
  const { cfg } = d;
  const now = d.now ?? (() => new Date());
  const log = d.log ?? (() => {});
  const rep: ScoutReport = { sources: 0, added: [], dropped: [], errors: [] };
  let hotspots: Hotspot[] = [];
  // A research brief (lib/research.ts) decides what to look for; without one, the scouts plan from the profile.
  if (opts.brief) hotspots = opts.brief.searches.map((s) => ({ kernel: s.question, sharePct: 0, queries: s.terms, lever: s.lever, why: s.why, repos: s.repos, paths: s.paths, searchRef: `${opts.brief!.id}/${s.id}` }));
  else {
    try {
      hotspots = await plan(d, top, opts.levers);
    } catch (e) {
      rep.errors.push(`plan: ${(e as Error).message}`);
    }
  }
  log(`hot spots: ${hotspots.map((h) => `${h.kernel} [${h.queries.join(", ")}]`).join("; ") || "none (searching by device only)"}`);
  const sources = (await search(d, hotspots, opts.queries)).slice(0, opts.maxSources ?? cfg.scout.maxSources);
  log(`${sources.length} new sources`);
  const terms = [...hotspots.flatMap((h) => h.queries), ...(opts.queries ?? [])];
  for (const s of sources) {
    rep.sources++;
    let f: Fetched;
    try {
      f = await fetchSource(d, s, terms);
    } catch (e) {
      rep.errors.push(`${s.url}: ${(e as Error).message}`);
      continue; // not marked seen: a later run tries again
    }
    const file = `${sha(s.url)}.txt`;
    fs.mkdirSync(path.join(dirOf(cfg), "sources"), { recursive: true });
    fs.writeFileSync(path.join(dirOf(cfg), "sources", file), `${s.url}\n${f.text}`);
    let cards: Card[];
    try {
      cards = await extract(d, f, hotspots);
    } catch (e) {
      rep.errors.push(`${s.url}: ${(e as Error).message}`);
      continue;
    }
    const ids: string[] = [];
    for (const [i, c] of cards.entries()) {
      const id = `${s.repo.replace(/[^A-Za-z0-9]+/g, "-")}${s.number ? `-${s.number}` : ""}-${i + 1}`.toLowerCase();
      const drop = (why: string) => {
        rep.dropped.push(`${id} ${c.title}: ${why}`);
        log(`  dropped ${id}: ${why}`);
      };
      const missing = missingQuotes(c, f.text);
      if (missing) {
        drop(`quote not in the source: ${missing[0].slice(0, 80)}`);
        continue;
      }
      const dup = duplicateOf(cfg.stateDir, f.provenance.url, c);
      if (dup) {
        drop(`a duplicate of ${dup} (same source)`);
        continue;
      }
      const lossy = c.exact === "lossy" ? "the extractor classed it lossy" : lossySignal(`${c.title} ${c.idea} ${c.mechanism ?? ""}`);
      if (cfg.scout.lossless && lossy) {
        drop(`changes the model's outputs (${lossy}); this port is lossless`);
        continue;
      }
      const hot = hotspots.find((h) => h.kernel === c.kernel);
      const levers = new Set(["kernel", "acceptance", "overhead", "prefill", "other"]);
      const lever = (levers.has(String(c.lever)) ? c.lever : hot?.lever ?? (hot ? "kernel" : undefined)) as Lead["lever"];
      const lead: Lead = {
        id,
        title: String(c.title),
        idea: String(c.idea),
        mechanism: c.mechanism ? String(c.mechanism) : undefined,
        preconditions: c.preconditions ? String(c.preconditions) : undefined,
        evidence: c.evidence ? String(c.evidence) : undefined,
        hotspot: hot && !hot.lever ? hot.kernel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : undefined,
        lever,
        ...(hot?.searchRef || s.searchRef ? { research: hot?.searchRef ?? s.searchRef } : {}),
        // An estimate only from a measured end-to-end throughput (not a bytes ratio or a projection) on comparable
        // hardware; a malformed one is dropped, not the card.
        ...(c.expectedGain && measuredThroughput(c.evidence) && comparableHardware(cfg, `${c.hardware ?? ""} ${c.evidence ?? ""}`) && !checkLead({ id: "x", title: "x", idea: "x", credits: [{ url: "x" }], expectedGain: c.expectedGain }) ? { expectedGain: c.expectedGain } : {}),
        credits: [f.provenance],
      };
      const bad = checkLead(lead);
      if (bad) {
        drop(bad);
        continue;
      }
      let v: Verdict;
      try {
        v = await verify(d, c, f);
      } catch (e) {
        rep.errors.push(`${id}: ${(e as Error).message}`);
        continue;
      }
      if (!v.faithful) {
        drop(`not what the source says: ${v.why}`);
        continue;
      }
      if (cfg.scout.lossless && !v.lossless) {
        drop(`changes the model's outputs, per the checker: ${v.why}`);
        continue;
      }
      if (v.fit === "no") {
        drop(`does not fit the device: ${v.why}`);
        continue;
      }
      lead.fit = v.fit;
      // A measured gain that applies as is ranks above one to adapt or one with nothing measured.
      lead.priority = v.fit === "applies" && lead.evidence && !/^none/i.test(lead.evidence) ? 2 : 3;
      const r = addLeads(cfg.stateDir, [lead], now);
      ids.push(...r.added);
      rep.added.push(...r.added);
      for (const a of r.added) log(`  lead ${a}: ${lead.title} (${v.fit}; credit ${f.provenance.author ?? "?"})`);
    }
    markSeen(cfg, { url: s.url, outcome: `${cards.length} cards, ${ids.length} leads`, leads: ids, file }, now);
  }
  return rep;
}

/* ------------------------------------------------------------------------------------------ */
/* clean room                                                                                  */

/**
 * Added lines of a change that also appear in text the scouts fetched. The agent works from prose cards and should
 * never have the source's code; a run of matching lines means it does, and a human should look before it ships.
 * `added` is the change's added lines in order, with "" between hunks. Short and trivial lines are ignored.
 */
export function overlap(cfg: LoomConfig, added: string[], minRun = 3, minTotal = 6): { flagged: boolean; matched: number; longestRun: number; urls: string[] } {
  const lineKey = (l: string) => {
    const t = l.replace(/\s+/g, " ").trim();
    return t.length >= 20 && /[A-Za-z]/.test(t) && !/^(#\s*include|#\s*pragma|import |from \S+ import|using namespace)/.test(t) ? t : undefined;
  };
  const index = new Map<string, string>();
  const dir = path.join(dirOf(cfg), "sources");
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return { flagged: false, matched: 0, longestRun: 0, urls: [] };
  }
  for (const f of files) {
    const [url, ...lines] = fs.readFileSync(path.join(dir, f), "utf-8").split("\n");
    for (const l of lines) {
      const k = lineKey(l.replace(/^[+-]/, ""));
      if (k && !index.has(k)) index.set(k, url);
    }
  }
  let matched = 0;
  let run = 0;
  let longestRun = 0;
  const urls = new Set<string>();
  for (const l of added) {
    const k = lineKey(l);
    if (!k) {
      if (l === "") run = 0; // a hunk boundary ends a run; a short line inside one does not
      continue;
    }
    const url = index.get(k);
    if (url) {
      matched++;
      run++;
      urls.add(url);
      longestRun = Math.max(longestRun, run);
    } else run = 0;
  }
  return { flagged: longestRun >= minRun || matched >= minTotal, matched, longestRun, urls: [...urls] };
}
