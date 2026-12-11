// loom_profile with a recipe (lib/recipeprofile.ts, docs/submit.md "Profile"): the profile step runs on the recipe's
// machine through its transport, the outputs come back, the recipe's parser makes the table the agent reads. Box steps
// go to a fake transport; git and the parser run for real in temp dirs. No network, no box, no GPU.
//
//   node --test test/recipe-profile.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { Ledger } from "../lib/ledger.ts";
import { takeNext } from "../lib/queue.ts";
import { hotspotTable, runRecipeProfile, startProfileJob } from "../lib/recipeprofile.ts";
import { submitRecipe } from "../lib/submit.ts";
import { processItem } from "../lib/submitrun.ts";
import { type StepRequest, type Transport, getTransport, loadTransports } from "../lib/transport.ts";
import { tmp } from "./helpers.ts";

const sh = (cwd: string, cmd: string) => {
  const r = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

const HOT = ['LOOM_HOTSPOT {"kernel":"gemm_q4","pct":41.5,"calls":960,"ms":12.25}', 'LOOM_HOTSPOT {"kernel":"attn_decode","pct":22,"calls":480}', 'LOOM_HOTSPOT {"kernel":"rmsnorm","pct":3.1,"calls":1920}'].join("\n");

function workspace(profile: Record<string, unknown>) {
  const ws = tmp("prof-ws-");
  sh(ws, "git init -q && mkdir src && echo v1 > src/k.txt && git add -A && git -c user.name=t -c user.email=t@t commit -qm base");
  const recipe = { transport: "boxjob", box: "box-a", stage: "echo staged {commit}", candDir: "/box/{commit}", build: "build {candDir}", bench: { cmd: "bench {candDir} {championDir} {pairs} {offset}", looks: [3], metrics: ["m_tps"] }, profile, retries: 1 };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ws, source: ["src"], boxes: [{ name: "box-a", host: "u@box-a" }], submit: { recipes: { default: recipe } } }));
  const cfg = loadConfig(ws);
  return { ws, cfg, ledger: new Ledger(cfg.ledgerPath), git: new Git(defaultRunner, ws, cfg.source) };
}

function fakeBox(answer: (req: StepRequest) => { rc: number; tail: string; files?: Record<string, string> }) {
  const calls: StepRequest[] = [];
  const t: Transport = {
    name: "boxjob",
    async run(_cfg, req) {
      calls.push(req);
      return { files: {}, phases: {}, waitS: 0, holdS: 1, ...answer(req) };
    },
  };
  return { t, calls };
}

const run = (w: ReturnType<typeof workspace>, box: ReturnType<typeof fakeBox>, input: { scenario: string; commit?: string }) =>
  loadTransports().then(() => runRecipeProfile({ cfg: w.cfg, git: w.git, run: defaultRunner, transport: (n) => (n === "boxjob" ? box.t : getTransport(n)), sleep: async () => {} }, input));

test("LOOM_HOTSPOT lines become a table by time %, capped", () => {
  const t = hotspotTable(`noise\n${HOT}\nLOOM_HOTSPOT {bad json}`, 2)!;
  const lines = t.split("\n");
  assert.match(lines[0], /^kernel\s+time %\s+calls\s+ms$/);
  assert.match(lines[1], /^gemm_q4\s+41\.5\s+960\s+12\.25$/);
  assert.match(lines[2], /^attn_decode\s+22\.0\s+480$/);
  assert.equal(lines[3], "(1 more below 22.0%)");
  assert.equal(hotspotTable("nothing here"), undefined);
});

test("the champion profiled on the recipe's machine: staged and built once, {scenario} filled, the agent gets the table only", async () => {
  const w = workspace({ cmd: "prof {candDir} --scenario {scenario} --out {out}", scenarios: ["dec", "pf8k"] });
  const box = fakeBox((req) => (req.stage === "profile" ? { rc: 0, tail: `loading...\n${"x".repeat(5000)}\n${HOT}` } : { rc: 0, tail: "ok" }));
  const r = await run(w, box, { scenario: "pf8k" });
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(box.calls.map((c) => c.stage), ["build", "profile"]);
  assert.match(box.calls[1].cmd, /^prof \/box\/\w{40} --scenario pf8k --out \/box\/\w{40}\/loom-out\//);
  assert.match(r.text, /^Profile of champion HEAD|^Profile of champion \w+ in pf8k on box-a \(recipe default\):/);
  assert.match(r.text, /gemm_q4\s+41\.5\s+960/);
  assert.doesNotMatch(r.text, /xxxx/, "no raw log");
  assert.match(r.text, /Raw outputs: .*submit\/profiles\/p\d+-pf8k\/steps\//);
  // Again: the champion is prepared already.
  const box2 = fakeBox(() => ({ rc: 0, tail: HOT }));
  await run(w, box2, { scenario: "dec" });
  assert.deepEqual(box2.calls.map((c) => c.stage), ["profile"]);
  assert.match((await run(w, box2, { scenario: "long" })).text, /scenario long is not one of dec, pf8k/);
});

test("results fetched, then the recipe's parser on this machine; a commit other than the champion is staged and built itself; a parser failure is said", async () => {
  const w = workspace({ cmd: "prof {candDir} {scenario}", results: ["{out}/kernels.csv"], parse: "sort -t, -k2 -nr {files} | head -2 | sed 's/^/hot /'" });
  sh(w.ws, "echo v2 > src/k.txt && git -c user.name=t -c user.email=t@t commit -qam v2");
  const cand = sh(w.ws, "git rev-parse HEAD");
  sh(w.ws, "git checkout -q HEAD~1");
  const box = fakeBox((req) => {
    if (req.stage !== "profile") return { rc: 0, tail: "" };
    assert.deepEqual(req.results!.length, 1);
    assert.match(req.results![0], /^\/box\/\w{40}\/loom-out\/.*\/kernels\.csv$/);
    fs.mkdirSync(req.localDir!, { recursive: true });
    const f = path.join(req.localDir!, "kernels.csv");
    fs.writeFileSync(f, "a,10\nb,70\nc,20\n");
    return { rc: 0, tail: "profiled", files: { [req.results![0]]: f } };
  });
  const r = await run(w, box, { scenario: "dec", commit: cand.slice(0, 8) });
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, new RegExp(`^Profile of ${cand.slice(0, 10)} in dec`));
  assert.match(r.text, /hot b,70\nhot c,20\nRaw outputs/);
  assert.deepEqual(box.calls.map((c) => `${c.stage} ${c.cmd.includes(cand) ? "cand" : "champ"}`), ["build cand", "profile cand"], "only what is profiled is built");
  const bad = workspace({ cmd: "prof", parse: "echo boom >&2; exit 3" });
  const r2 = await run(bad, fakeBox(() => ({ rc: 0, tail: "x" })), { scenario: "dec" });
  assert.match(r2.text, /the parser failed \(exit 3\): boom/);
});

test("a profile step that keeps failing comes back with its class and log lines, after the recipe's retries", async () => {
  const w = workspace({ cmd: "prof {scenario}" });
  const box = fakeBox((req) => (req.stage === "profile" ? { rc: 1, tail: "Traceback\nRuntimeError: no counters" } : { rc: 0, tail: "" }));
  const r = await run(w, box, { scenario: "dec" });
  assert.equal(r.ok, false);
  assert.match(r.text, /not run: infra: the champion's own profile failed \(exit 1\) \(after 1 retries\)\n[\s\S]*RuntimeError: no counters/);
});

test("startProfileJob: a job named loom-profile-* running profile-run.mjs; a bad scenario or no profile step is refused at once", () => {
  const w = workspace({ cmd: "prof {scenario}", scenarios: ["dec"] });
  const started: Array<{ name: string; cmd: string }> = [];
  const store = { start: (o: { name: string; cmd: string; cwd: string }) => void started.push(o) };
  const ok = startProfileJob(w.cfg, store, { scenario: "dec", commit: "abc123" }, 1_000_000);
  assert.equal(ok.ok, true);
  assert.equal(started[0].name, `loom-profile-dec-${(1_000_000).toString(36)}`);
  assert.match(started[0].cmd, /scripts\/profile-run\.mjs' '[^']+' 'dec' 'default' 'abc123'$/);
  assert.match(ok.text, /The hotspot table arrives when the job ends.*do not poll/);
  assert.match(startProfileJob(w.cfg, store, { scenario: "pf8k" }).text, /scenario pf8k is not one of dec/);
  const none = workspace({});
  assert.match(startProfileJob(none.cfg, store, { scenario: "dec" }).text, /no recipe in submit\.recipes has a profile step/);
  assert.equal(started.length, 1);
});

test("the profile of a keep shows the parsed table in the verdict", async () => {
  const w = workspace({ cmd: "prof {candDir} {scenario}", scenarios: ["dec"] });
  await loadTransports();
  sh(w.ws, "echo v2 > src/k.txt && git -c user.name=t -c user.email=t@t commit -qam v2");
  const head = sh(w.ws, "git rev-parse HEAD");
  const sub = await submitRecipe({ cfg: w.cfg, ledger: w.ledger, git: w.git, run: defaultRunner, startRunner: () => {} }, { lever: "l", hypothesis: "h", family: "f", recipe: "default" }, head);
  assert.equal(sub.kind, "queued", sub.text);
  const pairs = (n: number, o: number) => Array.from({ length: n }, (_, k) => `LOOM_PAIR ${JSON.stringify({ order: (o + k) % 2 ? "BA" : "AB", champion: { m_tps: 100 + k }, candidate: { m_tps: (100 + k) * 1.05 } })}`).join("\n");
  const box = fakeBox((req) => (req.stage === "bench" ? { rc: 0, tail: pairs(3, 0) } : req.stage === "profile" ? { rc: 0, tail: HOT } : { rc: 0, tail: "" }));
  const item = takeNext(w.cfg.stateDir, process.pid, (it) => !!it.input.recipe)!;
  const r = await processItem({ cfg: w.cfg, ledger: w.ledger, git: w.git, transport: (n) => (n === "boxjob" ? box.t : getTransport(n)), sleep: async () => {} }, item);
  assert.equal(r.status, "kept", r.summary);
  assert.match(box.calls.find((c) => c.stage === "profile")!.cmd, / dec$/, "the first of profile.scenarios");
  assert.match(r.summary, /profile \(.*profile\.log\):\nkernel\s+time %[\s\S]*gemm_q4\s+41\.5/);
});
