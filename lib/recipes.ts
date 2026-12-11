/**
 * Cross-project recipe memory (round-3 review, neon C5): 8+ overseer interventions only reminded a lane of a win a
 * sibling project already had (qwen4 <-> qwen38dual, q4 -> q6). A kept lever note appends one line (what, where, gain,
 * conditions) to a file every project shares, and loom_status lists other workspaces' recipes for the same kernel family
 * or the same model family among its next ideas. Deliberately small: no extraction model, no ranking beyond that.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import { hotSpots } from "./creativity.ts";
import type { Ledger } from "./ledger.ts";
import { gainOf, kernelStem, labelled, leverFamily, stemsMatch } from "./levernotes.ts";
import { readState } from "./state.ts";

export interface Recipe {
  ts: string;
  project?: string;
  workspace: string;
  model: string;
  modelFamily: string;
  lever: string;
  what: string;
  /** Kernel stems (lib/levernotes.ts kernelStem). */
  where: string[];
  gainPct?: number;
  conditions?: string;
}

type RecipeCfg = Pick<LoomConfig, "workspace" | "model" | "recipes">;

/** The shared file, or undefined when off. Under LOOM_DISTRO_TEST only an explicit file is used, never the user's. */
export function recipesFile(cfg: Pick<LoomConfig, "workspace" | "recipes">, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!cfg.recipes.enabled) return undefined;
  if (cfg.recipes.file) return path.resolve(cfg.workspace, cfg.recipes.file.replace(/^~(?=\/|$)/, os.homedir()));
  if (env.LOOM_DISTRO_TEST === "1") return undefined;
  return path.join(os.homedir(), ".cache", "loom-kb", "recipes.jsonl");
}

/** "Qwen4-35B-A3B" -> qwen4, "Qwen3.8-Flash-Next-dual" -> qwen3.8. */
export function modelFamily(model: string): string {
  const m = /^[a-z]+\d+(?:\.\d+)?/.exec(model.toLowerCase());
  return m ? m[0] : (model.toLowerCase().split(/[^a-z0-9.]+/)[0] ?? "");
}

/** Append the recipe of a kept lever. */
export function recordRecipe(cfg: RecipeCfg, o: { lever: string; text: string; gainPct?: number; ts: string }, env: NodeJS.ProcessEnv = process.env): Recipe | undefined {
  const file = recipesFile(cfg, env);
  if (!file) return undefined;
  const text = o.text.replace(/\s+/g, " ").trim();
  const gain = gainOf({ gainPct: o.gainPct, reason: text });
  const conditions = labelled(o.text, "HELD-FIXED");
  const r: Recipe = {
    ts: o.ts,
    ...(env.LOOM_MAIL_PROJECT ? { project: env.LOOM_MAIL_PROJECT } : {}),
    workspace: path.basename(cfg.workspace),
    model: cfg.model,
    modelFamily: modelFamily(cfg.model),
    lever: o.lever.replace(/\s+/g, " ").trim().slice(0, 120),
    what: (/^.*?[.!?](?=\s|$)/.exec(text)?.[0] ?? text).slice(0, 200),
    where: leverFamily(o.lever, o.text).stems,
    ...(gain !== undefined ? { gainPct: gain } : {}),
    ...(conditions ? { conditions } : {}),
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(r)}\n`);
  return r;
}

export function readRecipes(file: string | undefined): Recipe[] {
  if (!file) return [];
  try {
    return fs
      .readFileSync(file, "utf-8")
      .split("\n")
      .flatMap((l) => {
        try {
          const r = JSON.parse(l) as Recipe;
          return r?.workspace && r.lever ? [r] : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/**
 * Other workspaces' recipes for this lane: the same kernel family as its recent levers, ideas or hot spots first, then
 * the same model family; newest first.
 */
export function matchingRecipes(cfg: RecipeCfg & Pick<LoomConfig, "stateDir">, ledger: Ledger, max = 3): Array<{ recipe: Recipe; why: string }> {
  const all = readRecipes(recipesFile(cfg)).filter((r) => r.workspace !== path.basename(cfg.workspace));
  if (!all.length) return [];
  const mine = new Set<string>();
  for (const e of ledger.read().slice(-200)) {
    if (e.kind === "lever" || (e.kind === "note" && e.noteKind === "idea")) for (const k of e.family ?? []) if (k.startsWith("@")) mine.add(k.slice(1));
  }
  for (const f of hotSpots(ledger, readState(cfg.stateDir).champion?.label).slice(0, 8)) for (const k of f.kernels) { const s = kernelStem(k); if (s) mine.add(s); }
  const fam = modelFamily(cfg.model);
  const scored = all.flatMap((r) => {
    const stem = r.where.find((w) => [...mine].some((m) => stemsMatch(m, w)));
    if (stem) return [{ recipe: r, why: `same kernel family @${stem}`, rank: 0 }];
    if (fam && r.modelFamily === fam) return [{ recipe: r, why: `same model family ${fam}`, rank: 1 }];
    return [];
  });
  scored.sort((a, b) => a.rank - b.rank || b.recipe.ts.localeCompare(a.recipe.ts));
  return scored.slice(0, max).map(({ recipe, why }) => ({ recipe, why }));
}

export function formatRecipe(m: { recipe: Recipe; why: string }): string {
  const r = m.recipe;
  const gain = r.gainPct !== undefined ? ` +${r.gainPct}%` : "";
  return `recipe from ${r.project ? `${r.project}/` : ""}${r.workspace} (${m.why}${gain}): ${r.lever}: ${r.what}${r.where.length ? ` [@${r.where.join(", @")}]` : ""}${r.conditions ? ` (held: ${r.conditions})` : ""}`;
}
