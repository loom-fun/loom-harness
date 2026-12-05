// Attribution of external ideas (harness_tasks/attribution_20261125.md, user rule 2026-11-25): loom_try credits are
// recorded on the trial and go into the champion commit with the lead's; CREDITS.md in the workspace gets a section
// the harness keeps up to date on each champion change, between markers, never touching the hand-written rest; and a
// trial whose text mentions an outside source without credits gets a note (never a refusal).
import * as fs from "node:fs";
import * as path from "node:path";
import type { Ledger, LedgerEntry } from "./ledger.ts";
import { creditLine, leadStates } from "./leads.ts";

export interface Credit {
  url: string;
  author?: string;
  ref?: string;
  license?: string;
  date?: string;
}

/** Credits of one trial: its lead's and its own (loom_try credits), one per url. */
export function mergeCredits(...lists: Array<Credit[] | undefined>): Credit[] {
  const out = new Map<string, Credit>();
  for (const l of lists) for (const c of l ?? []) if (c?.url && !out.has(c.url)) out.set(c.url, c);
  return [...out.values()];
}

/** The champion commit's credit trailer: "Technique from ..." for the lead's and the trial's own credits. */
export function creditsTrailer(stateDir: string, lead: string | undefined, own: Credit[] | undefined): string {
  const fromLead = lead ? leadStates(stateDir).get(lead)?.lead.credits : undefined;
  const all = mergeCredits(fromLead, own);
  if (!all.length) return "";
  return `\n\nTechnique from ${all.map(creditLine).join("; ")}${lead && fromLead ? ` (lead ${lead})` : ""}`;
}

const KNOWN = [
  "vLLM", "SGLang", "llama.cpp", "ggml", "gufo", "hipfire", "ninfer", "strixite", "unsloth",
  "FlashAttention", "flash-attn", "TensorRT", "ExLlama", "MLC", "Triton", "CUTLASS", "rocWMMA",
  "composable_kernel", "Medusa", "EAGLE", "intuit", "feather-attn", "EVICT", "DSpark",
  "HipKittens", "aiter", "MagicDec", "TriForce",
];

/** What in a trial's text points at someone else's work (a URL, arXiv, a #number, a known engine), if anything. */
export function externalMentions(text: string): string[] {
  const hits = new Set<string>();
  for (const m of text.matchAll(/https?:\/\/[^\s)>\]"']+/g)) hits.add(m[0]);
  for (const m of text.matchAll(/\barXiv[:\s]*\d{4}\.\d{4,5}|\barXiv\b/gi)) hits.add(m[0]);
  for (const m of text.matchAll(/(?:^|[\s(])((?:[\w.-]+(?:\/[\w.-]+)?)?#\d{2,6})\b/g)) hits.add(m[1]);
  for (const k of KNOWN) if (new RegExp(`(^|[^\\w])${k.replace(/[.+]/g, "\\$&")}([^\\w]|$)`, "i").test(text)) hits.add(k);
  return [...hits];
}

/** A note for a trial without credits whose text mentions outside work; undefined when it has credits or mentions none. */
export function creditHint(texts: string[], credits: Credit[] | undefined): string | undefined {
  if (credits?.length) return undefined;
  const hits = externalMentions(texts.filter(Boolean).join("\n"));
  if (!hits.length) return undefined;
  return `attribution: this trial mentions ${hits.slice(0, 4).join(", ")} but has no credits; if the idea came from someone else's work, pass loom_try credits [{url, author, ref}] next time (it goes into the champion commit and CREDITS.md)`;
}

export interface UncreditedTrial {
  label: string;
  mentions: string[];
  lead?: string;
}

/**
 * Kept champion trials up through `championLabel` that reference a borrowed idea (via `lead` or external mentions in
 * lever/hypothesis/mechanism/summary) without any `credits` on the trial record AND not already accounted for by label
 * in the hand-written portion of `<workspace>/CREDITS.md`.
 */
export function uncreditedBorrowedTrials(ledger: Ledger, workspace: string, championLabel?: string): UncreditedTrial[] {
  const creditsFile = path.join(workspace, "CREDITS.md");
  let handWritten = "";
  if (fs.existsSync(creditsFile)) {
    const cur = fs.readFileSync(creditsFile, "utf-8");
    const i = cur.indexOf(START);
    const j = cur.indexOf(END);
    handWritten = i >= 0 && j > i ? cur.slice(0, i) + cur.slice(j + END.length) : cur;
  }
  const kept = ledger
    .query({ kind: "variant" })
    .filter((r: LedgerEntry) => r.verdict === "better" || r.verdict?.startsWith("fix"));
  const out: UncreditedTrial[] = [];
  for (const r of kept) {
    const label = String(r.label ?? "");
    const hasCredits = Array.isArray(r.credits) && r.credits.some((c) => Boolean(c?.url));
    if (!hasCredits) {
      const lead = typeof (r as any).lead === "string" && (r as any).lead.trim() ? String((r as any).lead).trim() : undefined;
      const text = [
        (r as any).lever,
        r.hypothesis,
        (r as any).mechanism,
        (r as any).summary,
      ]
        .filter((x): x is string => typeof x === "string" && x.length > 0)
        .join("\n");
      const mentions = externalMentions(text);
      if (lead || mentions.length) {
        const accountedInFile = label && handWritten && new RegExp(`(^|[^\\w])${label.replace(/[.+]/g, "\\$&")}([^\\w]|$)`, "i").test(handWritten);
        if (!accountedInFile) out.push({ label, mentions: mentions.slice(0, 4), ...(lead ? { lead } : {}) });
      }
    }
    if (championLabel && label === championLabel) break;
  }
  return out;
}

/** Actionable refusal message when `loomFinish` finds uncredited borrowed ideas in the champion chain. */
export function formatUncreditedRefusal(missing: UncreditedTrial[]): string {
  const items = missing.map((m) => {
    const why = [m.lead ? `lead ${m.lead}` : "", m.mentions.length ? `mentions ${m.mentions.join(", ")}` : ""].filter(Boolean).join("; ");
    return `${m.label} (${why})`;
  });
  return `Finish refused: ${missing.length} kept champion trial(s) with borrowed idea(s) have no credit record: ${items.join(" | ")}. Record credits on the trial (loom_try credits [{url, author, ref}]) or attribute/mark original in CREDITS.md before finishing.`;
}

const START = "<!-- harness:credits:start (kept up to date by the harness on each champion change; edit above, not inside) -->";
const END = "<!-- harness:credits:end -->";

/** The harness's section: kept trials with credits whose sources the hand-written part does not name yet. */
export function harnessCreditsSection(ledger: Ledger, handWritten: string): string {
  const kept = ledger.query({ kind: "variant" }).filter((r: LedgerEntry) => (r.verdict === "better" || r.verdict?.startsWith("fix (")) && r.credits?.length);
  const lines: string[] = [];
  for (const r of kept) {
    const fresh = (r.credits ?? []).filter((c) => !handWritten.includes(c.url));
    if (!fresh.length) continue;
    const what = String((r as any).summary || r.hypothesis || r.label).replace(/\s+/g, " ").slice(0, 140);
    lines.push(`- ${r.label}: ${what} — ${fresh.map((c) => `${c.author ?? "unknown"}, [${c.ref ?? c.url}](${c.url})${c.license ? `, ${c.license}` : ""}`).join("; ")}`);
  }
  return [START, "", "## Recorded by the harness (from trial credits; not yet in the table above)", "", ...(lines.length ? lines : ["- none"]), "", END].join("\n");
}

/** Extract Markdown table data rows (excluding header & separator rows) from a CREDITS.md file. */
export function creditsTableRows(md: string): string[] {
  const rows: string[] = [];
  for (const raw of md.split(/\r?\n/)) {
    const ln = raw.trim();
    if (!ln.startsWith("|")) continue;
    if (/^\|\s*[-:]+(?:\s*\|\s*[-:]+)+\s*\|?$/.test(ln)) continue;
    if (/^\|\s*Technique\b/i.test(ln)) continue;
    rows.push(ln);
  }
  return rows;
}

/**
 * Release-verifier no-shrinkage check: every table row in the workspace CREDITS.md at the shipped commit
 * MUST appear in the pushed CREDITS.md (prevents truncated/4-line CREDITS.md regressions).
 */
export function verifyCreditsNoShrinkage(
  expectedMd: string,
  pushedMd: string,
): { ok: true; checked: number } | { ok: false; missing: string[]; checked: number } {
  const expected = creditsTableRows(expectedMd);
  const pushedSet = new Set(creditsTableRows(pushedMd));
  const missing = expected.filter((row) => !pushedSet.has(row));
  return missing.length ? { ok: false, missing, checked: expected.length } : { ok: true, checked: expected.length };
}

/**
 * Merge the harness section into CREDITS.md: replace it between its markers, or append it; everything else is left
 * byte for byte. A workspace without one is left alone.
 */
export function writeCreditsFile(workspace: string, ledger: Ledger): string {
  const file = path.join(workspace, "CREDITS.md");
  // Only a CREDITS.md that exists is kept up to date here (loom_finish writes the first one, lib/status.ts).
  if (!fs.existsSync(file)) return file;
  const cur = fs.readFileSync(file, "utf-8");
  const i = cur.indexOf(START);
  const j = cur.indexOf(END);
  const hand = i >= 0 && j > i ? cur.slice(0, i) + cur.slice(j + END.length) : cur;
  const section = harnessCreditsSection(ledger, hand);
  const next = i >= 0 && j > i ? `${cur.slice(0, i)}${section}${cur.slice(j + END.length)}` : `${cur.replace(/\s*$/, "")}\n\n${section}\n`;
  if (next !== cur) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, next);
    fs.renameSync(tmp, file);
  }
  return file;
}
