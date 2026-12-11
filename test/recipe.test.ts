// loom_submit recipes (lib/recipe.ts): parsed from loom-distro.json `recipes` next to the recipe memory's switches,
// validated against the boxes, defaults filled, templates filled. Pure; no machine.
//
//   node --test test/recipe.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { calibrationKey, defaultTransport, envWords, fillStep, hasRecipes, machineVars, parseRecipe, recipeErrors, submitRecipes } from "../lib/recipe.ts";

const cfgOf = (raw: Record<string, unknown>) => resolveConfig({ workspace: "/w", ...raw }, { cwd: "/w", home: "/h" });
const boxes = [
  { name: "box1", host: "u@b1", safeRun: { bg: "bg", wait: "wait", locks: "/l" }, devices: ["d0", "d1"], vars: { python: "/opt/py" } },
  { name: "box2", host: "u@b2" },
];

test("no submit.recipes: no recipes; the top-level recipe memory is a different key", () => {
  assert.equal(hasRecipes(cfgOf({})), false);
  assert.equal(hasRecipes(cfgOf({ recipes: { enabled: false, file: "/x.jsonl" } })), false);
  const c = cfgOf({ recipes: { enabled: true }, submit: { recipes: { default: { bench: { cmd: "b" } } } } });
  assert.deepEqual(Object.keys(submitRecipes(c)), ["default"]);
  assert.equal(c.recipes.enabled, true, "the memory switch is untouched");
});

test("the default transport: this machine without a box, the box's runner when it has one, else box-job", () => {
  const c = cfgOf({ boxes });
  assert.equal(defaultTransport(c, undefined), "local");
  assert.equal(defaultTransport(c, "local"), "local");
  assert.equal(defaultTransport(c, "box1"), "safeRun");
  assert.equal(defaultTransport(c, "box2"), "boxjob");
});

test("a minimal local recipe: a bench alone; stage exports the commit's tree; defaults for looks, keep, retries, timeouts", () => {
  const r = parseRecipe(cfgOf({ submit: { recipes: { default: { bench: { cmd: "bash bench.sh {candDir} {championDir} {pairs} {offset}", primary: ["tok_s"] } } } } }));
  assert.ok("recipe" in r, JSON.stringify(r));
  const x = r.recipe;
  assert.deepEqual([x.transport, x.box, x.bench.looks, x.keep.noiseFloorPct, x.keep.maxRegressPct, x.retries, x.timeoutS.bench], ["local", "local", [3, 6, 10], 1, 2, 2, 3600]);
  assert.match(x.stage!, /git -C \{workspace\} archive \{commit\} \| tar -x -C \{candDir\}/);
  assert.equal(x.candDir, "/w/.loom-distro/submit-cands/{commit}");
  assert.deepEqual(x.keep.requireGates, []);
});

test("validation: unknown box, device, transport, placeholders, a missing bench, bad looks and gate names are config errors", () => {
  const c = cfgOf({
    boxes,
    submit: { recipes: {
      ok: { box: "box1", device: "d1", stage: "rsync {commit} {candDir}", bench: { cmd: "{python} b.py --pairs {pairs}", looks: [2, 4], metrics: ["a", "b"], primary: ["a"] }, gates: [{ name: "g", cmd: "g.sh {candDir}" }] },
      bad: { box: "nobox", transport: "teleport", device: "d9", bench: { looks: [4, 2] }, gates: [{ name: "g", cmd: "x {nope}" }], keep: { requireGates: ["h"] } },
      wrongRunner: { box: "box2", transport: "safeRun", bench: { cmd: "b" } },
      dev: { box: "box1", device: "d7", bench: { cmd: "b", primary: ["z"], metrics: ["y"] } },
      lab: { transport: "cli", box: "m1", bench: { cmd: "{run} b {pairs}" } },
      lab2: { transport: "cli", box: "m9", bench: { cmd: "b" } },
    } },
  });
  // cli.machines comes from the CLI transport's config (another module); here it is set by hand.
  (c as any).cli = { machines: { m1: { start: ["x"], wait: ["y"], vars: { run: "r-1" } } } };
  const ok = parseRecipe(c, "ok");
  assert.ok("recipe" in ok, JSON.stringify(ok));
  assert.deepEqual([ok.recipe.transport, ok.recipe.device, ok.recipe.keep.requireGates], ["safeRun", "d1", ["g"]], "every gate is required unless keep says otherwise");
  const bad = parseRecipe(c, "bad");
  assert.ok("errors" in bad);
  const text = bad.errors.join("\n");
  for (const re of [/transport teleport/, /box nobox is not in boxes/, /bench\.cmd is missing/, /bench\.looks must be increasing/, /gate g: unknown placeholder \{nope\}/, /requireGates names h/]) assert.match(text, re);
  assert.match(("errors" in (parseRecipe(c, "wrongRunner") as any) ? (parseRecipe(c, "wrongRunner") as any).errors : []).join(), /safeRun needs boxes\[box2\]\.safeRun/);
  assert.match(((parseRecipe(c, "dev") as any).errors ?? []).join(), /box box1 has no device d7[\s\S]*bench\.primary z is not in bench\.metrics/);
  assert.match((parseRecipe(c, "missing") as any).errors[0], /no recipe missing: recipes are ok, bad, wrongRunner, dev, lab, lab2/);
  assert.equal(recipeErrors(c).filter((e) => e.startsWith("recipe ok")).length, 0);
  // A CLI machine: its vars fill templates; one not in cli.machines is a config error.
  assert.ok("recipe" in parseRecipe(c as any, "lab"), JSON.stringify(parseRecipe(c as any, "lab")));
  assert.deepEqual(machineVars(c as any, { transport: "cli", box: "m1" }), { run: "r-1" });
  assert.match(((parseRecipe(c as any, "lab2") as any).errors ?? []).join(), /transport cli needs cli\.machines\[m9\]/);
});

test("filling: the step's values, the box's vars, the env as K=V words; the calibration key is box:device", () => {
  assert.equal(fillStep("{python} b.py {candDir} {pairs} {candEnv}", { candDir: "/c", pairs: "2", candEnv: envWords({ B: "x y", A: "1" }) }, { python: "/opt/py" }), "/opt/py b.py /c 2 A=1 B='x y'");
  assert.throws(() => fillStep("{what}", {}), /unknown placeholder \{what\}/);
  assert.equal(calibrationKey({ box: "box1", device: "d1" }), "box1:d1");
  assert.equal(calibrationKey({ box: "local" }), "local");
});

test("the lane's limits section names loom_submit only when the workspace has recipes", async () => {
  const { limitsSection } = await import("../lib/prompt.ts");
  assert.doesNotMatch(limitsSection(cfgOf({}), {}), /loom_submit/);
  assert.match(limitsSection(cfgOf({ submit: { recipes: { default: { bench: { cmd: "b" } }, long: { bench: { cmd: "c" } } } } }), {}), /- Recipes: default, long\. Agents reason, scripts run: a candidate goes through loom_submit [\s\S]*job_start is for work no recipe covers/);
});

test("the shipped example recipe parses", async () => {
  const fs = await import("node:fs");
  const raw = JSON.parse(fs.readFileSync(new URL("../templates/recipes/local-example/recipe.json", import.meta.url), "utf-8"));
  const r = parseRecipe(cfgOf(raw));
  assert.ok("recipe" in r, JSON.stringify(r));
  assert.deepEqual([r.recipe.transport, r.recipe.keep.requireGates], ["local", ["exact"]]);
  assert.deepEqual(recipeErrors(cfgOf(raw)), [], "every example recipe (bench, shootout, ...) is runnable");
});

test("the qwen4 example recipes validate against the example workspace config (boxes and a CLI machine)", async () => {
  const fs = await import("node:fs");
  const dir = new URL("../templates/recipes/qwen4/", import.meta.url);
  const recipes = JSON.parse(fs.readFileSync(new URL("recipe.json", dir), "utf-8"));
  const ws = JSON.parse(fs.readFileSync(new URL("workspace-config.example.json", dir), "utf-8"));
  const c = resolveConfig({ workspace: "/w", ...ws, ...recipes }, { cwd: "/w" });
  for (const name of ["default", "windows"]) {
    const r = parseRecipe(c as any, name);
    assert.ok("recipe" in r, `${name}: ${JSON.stringify(r)}`);
  }
  assert.equal((parseRecipe(c as any, "windows") as any).recipe.transport, "cli");
});
