/**
 * The release recipe (docs/submit.md "Release"): a recipe of kind "release" lists the steps that make a release of one
 * commit (default: the champion): verify the candidate, build the card and artifacts, run the gates, and last the
 * publish steps (a push to a public hub). The harness runs them in order through the recipe's transport; every step
 * must exit 0, and any LOOM_GATE line it prints must pass.
 *
 * Publishing is never automatic. A publish step runs only when this exact commit is approved for this recipe:
 *   - in config: `release.approve` lists the commit (7 to 40 hex characters of it), written there by a person; or
 *   - by a recorded decision `approve release RECIPE COMMIT` (loom-pi decide, or loom-pi submit approve-release, which
 *     the user or an overseer runs).
 * Without one, the run stops before the first publish step as "awaiting approval" and raises a ready-for-release event
 * with the command that approves it. Done steps are marked per commit, so running it again after the approval only
 * runs what is left; a publish step that succeeded is never run again for that commit.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { LoomConfig } from "./config.ts";
import { emitEvent } from "./events.ts";
import type { Runner } from "./exec.ts";
import { readDecisions, recordDecision } from "./orchestrator.ts";
import { parseGates } from "./pairs.ts";
import { type Recipe, parseRecipe } from "./recipe.ts";
import { type Arm, type SessionDeps, recipeSession, waitNote } from "./recipesession.ts";
import { readState } from "./state.ts";
import { relevantLines } from "./submitclass.ts";

export interface ReleaseOutcome {
  status: "released" | "awaiting-approval" | "failed" | "unmeasured";
  text: string;
  commit?: string;
  /** Steps run now, skipped as done before, and the one that failed. */
  ran: string[];
  skipped: string[];
  failedStep?: string;
}

/** The approval decision's words (lib/orchestrator.ts decisions). */
export const approvalText = (recipe: string, commit: string) => `approve release ${recipe} ${commit.slice(0, 12)}`;

/**
 * Is publishing `commit` with recipe `r` approved (pure apart from reading decisions): a config token that is a prefix of
 * the commit, or a recorded decision naming the recipe and a prefix (7+) of the commit.
 */
export function releaseApproval(stateDir: string, r: Pick<Recipe, "name" | "release">, commit: string): { ok: true; by: string } | { ok: false } {
  const token = r.release?.approve.find((a) => a.length >= 7 && commit.startsWith(a));
  if (token) return { ok: true, by: `release.approve ${token} in loom-distro.json` };
  const re = new RegExp(`\\bapprove release ${r.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} ([0-9a-f]{7,40})\\b`, "i");
  for (const d of readDecisions(stateDir).reverse()) {
    const m = re.exec(d.text);
    if (m && commit.startsWith(m[1].toLowerCase())) return { ok: true, by: `decision ${d.id} (${d.ts.slice(0, 16)})` };
  }
  return { ok: false };
}

/** Record an approval (loom-pi submit approve-release): a decision, which also raises a decision event. */
export function approveRelease(cfg: Pick<LoomConfig, "stateDir" | "supervise">, recipe: string, commit: string, by = "user"): string {
  if (!/^[0-9a-f]{7,40}$/.test(commit)) throw new Error(`approve a commit by 7 to 40 hex characters of it (got ${commit})`);
  return recordDecision(cfg, `${approvalText(recipe, commit)} (by ${by})`).id;
}

const markerDir = (cfg: Pick<LoomConfig, "stateDir">, recipe: string, commit: string) => path.join(cfg.stateDir, "submit", "releases", recipe.replace(/[^\w.-]/g, "_"), commit);

/** Run a release recipe for one commit, as far as it may go. */
export async function runRelease(d: SessionDeps & { run: Runner }, o: { recipe?: string; commit?: string }): Promise<ReleaseOutcome> {
  const { cfg, git } = d;
  const empty = { ran: [] as string[], skipped: [] as string[] };
  const name = o.recipe ?? "release";
  const parsed = parseRecipe(cfg, name);
  if ("errors" in parsed) return { ...empty, status: "unmeasured", text: `Not run: ${parsed.errors.join("; ")}.` };
  const r = parsed.recipe;
  if (r.kind !== "release" || !r.release) return { ...empty, status: "unmeasured", text: `Not run: recipe ${name} is not a release recipe (kind "release").` };
  const champ = readState(cfg.stateDir).champion;
  let commit = champ?.commit ?? (await git.head());
  if (o.commit && o.commit !== "champion") {
    const c = await d.run("git", ["rev-parse", "--verify", "-q", `${o.commit}^{commit}`], { cwd: cfg.submit.repo });
    if (c.code !== 0) return { ...empty, status: "unmeasured", text: `Not run: ${o.commit} is not a commit in ${cfg.submit.repo}.` };
    commit = c.stdout.trim();
  }
  if (!commit) return { ...empty, status: "unmeasured", text: "Not run: no champion and no HEAD commit." };
  const label = commit === champ?.commit ? `champion ${champ.label} (${commit.slice(0, 10)})` : commit.slice(0, 10);
  const marks = markerDir(cfg, r.name, commit);
  const dir = path.join(marks, "run");
  fs.mkdirSync(dir, { recursive: true });
  const arm: Arm = { commit, env: commit === champ?.commit ? (champ.env ?? {}) : {}, champion: commit === champ?.commit };
  const champArm: Arm = champ?.commit ? { commit: champ.commit, env: champ.env ?? {}, champion: true } : arm;
  const ses = recipeSession(d, r, { trial: `rel-${commit.slice(0, 8)}`, dir, lever: `release ${r.name}`, champion: champArm, changed: [] });
  const ran: string[] = [];
  const skipped: string[] = [];
  const head = `Release ${r.name} of ${label}`;
  const end = (out: Omit<ReleaseOutcome, "ran" | "skipped" | "commit">): ReleaseOutcome => {
    const w = waitNote(ses.waits, ses.measuredOn);
    return { ...out, commit, ran, skipped, text: [out.text, ...(skipped.length ? [`already done for this commit: ${skipped.join(", ")}`] : []), ...(w ? [`note: ${w}`] : [])].join("\n") };
  };
  const prep = await ses.prepare(arm);
  if (prep && !prep.ok) return end({ status: prep.cls === "infra" || prep.cls === "halt" ? "unmeasured" : "failed", failedStep: "stage/build", text: `${head}: ${prep.cls === "infra" ? "UNMEASURED" : "FAILED"} at stage/build: ${prep.why}\n${relevantLines(prep.tail)}` });
  for (const step of r.release.steps) {
    const marker = path.join(marks, `${step.name}.done`);
    if (fs.existsSync(marker)) {
      skipped.push(step.name);
      continue;
    }
    if (step.publish) {
      const ok = releaseApproval(cfg.stateDir, r, commit);
      if (!ok.ok) {
        const approve = `loom-pi submit approve-release ${r.name} ${commit.slice(0, 12)}`;
        emitEvent(cfg, "ready-for-release", `${head}: every step before publishing passed (${[...skipped, ...ran].join(", ")}); publishing (${r.release.steps.filter((x) => x.publish).map((x) => x.name).join(", ")}) waits for an approval: ${approve}`, { recipe: r.name, commit });
        return end({ status: "awaiting-approval", text: `${head}: AWAITING APPROVAL. Passed: ${[...skipped, ...ran].join(", ") || "nothing before publishing"}. Publishing (${r.release.steps.filter((x) => x.publish).map((x) => x.name).join(", ")}) needs a person: \`${approve}\` (or release.approve in loom-distro.json), then run the release again. An overseer was told (ready-for-release).` });
      }
    }
    const s = await ses.settle(async () => {
      const res = await ses.runStep("release", arm, step.cmd, { name: step.name, where: step.where === "local" ? "local" : "recipe", ...(step.timeoutS ? { timeoutS: step.timeoutS } : {}) });
      const gates = parseGates(res.tail);
      const failing = gates.filter((g) => !g.pass);
      if (res.rc === 0 && !failing.length) return { r: res };
      return { r: res, fail: { step: "release" as const, arm: "candidate" as const, rc: res.rc === 0 ? 1 : res.rc, tail: failing.length ? `${res.tail}\ngate ${failing.map((g) => `${g.name} failed${g.detail ? ` (${g.detail})` : ""}`).join("; ")}` : res.tail } };
    });
    if (!s.ok) {
      const infra = s.cls === "infra" || s.cls === "halt";
      emitEvent(cfg, "release-failed", `${head}: step ${step.name}: ${s.why}`.slice(0, 400), { recipe: r.name, commit, step: step.name });
      return end({ status: infra ? "unmeasured" : "failed", failedStep: step.name, text: `${head}: ${infra ? "UNMEASURED" : "FAILED"} at ${step.name} (${s.cls}): ${s.why}${ses.retries ? ` after ${ses.retries} retries` : ""}${ran.length ? `; passed before it: ${ran.join(", ")}` : ""}\n${relevantLines(s.tail)}` });
    }
    fs.writeFileSync(marker, `${new Date((d.now ?? Date.now)()).toISOString()}${step.publish ? ` approved by ${(releaseApproval(cfg.stateDir, r, commit) as { by: string }).by}` : ""}\n`);
    ran.push(step.name);
  }
  const published = r.release.steps.filter((x) => x.publish).map((x) => x.name);
  emitEvent(cfg, "released", `${head}: ${published.length ? `published (${published.join(", ")})` : "every step passed (nothing to publish)"}`, { recipe: r.name, commit });
  return end({ status: "released", text: `${head}: DONE. ${ran.length ? `Ran ${ran.join(", ")}.` : "Nothing left to run."}${published.length ? ` Published: ${published.join(", ")}.` : ""}` });
}

/** Jobs that run a release recipe; their end delivers the outcome (a longer tail: extensions/jobs.ts). */
export const RELEASE_JOB_PREFIX = "loom-release-";

/** Start a release run as a job (scripts/release-run.mjs); its end wakes the agent with the outcome. */
export function startReleaseJob(cfg: Pick<LoomConfig, "workspace" | "submit" | "boxes" | "stateDir">, store: { start(o: { name: string; cmd: string; cwd: string }): unknown }, o: { recipe?: string; commit?: string }, now = Date.now()): { ok: boolean; text: string; job?: string } {
  const name = o.recipe ?? "release";
  const parsed = parseRecipe(cfg, name);
  if ("errors" in parsed) return { ok: false, text: `Not started: ${parsed.errors.join("; ")}.` };
  if (parsed.recipe.kind !== "release") return { ok: false, text: `Not started: recipe ${name} is not a release recipe.` };
  const q = (x: string) => `'${x.replace(/'/g, `'\\''`)}'`;
  const job = `${RELEASE_JOB_PREFIX}${name}-${now.toString(36)}`.replace(/[^\w.-]/g, "_");
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "release-run.mjs");
  store.start({ name: job, cmd: `node --disable-warning=ExperimentalWarning ${q(script)} ${q(cfg.workspace)} ${q(name)}${o.commit ? ` ${q(o.commit)}` : ""}`, cwd: cfg.workspace });
  return { ok: true, job, text: `${job}: release ${name} of ${o.commit ?? "the champion"} started. Its outcome arrives when the job ends; publishing waits for a person's approval. Do not poll.` };
}
