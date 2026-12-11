#!/usr/bin/env node
// Shadow mode for loom_submit (lib/shadow.ts): replay a recipe's keep rule over lanes' past A/B results without running
// anything, and compare with what each lane decided by hand (its lever rows). Read every disagreement before switching
// a lane to the recipe.
//
//   node tools/submit-shadow.mjs --converters FILE.mjs [--converters ...] --recipe RECIPE.json[:KEY] [--out REPORT.md]
//        [--title TEXT] [--json] WORKSPACE...
//
// --converters: a module exporting `converters` (lib/shadow.ts Converter), e.g.
// templates/recipes/qwen4/shadow-converters.mjs. --recipe: a JSON file with `submit.recipes` (or a loom-distro.json), and the
// recipe key (default: "default") whose bench.primary and keep rule are replayed.

import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const { ruleFromRecipe, shadowCounts, shadowItems, shadowReport } = await import("../lib/shadow.ts");
const args = process.argv.slice(2);
const take = (name) => {
  const out = [];
  for (let i = args.indexOf(name); i >= 0; i = args.indexOf(name)) {
    out.push(args[i + 1]);
    args.splice(i, 2);
  }
  return out;
};
const convFiles = take("--converters");
const [recipeArg] = take("--recipe");
const [outFile] = take("--out");
const [title] = take("--title");
const json = args.includes("--json");
const workspaces = args.filter((a) => a !== "--json");
if (!convFiles.length || !recipeArg || !workspaces.length) {
  console.error("usage: node tools/submit-shadow.mjs --converters FILE.mjs --recipe RECIPE.json[:KEY] [--out REPORT.md] [--title TEXT] [--json] WORKSPACE...");
  process.exit(2);
}
const converters = [];
for (const f of convFiles) converters.push(...(await import(pathToFileURL(path.resolve(f)).href)).converters);
const [recipePath, key = "default"] = recipeArg.split(/:(?=[^\\/]+$)/);
const recipeJson = JSON.parse(fs.readFileSync(recipePath, "utf-8"));
const recipe = (recipeJson.submit?.recipes ?? recipeJson.recipes)?.[key];
if (!recipe) {
  console.error(`no submit.recipes.${key} in ${recipePath}`);
  process.exit(2);
}
const rule = ruleFromRecipe(recipe);
const items = shadowItems(workspaces.map((w) => path.resolve(w)), converters, rule);
if (json) {
  console.log(JSON.stringify({ rule, strict: shadowCounts(items, "strict"), lenient: shadowCounts(items, "lenient") }, null, 2));
} else {
  const report = shadowReport(items, { rule, title });
  if (outFile) {
    fs.writeFileSync(outFile, report);
    console.log(`wrote ${outFile}`);
  }
  const s = shadowCounts(items, "strict");
  console.log(`${s.levers} lever rows, ${s.replayed} with pairs: agree ${s.agree}, disagree ${s.disagree}, recipe inconclusive ${s.recipeInconclusive}, lane undecided ${s.laneUndecided}`);
  if (!outFile) console.log(report);
}
