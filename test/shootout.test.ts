// loom_shootout (lib/shootout.ts, docs/submit.md "Shootout"): variants against the champion in one microbench run,
// ranked for the agent, reject-only. Box steps go to a fake transport; git and the laptop's steps run for real in temp
// dirs. No network, no box, no GPU, no sleeps on real time.
//
//   node --test test/shootout.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { loadConfig, resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { Ledger } from "../lib/ledger.ts";
import { readClosedDoors } from "../lib/closeddoors.ts";
import { parseVariantPairs } from "../lib/pairs.ts";
import { takeNext, takeResults } from "../lib/queue.ts";
import { parseRecipe } from "../lib/recipe.ts";
import { rankVariants } from "../lib/shootout.ts";
import { readState } from "../lib/state.ts";
import { submitRecipe, submitShootout } from "../lib/submit.ts";
import { processItem } from "../lib/submitrun.ts";
import { type StepRequest, type Transport, getTransport, loadTransports } from "../lib/transport.ts";
import { tmp } from "./helpers.ts";

const sh = (cwd: string, cmd: string) => {
  const r = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

const SHOOT = {
  kind: "shootout",
  transport: "boxjob",
  box: "box-a",
  stage: "echo staged {commit}",
  candDir: "/box/{commit}",
  build: "build {candDir}",
  shootout: { cmd: "mb {championDir} {variants} {pairs}", pairs: 3, metrics: ["us"], primary: ["us"], lowerIsBetter: ["us"] },
  keep: { noiseFloorPct: 0.5, maxRegressPct: 2 },
  retries: 1,
};
const BENCH = { transport: "boxjob", box: "box-a", candDir: "/box/{commit}", bench: { cmd: "bench {candDir} {pairs}" } };

function workspace() {
  const ws = tmp("shoot-ws-");
  sh(ws, "git init -q && mkdir src && echo v1 > src/k.txt && git add -A && git -c user.name=t -c user.email=t@t commit -qm base");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ws, source: ["src"], closedDoors: { enabled: true }, boxes: [{ name: "box-a", host: "u@box-a" }], submit: { recipes: { default: BENCH, shootout: SHOOT } } }));
  const cfg = loadConfig(ws);
  return { ws, cfg, ledger: new Ledger(cfg.ledgerPath), git: new Git(defaultRunner, ws, cfg.source) };
}

/** `us` per pair: champion 10, candidate 10 x (1 + pct/100) with a little jitter; lower is better. */
const pairLines = (variant: string, n: number, pct: number) =>
  Array.from({ length: n }, (_, i) => `LOOM_PAIR ${JSON.stringify({ variant, order: i % 2 ? "BA" : "AB", champion: { us: 10 + (i % 3) * 0.1 }, candidate: { us: (10 + (i % 3) * 0.1) * (1 + (pct + (i % 2 ? 0.05 : -0.05)) / 100) } })}`).join("\n");

type Call = { stage: string; cmd: string; variants?: Array<{ name: string; commit: string; env: Record<string, string>; envWords: string; dir: string }> };

function fakeBox(answer: (c: Call) => { rc: number; tail: string }) {
  const calls: Call[] = [];
  const t: Transport = {
    name: "boxjob",
    async run(_cfg, req: StepRequest) {
      const m = /'(\[.*\])'/.exec(req.cmd);
      const c: Call = { stage: req.stage, cmd: req.cmd, ...(m ? { variants: JSON.parse(m[1]) } : {}) };
      calls.push(c);
      return { ...answer(c), files: {}, phases: {}, waitS: req.stage === "shootout" ? 600 : 0, holdS: 1 };
    },
  };
  return { t, calls };
}

const deps = (w: ReturnType<typeof workspace>) => ({ cfg: w.cfg, ledger: w.ledger, git: w.git, run: defaultRunner, startRunner: () => {} });

async function run(w: ReturnType<typeof workspace>, box: ReturnType<typeof fakeBox>) {
  await loadTransports();
  const item = takeNext(w.cfg.stateDir, process.pid, (it) => !!it.input.recipe)!;
  const r = await processItem({ cfg: w.cfg, ledger: w.ledger, git: w.git, transport: (n) => (n === "boxjob" ? box.t : getTransport(n)), sleep: async () => {} }, item);
  return { ...r, item, verdict: JSON.parse(fs.readFileSync(path.join(w.cfg.stateDir, "submit", item.frozen.trial, "verdict.json"), "utf-8")) };
}

test("a shootout recipe: shootout.cmd is its bench with one look of `pairs`; then must name a bench recipe; loom_submit refuses it", async () => {
  const cfgOf = (recipes: Record<string, unknown>) => resolveConfig({ workspace: "/w", submit: { recipes } }, { cwd: "/w", home: "/h" });
  const ok = parseRecipe(cfgOf({ default: { bench: { cmd: "b" } }, s: { kind: "shootout", shootout: { cmd: "mb {variants}", pairs: 4, metrics: ["us"], lowerIsBetter: ["us"] } } }), "s");
  assert.ok("recipe" in ok, JSON.stringify(ok));
  assert.deepEqual([ok.recipe.kind, ok.recipe.bench.cmd, ok.recipe.bench.looks, ok.recipe.shootout!.pairs, ok.recipe.shootout!.maxVariants, ok.recipe.bench.lowerIsBetter], ["shootout", "mb {variants}", [4], 4, 6, ["us"]]);
  const bad = parseRecipe(cfgOf({ s: { kind: "shootout", shootout: { then: "nope" } }, t: { kind: "warp", bench: { cmd: "b" } } }), "s");
  assert.ok("errors" in bad);
  assert.match(bad.errors.join("\n"), /shootout\.cmd is missing[\s\S]*shootout\.then names nope/);
  assert.match(((parseRecipe(cfgOf({ t: { kind: "warp", bench: { cmd: "b" } } }), "t") as any).errors ?? []).join(), /kind warp is not one of/);
  const w = workspace();
  const sub = await submitRecipe(deps(w), { lever: "x", hypothesis: "h", family: "f", recipe: "shootout" });
  assert.equal(sub.kind, "refused");
  assert.match(sub.text, /a shootout recipe; loom_submit runs bench recipes \(use loom_shootout\)/);
});

test("ranking (pure): leads, then open or flat by mean primary delta, then clearly worse; lower-is-better respected", () => {
  const cfg = resolveConfig({ workspace: "/w", submit: { recipes: { s: SHOOT } }, boxes: [{ name: "box-a", host: "h" }] }, { cwd: "/w", home: "/h" });
  const r = (parseRecipe(cfg, "s") as any).recipe;
  const got = parseVariantPairs([pairLines("fast", 3, -3), pairLines("same", 3, 0), pairLines("slow", 3, 4), 'LOOM_PAIR {"variant":"other","champion":{"us":1},"candidate":{"us":1}}'].join("\n"), ["fast", "same", "slow", "none"]);
  assert.deepEqual(Object.values(got).map((x) => x.rounds.length), [3, 3, 3, 0]);
  const specs = ["slow", "none", "same", "fast"].map((name) => ({ name, commit: "c", env: {} }));
  const ranked = rankVariants(Object.fromEntries(Object.entries(got).map(([k, v]) => [k, v.rounds])), specs, cfg, r, {});
  assert.deepEqual(ranked.map((v) => [v.name, v.state]), [["fast", "leads"], ["same", "flat"], ["slow", "rejected"], ["none", "no-pairs"]]);
  assert.ok(ranked[0].score! > 2.5, "faster (lower us) scores positive");
});

test("a shootout end to end: each commit staged and built once, ONE microbench run with every variant, ranked; the worse one gets a closed door; nothing is kept", async () => {
  const w = workspace();
  const base = sh(w.ws, "git rev-parse HEAD");
  sh(w.ws, "echo fast > src/k.txt && git -c user.name=t -c user.email=t@t commit -qam fast");
  const fast = sh(w.ws, "git rev-parse HEAD");
  sh(w.ws, "echo slow > src/k.txt && git -c user.name=t -c user.email=t@t commit -qam slow");
  const slow = sh(w.ws, "git rev-parse HEAD");
  sh(w.ws, `git checkout -q ${base}`);
  const sub = await submitShootout(deps(w), { lever: "tile sweep", hypothesis: "bigger tiles", family: "tiling", recipe: "shootout" }, [
    { name: "t128", commit: fast },
    { name: "t64", commit: "champion", env: { TILE: "64" } },
    { name: "t256", commit: slow },
  ]);
  assert.equal(sub.kind, "queued", sub.text);
  assert.match(sub.text, /3 variant\(s\) \(t128, t64, t256\) queued for recipe shootout on box-a, 3 pair\(s\) each in one run/);
  const box = fakeBox((c) => {
    if (c.stage !== "shootout") return { rc: 0, tail: "ok" };
    const pct: Record<string, number> = { t128: -3, t64: 0.02, t256: 5 };
    return { rc: 0, tail: c.variants!.map((v) => pairLines(v.name, 3, pct[v.name])).join("\n") };
  });
  const r = await run(w, box);
  const shoots = box.calls.filter((c) => c.stage === "shootout");
  assert.equal(shoots.length, 1, "one locked run for every variant");
  assert.deepEqual(shoots[0].variants!.map((v) => [v.name, v.commit.slice(0, 7), v.dir.startsWith("/box/"), v.envWords]), [["t128", fast.slice(0, 7), true, ""], ["t64", base.slice(0, 7), true, "TILE=64"], ["t256", slow.slice(0, 7), true, ""]]);
  assert.match(shoots[0].cmd, new RegExp(`^mb /box/${base} '`), "the champion's dir is there for the control arm");
  assert.equal(box.calls.filter((c) => c.stage === "build").length, 3, "the champion (also t64's commit), fast and slow: built once each");
  assert.equal(r.status, "inconclusive");
  assert.match(r.summary, /^t1 shootout tile sweep: 3 variant\(s\) vs HEAD \w+ on box-a \(uncalibrated/);
  assert.match(r.summary, / 1\. t128: leads: us -3\.\d\d% \[/);
  assert.match(r.summary, / 2\. t64: (flat|open): .*env TILE=64\)/);
  assert.match(r.summary, / - t256: REJECTED \(closed door recorded\)/);
  assert.match(r.summary, /Nothing was kept: the shootout only ranks\. Submit what deserves a full measurement with loom_submit \{commit, env\} \(recipe default\); t128 leads\./);
  assert.match(r.summary, /note: waited 10 min for the lock on box-a \(1 step\(s\)\); the queue handled it, nothing to poll/);
  assert.equal(readState(w.cfg.stateDir).champion, undefined, "a shootout never keeps");
  assert.deepEqual(w.ledger.query({ kind: "lever" }).map((l) => [l.lever, l.outcome]), [["tile sweep [t256]", "rejected"]]);
  assert.equal(readClosedDoors(w.cfg).at(-1)!.lever, "tile sweep [t256]");
  assert.deepEqual([r.verdict.verdict, r.verdict.variants.map((v: any) => v.state)], ["shootout", ["leads", r.verdict.variants[1].state, "rejected"]]);
  assert.match(takeResults(w.cfg.stateDir)[0].report.summary, /t128 leads/);
});

test("a variant whose build fails is dropped (its log lines shown); the rest are ranked; a work-tree variant is frozen", async () => {
  const w = workspace();
  fs.writeFileSync(path.join(w.ws, "src", "k.txt"), "wip\n");
  const sub = await submitShootout(deps(w), { lever: "unroll", hypothesis: "h", family: "f", recipe: "shootout" }, [{ name: "wt" }, { name: "env2", commit: "champion", env: { U: "2" } }]);
  assert.equal(sub.kind, "queued", sub.text);
  const item = JSON.parse(fs.readFileSync(path.join(w.cfg.stateDir, "queue", `${sub.trial}.json`), "utf-8"));
  assert.equal(item.input.shootout[0].commit, undefined, "the work tree: the frozen snapshot");
  assert.equal(sh(w.ws, `git cat-file -p ${item.frozen.commit}:src/k.txt`), "wip");
  const box = fakeBox((c) => (c.stage === "build" && c.cmd.includes(item.frozen.commit) ? { rc: 2, tail: "src/k.c:3: error: expected ';'" } : c.stage === "shootout" ? { rc: 0, tail: c.variants!.map((v) => pairLines(v.name, 3, -2)).join("\n") } : { rc: 0, tail: "" }));
  const r = await run(w, box);
  assert.equal(box.calls.filter((c) => c.stage === "shootout")[0].variants!.length, 1, "only the variant that built");
  assert.match(r.summary, / 1\. env2: leads/);
  assert.match(r.summary, / - wt: FAILED \(compile\)[\s\S]*error: expected ';'/);
});

test("the run itself: no pairs at all is checked on the champion; failing there too is infra, retried, then unmeasured", async () => {
  const w = workspace();
  await submitShootout(deps(w), { lever: "u", hypothesis: "h", family: "f", recipe: "shootout" }, [{ name: "a", commit: "champion", env: { A: "1" } }]);
  const box = fakeBox((c) => (c.stage === "shootout" ? { rc: 1, tail: "Traceback: device lost" } : { rc: 0, tail: "" }));
  const r = await run(w, box);
  assert.equal(r.status, "unmeasured");
  assert.match(r.summary, /UNMEASURED after 1 retry \(infra\): shootout fails on the champion too/);
  const champRuns = box.calls.filter((c) => c.stage === "shootout" && c.variants?.[0]?.name === "champion");
  assert.equal(champRuns.length, 2, "one control per attempt");
  assert.equal(w.ledger.query({ kind: "lever" }).length, 0, "unmeasured says nothing about the variants");
});

test("refusals: too many variants, a reserved or repeated name, a quote in an env value, a commit that does not resolve", async () => {
  const w = workspace();
  const go = (vs: any[]) => submitShootout(deps(w), { lever: "x", hypothesis: "h", family: "f", recipe: "shootout" }, vs);
  assert.match((await go(Array.from({ length: 7 }, () => ({ commit: "champion" })))).text, /give 1 to 6 variants \(got 7\)/);
  assert.match((await go([{ name: "champion" }])).text, /variant name "champion"/);
  assert.match((await go([{ name: "a" }, { name: "a" }])).text, /names must differ/);
  assert.match((await go([{ name: "a", env: { X: "it's" } }])).text, /single quote/);
  assert.match((await go([{ name: "a", commit: "deadbeef" }])).text, /deadbeef is not a commit/);
  assert.match((await submitShootout(deps(w), { lever: "x", hypothesis: "h", family: "f", recipe: "default" }, [{ name: "a" }])).text, /not a shootout recipe/);
});
