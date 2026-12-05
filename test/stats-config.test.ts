// Noise-aware comparison, ABBA scheduling, and config resolution.
//
//   node --test test/stats-config.test.ts

import * as fs from "node:fs";
import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { fillTemplate, resolveConfig } from "../lib/config.ts";
import { abba, compare, higherIsBetter, madPct, median } from "../lib/stats.ts";

test("median and MAD", () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(madPct([100, 100, 100]), 0);
  assert.ok(madPct([90, 100, 110]) > 5);
});

test("a difference inside the floor is noise, outside it is better or worse", () => {
  const base = [48.5, 48.6, 48.5, 48.6];
  assert.equal(compare(base, [48.7, 48.7, 48.6, 48.7], { floorPct: 1, higherIsBetter: true }).verdict, "noise");
  assert.equal(compare(base, [50.5, 50.6, 50.5, 50.6], { floorPct: 1, higherIsBetter: true }).verdict, "better");
  assert.equal(compare(base, [46, 46.1, 46, 46.1], { floorPct: 1, higherIsBetter: true }).verdict, "worse");
});

test("lower-is-better metrics flip the verdict", () => {
  const base = [36.7, 36.6, 36.7, 36.6];
  assert.equal(compare(base, [34, 34.1, 34, 34.1], { floorPct: 1, higherIsBetter: false }).verdict, "better");
  assert.equal(higherIsBetter("dec_step_ms"), false);
  assert.equal(higherIsBetter("dec_tps"), true);
});

test("a jittery measurement needs a bigger difference to count", () => {
  const jittery = [40, 50, 45, 55, 42]; // MAD ~ 11%
  const c = compare(jittery, [47, 47, 49, 46, 48], { floorPct: 1, higherIsBetter: true });
  assert.equal(c.verdict, "noise");
  assert.ok(c.noisePct > 5);
});

test("ABBA alternates the starting arm each round", () => {
  assert.deepEqual(abba(4), ["A", "B", "B", "A", "A", "B", "B", "A"]);
  assert.deepEqual(abba(1), ["A", "B"]);
});

test("config defaults follow the work tree layout and expand ~", () => {
  const cfg = resolveConfig({ workspace: "work/inkling2", venv: "~/v" }, { cwd: "/proj", home: "/home/u" });
  assert.equal(cfg.workspace, "/proj/work/inkling2");
  assert.equal(cfg.venv, "/home/u/v");
  assert.equal(cfg.skillsDir, "/proj/.agents/skills");
  assert.equal(cfg.ledgerPath, path.join("/proj/work/inkling2", ".loom-distro", "experiments.jsonl"));
  assert.equal(cfg.budgets.vgpr, 216);
});

test("template placeholders fill, and an unknown one is an error", () => {
  assert.equal(fillTemplate("build {label} -> {pkg}", { label: "a", pkg: "/p" }), "build a -> /p");
  assert.throws(() => fillTemplate("{nope}", {}), /unknown placeholder/);
});

import { comparePaired, mulberry32 } from "../lib/stats.ts";

const around = (center: number, wobblePct: number, n: number, seed = 7) => {
  const r = mulberry32(seed);
  return Array.from({ length: n }, () => center * (1 + ((r() - 0.5) * 2 * wobblePct) / 100));
};

test("the PRNG is deterministic, so the same data always gives the same interval", () => {
  const a = mulberry32(5);
  const b = mulberry32(5);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
  const x = comparePaired([50, 51, 50, 49, 50, 51], [53, 54, 53, 52, 53, 54], { floorPct: 1, higherIsBetter: true });
  const y = comparePaired([50, 51, 50, 49, 50, 51], [53, 54, 53, 52, 53, 54], { floorPct: 1, higherIsBetter: true });
  assert.deepEqual(x, y);
});

test("a consistent win across six pairs is better, with an interval that excludes zero", () => {
  const base = around(50, 0.5, 6);
  const cand = base.map((b) => b * 1.06);
  const c = comparePaired(base, cand, { floorPct: 1, higherIsBetter: true });
  assert.equal(c.verdict, "better");
  assert.ok(Math.abs(c.deltaPct - 6) < 0.01);
  assert.ok(c.ciLowPct > 5.9 && c.ciHighPct < 6.1);
});

test("a consistent loss is worse, and direction follows the metric (ms: lower is better)", () => {
  const base = around(50, 0.5, 6);
  assert.equal(comparePaired(base, base.map((b) => b * 0.94), { floorPct: 1, higherIsBetter: true }).verdict, "worse");
  assert.equal(comparePaired(base, base.map((b) => b * 0.94), { floorPct: 1, higherIsBetter: false }).verdict, "better");
});

test("a repeatable kernel with a change below the floor is noise, not a win (MAD of zero used to leave only the floor)", () => {
  const base = [50, 50, 50, 50, 50, 50];
  assert.equal(comparePaired(base, base.map((b) => b * 1.004), { floorPct: 1, higherIsBetter: true }).verdict, "noise");
});

test("a narrow interval around zero is noise: we can say nothing bigger than the floor is happening", () => {
  const base = around(50, 0.3, 8);
  const cand = around(50, 0.3, 8, 99);
  const c = comparePaired(base, cand, { floorPct: 1, higherIsBetter: true });
  assert.equal(c.verdict, "noise");
  assert.ok(c.resolvablePct <= 1);
});

test("a wide interval that includes zero is inconclusive: the data cannot decide, so it should not guess", () => {
  const base = around(50, 12, 6, 3);
  const cand = around(50, 12, 6, 4);
  const c = comparePaired(base, cand, { floorPct: 1, higherIsBetter: true });
  assert.equal(c.verdict, "inconclusive");
  assert.ok(c.resolvablePct > 1);
});

test("more pairs narrow the interval, which is why the harness escalates rounds instead of deciding early", () => {
  const w = (n: number) => {
    const base = around(50, 4, n, 11);
    const cand = around(50, 4, n, 12);
    return comparePaired(base, cand, { floorPct: 1, higherIsBetter: true }).resolvablePct;
  };
  assert.ok(w(24) < w(6));
});

test("too few pairs, or a non-positive value, is inconclusive", () => {
  assert.equal(comparePaired([50, 50], [60, 60], { floorPct: 1, higherIsBetter: true }).verdict, "inconclusive");
  assert.equal(comparePaired([50, 0, 50, 50], [60, 60, 60, 60], { floorPct: 1, higherIsBetter: true }).verdict, "inconclusive");
});

test("a single odd pair does not flip a clear result, but it does widen the interval", () => {
  const base = [50, 50, 50, 50, 50, 50];
  const clean = comparePaired(base, base.map((b) => b * 1.05), { floorPct: 1, higherIsBetter: true });
  const odd = comparePaired(base, [52.5, 52.5, 52.5, 52.5, 52.5, 49], { floorPct: 1, higherIsBetter: true });
  assert.equal(clean.verdict, "better");
  assert.ok(odd.resolvablePct > clean.resolvablePct);
});

import { tCdf, tQuantile } from "../lib/stats.ts";

test("t quantiles match the standard tables", () => {
  const near = (a: number, b: number) => Math.abs(a - b) < 0.002;
  assert.ok(near(tQuantile(0.975, 1), 12.706));
  assert.ok(near(tQuantile(0.975, 2), 4.303));
  assert.ok(near(tQuantile(0.995, 2), 9.925));
  assert.ok(near(tQuantile(0.975, 5), 2.571));
  assert.ok(near(tQuantile(0.975, 9), 2.262));
  assert.ok(near(tQuantile(0.975, 1000), 1.962));
  assert.ok(Math.abs(tCdf(0, 7) - 0.5) < 1e-12);
});

test("three positive pairs with spread are not enough at 99% (the bootstrap said they were)", () => {
  const c = comparePaired([50, 50, 50], [51.5, 50.25, 51.5], { floorPct: 1, higherIsBetter: true, confidence: 0.99 });
  assert.equal(c.verdict, "inconclusive");
  assert.ok(c.ciLowPct < 0);
});

test("three very consistent pairs are enough even at 99%", () => {
  const c = comparePaired([50, 50.05, 50], [53, 53.06, 53], { floorPct: 1, higherIsBetter: true, confidence: 0.99 });
  assert.equal(c.verdict, "better");
});

import { HARNESS_ROOT } from "../lib/config.ts";

test("{harness} is the repo root, and shell ${VAR:-x} is left to the shell", () => {
  assert.equal(fillTemplate("{harness}/scripts/loom/perf_decode.py", {}), `${HARNESS_ROOT}/scripts/loom/perf_decode.py`);
  assert.ok(fs.existsSync(`${HARNESS_ROOT}/scripts/loom/perf_decode.py`));
  assert.equal(fillTemplate("--draft-depth ${DEPTH:-1} {pkg}", { pkg: "/p" }), "--draft-depth ${DEPTH:-1} /p");
});

test("on Windows, placeholder paths are filled with forward slashes for Git Bash", () => {
  assert.equal(fillTemplate("{python} {src}/kit/build.py", { python: "C:\\r\\venv\\Scripts\\python.exe", src: "C:\\r\\trees\\t1" }, "win32"), "C:/r/venv/Scripts/python.exe C:/r/trees/t1/kit/build.py");
  assert.equal(fillTemplate("{pkg}", { pkg: "/a\\b" }, "linux"), "/a\\b", "Linux values are untouched");
});
