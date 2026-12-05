// The goals board (lib/workqueue.ts, redesign F5): queue items carry goal, metric, target, constraints and bound; the
// worker sees them when it takes the item; with queue.refuseRecipes a numbered step-by-step detail is refused.
//
//   node --test test/goals.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { type EndState, decideEnd } from "../lib/supervise.ts";
import { addItem, formatQueue, itemText, items, recipeLike } from "../lib/workqueue.ts";
import { tmp } from "./helpers.ts";

const RECIPE = "1. Split the attention kernel into two passes.\n2. Fuse the softmax into the second.\n3. Tile K by 64.\nThis should help.";

test("an item with goal fields: stored, shown with the detail, and in the next-item message the supervisor sends", () => {
  const sd = tmp("sd-");
  addItem(sd, "long-context decode", { detail: "Inkling 64k decode is the user's priority.", goal: "faster decode at 32k and 64k", metric: "dec64k_tps", target: "+8%", constraints: "lossless; short decode not worse", bound: "roofline says +11% at 64k" });
  const [it] = items(sd);
  assert.deepEqual([it.goal, it.metric, it.target, it.constraints, it.bound], ["faster decode at 32k and 64k", "dec64k_tps", "+8%", "lossless; short decode not worse", "roofline says +11% at 64k"]);
  assert.equal(itemText(it), "Inkling 64k decode is the user's priority.\ngoal: faster decode at 32k and 64k; metric: dec64k_tps, target +8%; constraints: lossless; short decode not worse; bound: roofline says +11% at 64k");
  assert.match(formatQueue(items(sd), { detail: true })[0], /\[ \] q1 long-context decode\n {6}Inkling 64k decode[\s\S]*\n {6}goal: faster decode/);
  const end: EndState = { askedUser: false, lastText: "", pending: false, inFlight: 0, queue: items(sd), progressMark: "a", idleContinues: 0, autoContinue: true, maxIdleContinues: 2, emptyAnnounced: false };
  const d = decideEnd(end);
  assert.ok(d.kind === "continue" && /Start the next queue item: q1 long-context decode\nInkling 64k[\s\S]*metric: dec64k_tps, target \+8%/.test(d.message));
  addItem(sd, "plain");
  assert.equal(itemText(items(sd)[1]), "", "an item without detail or goal shows nothing extra");
});

test("recipes: three or more numbered imperative steps; refused only with queue.refuseRecipes", () => {
  assert.match(recipeLike(RECIPE)!, /reads as a step-by-step recipe \(3 numbered steps: Split, Fuse, Tile, \.\.\.\)/);
  assert.equal(recipeLike("1. The profile shows MoE at 25%.\n2. Attention is 18%.\n3. Head 5%."), undefined, "numbered facts are not a recipe");
  assert.equal(recipeLike("1. Split the kernel.\n2. Fuse the rest."), undefined, "two steps");
  const sd = tmp("sd-");
  assert.equal(addItem(sd, "x", { detail: RECIPE }).id, "q1", "off by default");
  assert.throws(() => addItem(sd, "y", { detail: RECIPE, refuseRecipes: true }), /not added: the detail reads as a step-by-step recipe/);
});

test("loom-pi queue add takes the goal fields, and refuses a recipe when the workspace says so", () => {
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", queue: { refuseRecipes: true } }));
  const cli = (...a: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("../scripts/launch.mjs", import.meta.url).pathname, "queue", ...a], { cwd: ws, encoding: "utf-8" });
  const r = cli("add", "prefill", "8k", "--goal", "faster 8k prefill", "--metric", "pf8k_tps", "--target", "2100", "--bound", "LDS-limited at 50% occupancy");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /added q1[\s\S]*goal: faster 8k prefill; metric: pf8k_tps, target 2100; bound: LDS-limited at 50% occupancy/);
  const bad = cli("add", "attention", "--detail", RECIPE);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /not added: the detail reads as a step-by-step recipe/);
});
