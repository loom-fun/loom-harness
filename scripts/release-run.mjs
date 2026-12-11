// A release recipe's run (lib/releaserecipe.ts, docs/submit.md "Release"): its steps for one commit, as far as they may
// go (publish steps only with an approval). Prints only the outcome, so the job's end (loom-release-*) carries it.
//
//   node release-run.mjs WORKSPACE [RECIPE] [COMMIT]

const [ws, recipe, commit] = process.argv.slice(2);
if (!ws) {
  console.error("usage: release-run.mjs WORKSPACE [RECIPE] [COMMIT]");
  process.exit(2);
}
const fs = await import("node:fs");
const path = await import("node:path");
const { loadConfig } = await import("../lib/config.ts");
const { defaultRunner } = await import("../lib/exec.ts");
const { Git } = await import("../lib/git.ts");
const { loadTransports } = await import("../lib/transport.ts");
const { runRelease } = await import("../lib/releaserecipe.ts");

const cfg = loadConfig(ws);
await loadTransports();
const progress = path.join(cfg.stateDir, "submit", "releases", "run.log");
fs.mkdirSync(path.dirname(progress), { recursive: true });
const r = await runRelease({ cfg, git: new Git(defaultRunner, cfg.submit.repo, cfg.source), run: defaultRunner, log: (s) => fs.appendFileSync(progress, s) }, { ...(recipe ? { recipe } : {}), ...(commit ? { commit } : {}) });
console.log(r.text);
process.exit(r.status === "released" || r.status === "awaiting-approval" ? 0 : 1);
