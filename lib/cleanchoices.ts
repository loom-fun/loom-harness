/**
 * Publishable champions (quality.cleanChoices). A package built with registered generator choices set in the caller's
 * environment (a trial's env knob such as GEMM_M256_XCLAMP=1) records llm_config.json generator.dirty_choices, and the
 * publish tools refuse it (t58 could not be pushed). When such a trial is kept, the harness registers its knobs in the
 * knowledge base's model node (skills/loom-kb/model/<slug>, scripts/loom/register_choices.py, the trial's measured result
 * as evidence), rebuilds the package from the frozen source (the build must pass --slug <slug>), checks the rebuild is
 * clean and byte-identical in model.json and every program, and makes it the champion's package. Whatever fails, the keep
 * stands and an "unpublishable" event says what to do.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import { type Runner, tailText } from "./exec.ts";
import type { Git } from "./git.ts";
import { HARNESS_ROOT } from "./config.ts";

/** The registered choices a package's build took from the caller's environment ([] when clean or unknown). */
export function dirtyChoices(pkg: string): string[] {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(pkg, "llm_config.json"), "utf-8"));
    const d = c?.generator?.dirty_choices;
    return Array.isArray(d) ? d.map(String) : [];
  } catch {
    return [];
  }
}

const files = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const a = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(a, r);
      else out.push(r);
    }
  };
  walk(dir, "");
  return out.sort();
};
const digest = (f: string) => {
  const s = fs.lstatSync(f);
  return s.isSymbolicLink() ? `link:${fs.readlinkSync(f)}` : crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
};

/**
 * Files that differ between two builds of the same source, ignoring llm_config.json (its provenance block is what changes)
 * and what is written into a package after its build: the deployment files (model_*.json beside model.json), and the
 * finish's card (info.json, README.md, REPORT.md copied in, gen/ removed: card-evidence), none of which the server loads.
 */
export function programDiff(a: string, b: string): string[] {
  const keep = (f: string) => f !== "llm_config.json" && !/^model_.+\.json$/.test(f) && !f.endsWith(".build.log") && !["info.json", "README.md", "REPORT.md"].includes(f) && !f.startsWith("gen/");
  const fa = files(a).filter(keep);
  const fb = files(b).filter(keep);
  return [...new Set([...fa, ...fb])].filter((f) => !fa.includes(f) || !fb.includes(f) || digest(path.join(a, f)) !== digest(path.join(b, f)));
}

/**
 * The knowledge base the clean rebuild reads: quality.cleanChoices.kb, else the LOOM_KB_ROOT the build command sets (qwen35
 * builds from its pinned ref/skills_<rev>/skills/loom-kb: registering in the default left t13, t16 and t17 "still dirty"),
 * else skillsDir/loom-kb.
 */
export function cleanKb(cfg: LoomConfig): string {
  if (cfg.quality.cleanChoices.kb) return cfg.quality.cleanChoices.kb;
  const m = /(?:^|\s)LOOM_KB_ROOT=("[^"]+"|'[^']+'|\S+)/.exec(cfg.commands.build ?? "");
  if (m) {
    const v = m[1].replace(/^["']|["']$/g, "").split("{workspace}").join(cfg.workspace);
    if (!/[{}$]/.test(v)) return path.resolve(cfg.workspace, v);
  }
  return path.join(cfg.skillsDir, "loom-kb");
}

export interface CleanDeps {
  cfg: LoomConfig;
  git: Git;
  run: Runner;
  /** Run a command template with these placeholder values (the trial's runTemplate: env, cwd, timeout). */
  runTemplate: (tpl: string, extra: Record<string, string>) => Promise<{ code: number; stdout: string; stderr: string }>;
}

export type CleanResult = { ok: true; pkg: string; set: Record<string, unknown> } | { ok: false; why: string };

/** Register the kept trial's dirty choices and rebuild its package clean (see the module comment). */
export async function makeClean(d: CleanDeps, trial: string, commit: string, hash: string, env: Record<string, string>, pkg: string, evidence: string): Promise<CleanResult> {
  const { cfg } = d;
  const dirty = dirtyChoices(pkg);
  if (!dirty.length) return { ok: true, pkg, set: {} };
  const slug = cfg.quality.cleanChoices.slug;
  if (!slug) return { ok: false, why: "quality.cleanChoices.slug is not set" };
  if (!cfg.commands.build?.includes("--slug")) return { ok: false, why: "commands.build does not pass --slug, so the knowledge base's model node cannot apply" };
  const kb = cleanKb(cfg);
  const envFile = path.join(cfg.stateDir, `clean-${trial}.env.json`);
  fs.writeFileSync(envFile, JSON.stringify(env));
  let set: Record<string, unknown> = {};
  let undo: { node: string; set: Record<string, unknown>; prev: Record<string, unknown> } | undefined;
  try {
    const reg = await d.run(cfg.python, [path.join(HARNESS_ROOT, "scripts", "loom", "register_choices.py"), "--kb", kb, "--slug", slug, "--env-json", envFile, "--keys", dirty.join(","), "--evidence", evidence], { cwd: cfg.workspace, timeoutMs: 120_000 });
    if (reg.code !== 0) return { ok: false, why: `registering ${dirty.join(", ")} in ${kb}/model/${slug} failed: ${tailText(reg.stderr || reg.stdout, 400)}` };
    try {
      const out = JSON.parse(reg.stdout.trim().split("\n").at(-1) ?? "{}");
      set = out.set ?? {};
      if (out.node && out.prev) undo = { node: out.node, set, prev: out.prev };
    } catch {
      // the registration happened; the printed summary is only informative
    }
  } finally {
    fs.rmSync(envFile, { force: true });
  }
  // What a demotion or decline needs to take this registration back out (unregisterChoices).
  if (undo) writeUndo(cfg, trial, { ...undo, evidence });
  const clean = path.join(path.dirname(pkg), crypto.createHash("sha256").update(`${hash}:clean`).digest("hex").slice(0, 10));
  const src = path.join(cfg.stateDir, "trees", `${trial}-clean`);
  try {
    fs.rmSync(clean, { recursive: true, force: true });
    await d.git.exportTo(commit, src);
    const r = await d.runTemplate(cfg.commands.build!, { pkg: clean, src });
    if (r.code !== 0) return { ok: false, why: `the clean rebuild failed: ${tailText(r.stderr || r.stdout, 400)}` };
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
  }
  const still = dirtyChoices(clean);
  if (still.length) return { ok: false, why: `the rebuild is still dirty (${still.join(", ")}): the model node did not apply` };
  const diff = programDiff(pkg, clean);
  if (diff.length) return { ok: false, why: `the rebuild differs from the measured package in ${diff.slice(0, 5).join(", ")}${diff.length > 5 ? ", ..." : ""}: not swapped` };
  return { ok: true, pkg: clean, set };
}

interface KbUndo {
  node: string;
  evidence: string;
  set: Record<string, unknown>;
  prev: Record<string, unknown>;
}
const undoFile = (cfg: LoomConfig, trial: string) => path.join(cfg.stateDir, "kb-rules", `${trial}.json`);
function writeUndo(cfg: LoomConfig, trial: string, u: KbUndo): void {
  fs.mkdirSync(path.dirname(undoFile(cfg, trial)), { recursive: true });
  fs.writeFileSync(undoFile(cfg, trial), JSON.stringify(u, null, 1));
}

interface Rule {
  set?: Record<string, unknown>;
  when?: unknown;
  evidence?: string;
}

/**
 * Take a trial's cleanChoices registration back out of the model node (a demotion or a decline): t68 was demoted by hand,
 * its "prefill.gdn.fused2: true" stayed in the qwen35 node, and every later build without GDN_FUSED2 took the WY prefill
 * pair (t74, t75, t94 rejected by the lint for it). With the record makeClean keeps (kb-rules/<trial>.json), each key goes
 * back to its previous value in its rule (absent: removed; a rule left empty: removed) unless a later keep changed it, and
 * the trial's evidence is dropped. Without one, only rules whose sole evidence is the trial are removed; a rule it shares
 * with other trials is reported for a manual edit. The node is backed up first (scope.json.bak-unregister-<trial>).
 */
export function unregisterChoices(cfg: LoomConfig, trial: string): { changed: string[]; manual: string[]; node?: string } {
  const rec: KbUndo | undefined = (() => {
    try {
      return JSON.parse(fs.readFileSync(undoFile(cfg, trial), "utf-8"));
    } catch {
      return undefined;
    }
  })();
  const slug = cfg.quality.cleanChoices.slug;
  const node = rec?.node ?? (slug ? path.join(cleanKb(cfg), "model", slug, "scope.json") : undefined);
  const out = { changed: [] as string[], manual: [] as string[], ...(node ? { node } : {}) };
  if (!node || !fs.existsSync(node)) return out;
  const raw = fs.readFileSync(node, "utf-8");
  const doc = JSON.parse(raw) as { choices?: Rule[] };
  const mine = (seg: string) => (rec ? seg === rec.evidence : seg.startsWith(`trial ${trial} (`));
  const segs = (r: Rule) => (r.evidence ?? "").split(" | ").filter(Boolean);
  const kept: Rule[] = [];
  for (const rule of doc.choices ?? []) {
    const ev = segs(rule);
    if (!ev.some(mine)) {
      kept.push(rule);
      continue;
    }
    if (rec) {
      for (const [k, v] of Object.entries(rec.set)) {
        if (!rule.set || !(k in rule.set) || rule.when) continue;
        if (JSON.stringify(rule.set[k]) !== JSON.stringify(v)) {
          out.manual.push(`${k}: changed by a later keep (now ${JSON.stringify(rule.set[k])}); left as is`);
          continue;
        }
        const p = rec.prev[k];
        if (p === null || p === undefined) delete rule.set[k];
        else rule.set[k] = p;
        out.changed.push(p === null || p === undefined ? `${k} removed` : `${k} back to ${JSON.stringify(p)}`);
      }
    } else if (ev.every(mine)) {
      out.changed.push(...Object.keys(rule.set ?? {}).map((k) => `${k} removed`));
      continue;
    } else {
      out.manual.push(`a rule setting ${Object.keys(rule.set ?? {}).join(", ")} is shared with other trials (${ev.filter((s) => !mine(s)).map((s) => s.split(" (")[0]).join(", ")}): edit by hand`);
      kept.push(rule);
      continue;
    }
    rule.evidence = ev.filter((s) => !mine(s)).join(" | ");
    if (Object.keys(rule.set ?? {}).length) kept.push(rule);
  }
  if (out.changed.length) {
    fs.writeFileSync(`${node}.bak-unregister-${trial}`, raw);
    doc.choices = kept;
    const tmpf = `${node}.tmp`;
    fs.writeFileSync(tmpf, `${JSON.stringify(doc, null, 1)}\n`);
    fs.renameSync(tmpf, node);
  }
  fs.rmSync(undoFile(cfg, trial), { force: true });
  return out;
}
