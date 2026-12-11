// loom_profile with a recipe (lib/recipeprofile.ts, docs/submit.md "Profile"): runs the recipe's profile step for one
// commit and scenario and prints only the parsed table, so the job's end (job loom-profile-*) wakes the agent with it.
// Progress goes to the profile's run.log, not to the job's output.
//
//   node profile-run.mjs WORKSPACE SCENARIO [RECIPE|-] [COMMIT]

const [ws, scenario, recipe, commit] = process.argv.slice(2);
if (!ws || !scenario) {
  console.error("usage: profile-run.mjs WORKSPACE SCENARIO [RECIPE|-] [COMMIT]");
  process.exit(2);
}
const fs = await import("node:fs");
const path = await import("node:path");
const { loadConfig } = await import("../lib/config.ts");
const { defaultRunner } = await import("../lib/exec.ts");
const { Git } = await import("../lib/git.ts");
const { loadTransports } = await import("../lib/transport.ts");
const { runRecipeProfile } = await import("../lib/recipeprofile.ts");

const cfg = loadConfig(ws);
await loadTransports();
const progress = path.join(cfg.stateDir, "submit", "profiles", "run.log");
fs.mkdirSync(path.dirname(progress), { recursive: true });
const r = await runRecipeProfile(
  { cfg, git: new Git(defaultRunner, cfg.submit.repo, cfg.source), run: defaultRunner, log: (s) => fs.appendFileSync(progress, s) },
  { scenario, ...(recipe && recipe !== "-" ? { recipe } : {}), ...(commit ? { commit } : {}) },
);
console.log(r.text);
process.exit(r.ok ? 0 : 1);
