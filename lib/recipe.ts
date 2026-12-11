/**
 * loom_submit recipes (docs/submit.md): what a project runs for a candidate, as data in loom-distro.json
 * `submit.recipes`, by name; `default` is the one loom_submit uses unless told otherwise. (Top-level `recipes` is the
 * cross-project recipe memory, lib/recipes.ts, a different thing.) Nothing here knows a machine, vendor, model or
 * metric: boxes, devices and metric names all come from config and from the recipe's own output lines.
 *
 * parseRecipe validates one recipe against the config (its box and device exist, its transport fits the box, every
 * template has only known placeholders, the bench has looks) and fills in defaults; fillStep fills a template.
 */

import type { LoomConfig } from "./config.ts";
import { fillTemplate } from "./config.ts";
import type { TransportName } from "./transport.ts";

export type StepName = "stage" | "check" | "build" | "screen" | "bench" | "gate" | "profile" | "shootout" | "release";

/**
 * What a recipe is for: "bench" (loom_submit: a candidate to a verdict), "shootout" (loom_shootout: several variants
 * against the champion in one locked microbench run, ranked; reject-only), "release" (lib/releaserecipe.ts: verify,
 * build artifacts, gates, then publish steps that run only with an explicit approval).
 */
export type RecipeKind = "bench" | "shootout" | "release";

/** One step of a release recipe: on the recipe's machine (default) or this one; a publish step needs an approval. */
export interface ReleaseStep {
  name: string;
  cmd: string;
  where: "box" | "local";
  publish: boolean;
  timeoutS?: number;
}

export interface Recipe {
  name: string;
  kind: RecipeKind;
  transport: TransportName;
  /** boxes[].name, or "local" (this machine). */
  box: string;
  device?: string;
  /** This machine: put {commit} at {candDir} (run for the champion too, once per commit). */
  stage?: string;
  candDir: string;
  /** This machine: CPU checks of the candidate ({src} is its exported tree); failure is the change's (compile). */
  check?: string;
  /** On the box: build {candDir} (and the champion's, once per commit). */
  build?: string;
  /** Reject-only screen: LOOM_PAIR lines, judged by lib/screen.ts against barPct (default keep.noiseFloorPct). */
  screen?: { cmd: string; pairs: number; barPct?: number; slackPct: number };
  bench: { cmd: string; looks: number[]; metrics: string[]; primary: string[]; lowerIsBetter: string[] };
  gates: Array<{ name: string; cmd: string; timeoutS?: number }>;
  /**
   * The profile step (loom_profile, and after a keep): `cmd` on the recipe's machine with {scenario}; `results` are files
   * the transport brings back; `parse`, on this machine, prints the compact hotspot table the agent reads ({dir}: the
   * step's local directory, {log}: its log, {files}: the fetched results); without one, LOOM_HOTSPOT lines in the log
   * make the table. `scenarios` limits {scenario} (the first is the one profiled after a keep).
   */
  profile?: { cmd: string; timeoutS?: number; results?: string[]; parse?: string; scenarios?: string[]; maxLines: number };
  keep: { noiseFloorPct: number; maxRegressPct: number; requireGates: string[] };
  /**
   * kind "shootout": the microbench prints `LOOM_PAIR {"variant":NAME,...}` per pair and variant ({variants}: the
   * variants as JSON); `pairs` per variant; at most `maxVariants`; `then` names the recipe the agent submits a winner to.
   * Its metrics, primary and lowerIsBetter are in `bench` (bench.cmd is the shootout's command, looks [pairs]).
   */
  shootout?: { cmd: string; pairs: number; maxVariants: number; then?: string };
  /**
   * kind "release": the steps in order (publish steps last); `approve` lists commits (7+ hex characters of each) whose
   * publish steps may run without a recorded approval decision. Nothing publishes without one or the other.
   */
  release?: { steps: ReleaseStep[]; approve: string[] };
  /** Infra retries per submission (a failed step is run again), then "unmeasured". */
  retries: number;
  /** Seconds between infra retries (multiplied by the retry number). */
  retryWaitS: number;
  timeoutS: Record<StepName, number>;
  /** The step's output directory on the box ({out}). */
  outDir: string;
}

const TIMEOUTS: Record<StepName, number> = { stage: 600, check: 1800, build: 1800, screen: 900, bench: 3600, gate: 3600, profile: 1800, shootout: 3600, release: 3600 };

/** The placeholders a recipe template may use (besides the box's vars and {harness}). */
export const PLACEHOLDERS = ["commit", "champion", "candDir", "championDir", "trial", "lane", "pairs", "offset", "out", "candEnv", "champEnv", "src", "workspace", "repo", "box", "device", "step", "variants", "scenario", "dir", "log", "files"] as const;

type RecipeCfg = Pick<LoomConfig, "submit" | "boxes" | "stateDir"> & { cli?: { machines?: Record<string, { vars?: Record<string, string> }> } };

/** The raw recipes in config, by name. */
export function submitRecipes(cfg: Pick<LoomConfig, "submit">): Record<string, Record<string, any>> {
  const out: Record<string, Record<string, any>> = {};
  for (const [k, v] of Object.entries(cfg.submit?.recipes ?? {})) if (v && typeof v === "object" && !Array.isArray(v)) out[k] = v as Record<string, any>;
  return out;
}

export const hasRecipes = (cfg: Pick<LoomConfig, "submit">) => Object.keys(submitRecipes(cfg)).length > 0;

/** A raw recipe's kind (default bench). */
export const kindOf = (raw: Record<string, any> | undefined): RecipeKind => (raw?.kind === "shootout" || raw?.kind === "release" ? raw.kind : "bench");

/** The names of the recipes of one kind, in config order. */
export const recipesOfKind = (cfg: Pick<LoomConfig, "submit">, kind: RecipeKind) => Object.entries(submitRecipes(cfg)).filter(([, v]) => kindOf(v) === kind).map(([k]) => k);

/** The template vars of a recipe's machine: a box's `vars`, or a CLI machine's (cli.machines[box].vars). */
export function machineVars(cfg: RecipeCfg, r: { transport: string; box: string }): Record<string, string> {
  if (r.transport === "cli") return cfg.cli?.machines?.[r.box]?.vars ?? {};
  return cfg.boxes.find((b) => b.name === r.box)?.vars ?? {};
}

/** The transport a recipe uses when it names none: this machine without a box, the box's runner when it has one. */
export function defaultTransport(cfg: Pick<LoomConfig, "boxes">, box: string | undefined): TransportName {
  if (!box || box === "local") return "local";
  return cfg.boxes.find((b) => b.name === box)?.safeRun ? "safeRun" : "boxjob";
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const num = (v: unknown, d: number) => (v === undefined || v === null || !Number.isFinite(Number(v)) ? d : Number(v));

/** Fill a recipe template: the step's values, the box's vars, then {harness}. Throws on an unknown placeholder. */
export function fillStep(tpl: string, vars: Partial<Record<(typeof PLACEHOLDERS)[number], string>>, boxVars: Record<string, string> = {}): string {
  return fillTemplate(tpl, { ...boxVars, ...Object.fromEntries(Object.entries(vars).filter(([, v]) => v !== undefined)) } as Record<string, string>, "linux");
}

/** One recipe, validated and with its defaults; or the reasons it cannot run. */
export function parseRecipe(cfg: RecipeCfg, name = "default"): { recipe: Recipe } | { errors: string[] } {
  const all = submitRecipes(cfg);
  const raw = all[name];
  if (!raw) return { errors: [Object.keys(all).length ? `no recipe ${name}: recipes are ${Object.keys(all).join(", ")}` : "no submit.recipes in loom-distro.json (docs/submit.md)"] };
  const errors: string[] = [];
  const box = raw.box ? String(raw.box) : "local";
  const transport = (raw.transport ? String(raw.transport) : defaultTransport(cfg, box)) as TransportName;
  if (!["local", "safeRun", "boxjob", "cli"].includes(transport)) errors.push(`transport ${transport} is not one of local, safeRun, boxjob, cli`);
  const boxCfg = cfg.boxes.find((b) => b.name === box);
  if (box !== "local" && transport !== "cli" && !boxCfg) errors.push(`box ${box} is not in boxes`);
  if (transport === "cli" && cfg.cli?.machines && !cfg.cli.machines[box]) errors.push(`transport cli needs cli.machines[${box}]`);
  if (boxCfg && !boxCfg.enabled) errors.push(`box ${box} is disabled`);
  if (transport === "safeRun" && boxCfg && !boxCfg.safeRun) errors.push(`transport safeRun needs boxes[${box}].safeRun`);
  if (transport === "local" && box !== "local") errors.push(`transport local runs on this machine; drop box ${box} or pick its transport`);
  const device = raw.device ? String(raw.device) : undefined;
  if (device && boxCfg && boxCfg.devices?.length && !device.split(/[+,]/).every((d) => boxCfg.devices!.includes(d) || ["both", "all"].includes(d))) errors.push(`box ${box} has no device ${device} (its devices: ${boxCfg.devices.join(", ")})`);
  const rawKind = raw.kind === undefined ? "bench" : String(raw.kind);
  if (!["bench", "shootout", "release"].includes(rawKind)) errors.push(`kind ${rawKind} is not one of bench, shootout, release`);
  const kind = kindOf(raw);
  const so = kind === "shootout" ? (raw.shootout ?? {}) : undefined;
  if (so && !so.cmd) errors.push("shootout.cmd is missing: the microbench prints one LOOM_PAIR line per pair and variant");
  // A shootout's bench is its microbench: one look of `pairs` pairs per variant.
  const b = so ? { cmd: so.cmd, looks: [Math.max(1, Math.floor(num(so.pairs, 3)))], metrics: so.metrics, primary: so.primary, lowerIsBetter: so.lowerIsBetter } : (raw.bench ?? {});
  const rel = kind === "release" ? (raw.release ?? {}) : undefined;
  if (!so && !rel && !b.cmd) errors.push("bench.cmd is missing: the bench prints one LOOM_PAIR line per pair");
  const relSteps: ReleaseStep[] = (Array.isArray(rel?.steps) ? rel.steps : []).map((x: any, i: number) => ({ name: String(x?.name ?? `step${i + 1}`), cmd: String(x?.cmd ?? ""), where: x?.where === "local" ? ("local" as const) : ("box" as const), publish: x?.publish === true, ...(x?.timeoutS ? { timeoutS: Number(x.timeoutS) } : {}) }));
  if (rel) {
    if (!relSteps.length) errors.push("release.steps is empty: name the verify, artifact, gate and publish steps");
    for (const x of relSteps) if (!x.cmd) errors.push(`release step ${x.name} has no cmd`);
    if (new Set(relSteps.map((x) => x.name)).size !== relSteps.length) errors.push("release step names must differ");
    const firstPublish = relSteps.findIndex((x) => x.publish);
    if (firstPublish >= 0 && relSteps.slice(firstPublish).some((x) => !x.publish)) errors.push("release publish steps must come after every other step");
    for (const a of strings(rel.approve)) if (!/^[0-9a-f]{7,40}$/.test(a)) errors.push(`release.approve ${a} is not a commit (7 to 40 hex characters)`);
  }
  const looks = Array.isArray(b.looks) && b.looks.length ? b.looks.map(Number) : [3, 6, 10];
  if (!looks.every((n: number, i: number) => Number.isInteger(n) && n > 0 && (i === 0 || n > looks[i - 1]))) errors.push(`bench.looks must be increasing whole numbers of pairs (got ${JSON.stringify(b.looks)})`);
  const gates = (Array.isArray(raw.gates) ? raw.gates : []).map((g: any, i: number) => ({ name: String(g?.name ?? `gate${i + 1}`), cmd: String(g?.cmd ?? ""), ...(g?.timeoutS ? { timeoutS: Number(g.timeoutS) } : {}) }));
  for (const g of gates) if (!g.cmd) errors.push(`gate ${g.name} has no cmd`);
  const keepRaw = raw.keep ?? {};
  const requireGates = keepRaw.requireGates === undefined ? gates.map((g: { name: string }) => g.name) : strings(keepRaw.requireGates);
  for (const g of requireGates) if (!gates.some((x: { name: string }) => x.name === g)) errors.push(`keep.requireGates names ${g}, which is not one of the gates`);
  const s = raw.screen;
  const local = transport === "local";
  const recipe: Recipe = {
    name,
    kind,
    transport,
    box,
    ...(device ? { device } : {}),
    // On this machine the default stage exports the commit's tree (git archive), so a bench alone makes a recipe.
    ...(raw.stage ? { stage: String(raw.stage) } : local ? { stage: "mkdir -p {candDir} && git -C {repo} archive {commit} | tar -x -C {candDir}" } : {}),
    candDir: String(raw.candDir ?? (local ? `${cfg.stateDir}/submit-cands/{commit}` : "~/loom-submit/{lane}/{commit}")),
    ...(raw.check ? { check: String(raw.check) } : {}),
    ...(raw.build ? { build: String(raw.build) } : {}),
    ...(s?.cmd ? { screen: { cmd: String(s.cmd), pairs: num(s.pairs, 1), ...(s.barPct !== undefined ? { barPct: Number(s.barPct) } : {}), slackPct: num(s.slackPct, 1) } } : {}),
    bench: { cmd: String(b.cmd ?? ""), looks, metrics: strings(b.metrics), primary: strings(b.primary), lowerIsBetter: strings(b.lowerIsBetter) },
    gates,
    ...(raw.profile?.cmd
      ? {
          profile: {
            cmd: String(raw.profile.cmd),
            ...(raw.profile.timeoutS ? { timeoutS: Number(raw.profile.timeoutS) } : {}),
            ...(Array.isArray(raw.profile.results) && raw.profile.results.length ? { results: strings(raw.profile.results) } : {}),
            ...(raw.profile.parse ? { parse: String(raw.profile.parse) } : {}),
            ...(Array.isArray(raw.profile.scenarios) && raw.profile.scenarios.length ? { scenarios: strings(raw.profile.scenarios) } : {}),
            maxLines: Math.max(5, Math.floor(num(raw.profile.maxLines, 40))),
          },
        }
      : {}),
    keep: { noiseFloorPct: num(keepRaw.noiseFloorPct, 1), maxRegressPct: num(keepRaw.maxRegressPct, 2), requireGates },
    ...(rel ? { release: { steps: relSteps, approve: strings(rel.approve) } } : {}),
    ...(so ? { shootout: { cmd: String(so.cmd ?? ""), pairs: looks[0], maxVariants: Math.max(1, Math.floor(num(so.maxVariants, 6))), ...(so.then ? { then: String(so.then) } : {}) } } : {}),
    retries: Math.max(0, Math.floor(num(raw.retries, 2))),
    retryWaitS: Math.max(0, num(raw.retryWaitS, 60)),
    timeoutS: { ...TIMEOUTS, ...Object.fromEntries(Object.entries(raw.timeoutS ?? {}).map(([k, v]) => [k, Number(v)])) } as Record<StepName, number>,
    outDir: String(raw.outDir ?? "{candDir}/loom-out/{trial}-{step}"),
  };
  if (recipe.shootout?.then && (!all[recipe.shootout.then] || kindOf(all[recipe.shootout.then]) !== "bench")) errors.push(`shootout.then names ${recipe.shootout.then}, which is not a bench recipe`);
  for (const m of recipe.bench.primary) if (recipe.bench.metrics.length && !recipe.bench.metrics.includes(m)) errors.push(`bench.primary ${m} is not in bench.metrics`);
  // Every template with dummy values: an unknown placeholder is a config error now, not a failed step later.
  const dummy = Object.fromEntries(PLACEHOLDERS.map((p) => [p, "x"])) as Record<string, string>;
  const templates: Array<[string, string | undefined]> = [["stage", recipe.stage], ["candDir", recipe.candDir], ["check", recipe.check], ["build", recipe.build], ["screen", recipe.screen?.cmd], ["bench", recipe.bench.cmd], ["profile", recipe.profile?.cmd], ["profile.parse", recipe.profile?.parse], ...(recipe.profile?.results ?? []).map((f): [string, string] => ["profile.results", f]), ["outDir", recipe.outDir], ...gates.map((g: { name: string; cmd: string }): [string, string] => [`gate ${g.name}`, g.cmd]), ...relSteps.map((x): [string, string] => [`release step ${x.name}`, x.cmd])];
  for (const [what, tpl] of templates) {
    if (!tpl) continue;
    try {
      fillStep(tpl, dummy, machineVars(cfg, recipe));
    } catch (e) {
      errors.push(`${what}: ${(e as Error).message}`);
    }
  }
  return errors.length ? { errors: errors.map((e) => `recipe ${name}: ${e}`) } : { recipe };
}

/** Every recipe's problems (loom-pi doctor, loom_submit's refusal). */
export function recipeErrors(cfg: RecipeCfg): string[] {
  return Object.keys(submitRecipes(cfg)).flatMap((n) => {
    const r = parseRecipe(cfg, n);
    return "errors" in r ? r.errors : [];
  });
}

/** The calibration key of a recipe's machine (lib/calibrate.ts): box, or box:device. */
export const calibrationKey = (r: Pick<Recipe, "box" | "device">) => (r.device ? `${r.box}:${r.device}` : r.box);

/** `K=V` shell words for an env (values quoted). */
export const envWords = (env: Record<string, string> | undefined) =>
  Object.entries(env ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${/^[\w./:,@+-]*$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`}`)
    .join(" ");
