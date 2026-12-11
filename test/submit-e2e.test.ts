// loom_submit end to end (docs/submit.md): the front queues a committed candidate, the runner (lib/submitrun.ts) runs
// the recipe through a transport, conclude records it like loom_try. Box steps go to a fake transport that answers by
// step and arm; laptop steps and the local-only workspace run for real on this machine (bash, git, temp dirs). No
// network, no box, no GPU, no sleeps on real time.
//
//   node --test test/submit-e2e.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { Ledger } from "../lib/ledger.ts";
import { readEvents } from "../lib/events.ts";
import { readCalibration } from "../lib/calibrate.ts";
import { readClosedDoors } from "../lib/closeddoors.ts";
import { takeNext, takeResults } from "../lib/queue.ts";
import { readState } from "../lib/state.ts";
import { submitRecipe } from "../lib/submit.ts";
import { calibrateRecipe, processItem } from "../lib/submitrun.ts";
import { type StepRequest, type Transport, getTransport, loadTransports } from "../lib/transport.ts";
import { tmp } from "./helpers.ts";

const sh = (cwd: string, cmd: string) => {
  const r = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

function workspace(recipe: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const ws = tmp("sub-ws-");
  sh(ws, "git init -q && mkdir src && echo v1 > src/k.txt && git add -A && git -c user.name=t -c user.email=t@t commit -qm base");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ws, source: ["src"], closedDoors: { enabled: true }, submit: { recipes: { default: recipe } }, ...extra }));
  const cfg = loadConfig(ws);
  return { ws, cfg, ledger: new Ledger(cfg.ledgerPath), git: new Git(defaultRunner, ws, cfg.source) };
}

type W = ReturnType<typeof workspace>;
type Answer = { rc: number; tail: string };
type Call = { step: string; champion: boolean; pairs: number; offset: number; tag: string };

/** A box transport that answers from `answer`; the recipe's templates put candDir and championDir side by side. */
function fakeBox(answer: (c: Call, n: number) => Answer) {
  const calls: Call[] = [];
  const t: Transport = {
    name: "boxjob",
    async run(_cfg, req: StepRequest) {
      const w = req.cmd.split(/\s+/);
      const c: Call = { step: req.stage, champion: w[1] === w[2], pairs: Number(w[3] ?? 0), offset: Number(w[4] ?? 0), tag: req.tag };
      calls.push(c);
      const a = answer(c, calls.filter((x) => x.step === c.step).length);
      return { ...a, files: {}, phases: {}, waitS: 0, holdS: 0 };
    },
  };
  return { t, calls };
}

/** LOOM_PAIR lines in ABBA order from `offset`, candidate = champion x (1 + gain + jitter). */
const pairs = (n: number, offset: number, gainPct: number, jitterPct = 0.1) =>
  Array.from({ length: n }, (_, k) => {
    const i = offset + k;
    const c = 100 + (i % 3);
    const t = c * (1 + (gainPct + (i % 2 ? jitterPct : -jitterPct)) / 100);
    return `LOOM_PAIR ${JSON.stringify({ order: i % 2 ? "BA" : "AB", champion: { m_tps: c, lat_ms: 10 }, candidate: { m_tps: t, lat_ms: 10 } })}`;
  }).join("\n");

const BOX_RECIPE = {
  transport: "boxjob",
  box: "box-a",
  stage: "echo staged {commit} into {candDir}",
  candDir: "/box/{commit}",
  build: "build {candDir} {championDir}",
  bench: { cmd: "bench {candDir} {championDir} {pairs} {offset}", looks: [3, 6], metrics: ["m_tps", "lat_ms"], primary: ["m_tps"] },
  gates: [{ name: "exact", cmd: "gate {candDir} {championDir}" }],
  keep: { noiseFloorPct: 0.5, maxRegressPct: 2 },
  retries: 2,
};

const boxWs = (recipe: Record<string, unknown> = BOX_RECIPE) => workspace(recipe, { boxes: [{ name: "box-a", host: "u@box-a" }] });

async function submitAndRun(w: W, box: ReturnType<typeof fakeBox>, o: { lever?: string; edit?: string; now?: () => number; primary?: string[] } = {}) {
  await loadTransports();
  fs.writeFileSync(path.join(w.ws, "src", "k.txt"), o.edit ?? "v2\n");
  sh(w.ws, "git add -A && git -c user.name=t -c user.email=t@t commit -qm cand");
  const head = sh(w.ws, "git rev-parse HEAD");
  const sub = await submitRecipe({ cfg: w.cfg, ledger: w.ledger, git: w.git, run: defaultRunner, startRunner: () => {} }, { lever: o.lever ?? "tile 128", hypothesis: "fewer passes", family: "tiling", recipe: "default", ...(o.primary ? { primary: o.primary } : {}) }, head);
  assert.equal(sub.kind, "queued", sub.text);
  const item = takeNext(w.cfg.stateDir, process.pid, (it) => !!it.input.recipe)!;
  const sleeps: number[] = [];
  const r = await processItem({ cfg: w.cfg, ledger: w.ledger, git: w.git, transport: (n) => (n === "boxjob" ? box.t : getTransport(n)), sleep: async (ms) => void sleeps.push(ms), now: o.now }, item);
  const verdict = JSON.parse(fs.readFileSync(path.join(w.cfg.stateDir, "submit", item.frozen.trial, "verdict.json"), "utf-8"));
  return { ...r, trial: item.frozen.trial, head, sleeps, verdict };
}

const levers = (w: W) => w.ledger.query({ kind: "lever" });

const passGate = (c: Call): Answer => ({ rc: 0, tail: 'LOOM_GATE {"name":"exact","pass":true,"detail":"48/48"}' });

test("keep: staged, built (champion once), benched to a decision, gated, kept as the champion with measuredOn; the lane gets deltas with CIs and gates", async () => {
  const w = boxWs();
  const box = fakeBox((c) => (c.step === "bench" ? { rc: 0, tail: pairs(c.pairs, c.offset, 3) } : c.step === "gate" ? passGate(c) : { rc: 0, tail: "ok" }));
  const r = await submitAndRun(w, box);
  assert.equal(r.status, "kept", r.summary);
  assert.match(r.summary, /^t1 tile 128: KEPT vs HEAD \w+ on box-a \(uncalibrated[^)]*\), 3 pairs: m_tps \+2\.\d\d% \[/);
  assert.match(r.summary, /m_tps: 10\d\.\d\d -> 10\d\.\d\d \(\+2\.\d\d% \[\+\d\.\d\d%, \+\d\.\d\d%\], better, n=3\)/);
  assert.match(r.summary, /gates: exact pass \(48\/48\)/);
  assert.deepEqual(box.calls.map((c) => `${c.step}${c.champion ? "*" : ""}`), ["build*", "build", "bench", "gate"], "the champion's build first, one look decided, then the gate");
  const champ = readState(w.cfg.stateDir).champion!;
  assert.deepEqual([champ.label, champ.measuredOn], ["t1", "box-a"]);
  assert.equal(sh(w.ws, "git log -1 --format=%s"), champ.commit && sh(w.ws, `git log -1 --format=%s ${champ.commit}`));
  assert.match(sh(w.ws, "git log -1 --format=%s"), /^champion t1: tile 128 \(loom_submit default on box-a: m_tps \+2/);
  assert.deepEqual(levers(w).map((l) => [l.lever, l.outcome]), [["tile 128", "kept"]]);
  assert.deepEqual([r.verdict.verdict, r.verdict.status, r.verdict.measuredOn, r.verdict.uncalibrated, r.verdict.gates[0].pass, r.verdict.pairs], ["kept", "kept", "box-a", true, true, 3]);
  assert.match(r.verdict.summary, /^t1 tile 128: KEPT vs HEAD \w+ on box-a/, "one line for the overseer watcher");
  assert.equal(takeResults(w.cfg.stateDir)[0].report.status, "kept", "delivered like a loom_try result");
  assert.equal(readEvents(w.cfg.stateDir).at(-1)!.type, "kept");
  // A second candidate on the new champion: the champion (t1) is prepared once, from its own commit.
  const box2 = fakeBox((c) => (c.step === "bench" ? { rc: 0, tail: pairs(c.pairs, c.offset, -3) } : { rc: 0, tail: "" }));
  const r2 = await submitAndRun(w, box2, { lever: "tile 256", edit: "v3\n" });
  assert.equal(r2.status, "rejected");
  assert.deepEqual(box2.calls.map((c) => `${c.step}${c.champion ? "*" : ""}`), ["build*", "build", "bench"]);
});

test("reject: a worse primary ends at the first look; no gate runs; a closed door and a rejected lever are recorded", async () => {
  const w = boxWs();
  const box = fakeBox((c) => (c.step === "bench" ? { rc: 0, tail: pairs(c.pairs, c.offset, -3) } : { rc: 0, tail: "" }));
  const r = await submitAndRun(w, box);
  assert.equal(r.status, "rejected");
  assert.match(r.summary, /REJECTED vs HEAD \w+ on box-a .*: worse: m_tps -\d\.\d\d%[\s\S]*closed door/);
  assert.equal(box.calls.filter((c) => c.step === "gate").length, 0);
  assert.deepEqual(levers(w).map((l) => l.outcome), ["rejected"]);
  assert.equal(readClosedDoors(w.cfg).at(-1)!.lever, "tile 128");
  assert.equal(readState(w.cfg.stateDir).champion, undefined, "champion unchanged");
  assert.match(w.ledger.query({ kind: "variant" }).at(-1)!.verdict!, /^worse: /);
});

test("primary: a lever is judged on the metrics it targets; a metric the recipe does not measure is refused", async () => {
  // m_tps (the recipe's primary) is flat; lat_ms (lower is better) is 3% lower in every pair.
  const latPairs = (n: number, offset: number) =>
    Array.from({ length: n }, (_, k) => `LOOM_PAIR ${JSON.stringify({ order: (offset + k) % 2 ? "BA" : "AB", champion: { m_tps: 100, lat_ms: 10 + k * 0.01 }, candidate: { m_tps: 100, lat_ms: (10 + k * 0.01) * 0.97 } })}`).join("\n");
  const recipe = { ...BOX_RECIPE, bench: { ...BOX_RECIPE.bench, lowerIsBetter: ["lat_ms"] } };
  const answer = (c: Call): Answer => (c.step === "bench" ? { rc: 0, tail: latPairs(c.pairs, c.offset) } : c.step === "gate" ? passGate(c) : { rc: 0, tail: "" });
  const flat = await submitAndRun(boxWs(recipe), fakeBox(answer));
  assert.notEqual(flat.status, "kept", "judged on m_tps, which did not move");
  const w = boxWs(recipe);
  const lat = await submitAndRun(w, fakeBox(answer), { primary: ["lat_ms"] });
  assert.equal(lat.status, "kept", lat.summary);
  fs.writeFileSync(path.join(w.ws, "src", "k.txt"), "v9\n");
  const bad = await submitRecipe({ cfg: w.cfg, ledger: w.ledger, git: w.git, run: defaultRunner, startRunner: () => {} }, { lever: "x", hypothesis: "y", family: "z", recipe: "default", primary: ["ttft_ms"] });
  assert.equal(bad.kind, "refused");
  assert.match(bad.text, /primary ttft_ms is not a metric of recipe default \(m_tps, lat_ms\)/);
});

test("inconclusive: undecided after the last look; the looks continue the ABBA offset; the lane judges", async () => {
  const w = boxWs();
  const box = fakeBox((c) => (c.step === "bench" ? { rc: 0, tail: pairs(c.pairs, c.offset, 0.6, 4) } : { rc: 0, tail: "" }));
  const r = await submitAndRun(w, box);
  assert.equal(r.status, "inconclusive", r.summary);
  assert.deepEqual(box.calls.filter((c) => c.step === "bench").map((c) => [c.pairs, c.offset]), [[3, 0], [3, 3]]);
  assert.match(r.summary, /INCONCLUSIVE .* after 6 pairs: .*you judge/s);
  assert.deepEqual(levers(w).map((l) => l.outcome), ["inconclusive"]);
  assert.equal(readClosedDoors(w.cfg).length, 0);
});

test("infra retry then success: a dropped connection runs the step again (with a backoff) and never reaches the lane", async () => {
  const w = boxWs();
  const box = fakeBox((c, n) => (c.step === "bench" ? (n === 1 ? { rc: 255, tail: "Connection closed by 192.0.2.1 port 22" } : { rc: 0, tail: pairs(c.pairs, c.offset, 3) }) : c.step === "gate" ? passGate(c) : { rc: 0, tail: "" }));
  const r = await submitAndRun(w, box);
  assert.equal(r.status, "kept", r.summary);
  assert.equal(r.verdict.retries, 1);
  assert.deepEqual(r.sleeps, [60_000], "retryWaitS x the retry number");
});

test("infra exhaustion: unmeasured after the recipe's retries; no lever row, no door, an infra event", async () => {
  const w = boxWs();
  const box = fakeBox((c) => (c.step === "bench" ? { rc: 97, tail: "refused: too hot" } : { rc: 0, tail: "" }));
  const r = await submitAndRun(w, box);
  assert.equal(r.status, "unmeasured");
  assert.match(r.summary, /UNMEASURED after 2 retries \(infra\): .*busy, foreign GPU work, memory, disk or heat.*submit it again as is/);
  assert.equal(box.calls.filter((c) => c.step === "bench").length, 3);
  assert.equal(levers(w).length, 0);
  assert.equal(readClosedDoors(w.cfg).length, 0);
  assert.equal(readEvents(w.cfg.stateDir).at(-1)!.type, "infra");
});

test("compile failure: the candidate's build fails; the lane gets the class and only the relevant lines; the lever stays open", async () => {
  const w = boxWs();
  const noise = Array.from({ length: 60 }, (_, i) => `cc -c f${i}.c`).join("\n");
  const box = fakeBox((c) => (c.step === "build" && !c.champion ? { rc: 2, tail: `${noise}\nf61.c:12: error: 'tile' undeclared\nmake: *** [all] Error 1` } : { rc: 0, tail: "" }));
  const r = await submitAndRun(w, box);
  assert.equal(r.status, "failed");
  assert.match(r.summary, /FAILED \(compile\): build failed \(exit 2\)\n[\s\S]*error: 'tile' undeclared[\s\S]*Repair the change/);
  assert.ok(r.summary.length < 2200, "capped");
  assert.doesNotMatch(r.summary, /cc -c f1\.c\n/);
  assert.deepEqual(levers(w).map((l) => l.outcome), ["open"]);
  assert.equal(box.calls.filter((c) => c.step === "bench").length, 0);
});

test("runtime failure: the candidate's bench crashes while the champion's control runs", async () => {
  const w = boxWs();
  const box = fakeBox((c) => (c.step === "bench" ? (c.champion ? { rc: 0, tail: pairs(1, 0, 0) } : { rc: 1, tail: "Segmentation fault" }) : { rc: 0, tail: "" }));
  const r = await submitAndRun(w, box);
  assert.equal(r.status, "failed");
  assert.match(r.summary, /FAILED \(runtime\): bench crashed \(exit 1\) on the candidate; the champion runs/);
  assert.deepEqual(box.calls.filter((c) => c.step === "bench").map((c) => c.champion), [false, true]);
});

test("gate failure: the gate says fail on the candidate and passes on the champion: rejected (test) with a door", async () => {
  const w = boxWs();
  const box = fakeBox((c) => (c.step === "bench" ? { rc: 0, tail: pairs(c.pairs, c.offset, 3) } : c.step === "gate" ? (c.champion ? passGate(c) : { rc: 1, tail: 'LOOM_GATE {"name":"exact","pass":false,"detail":"47/48"}' }) : { rc: 0, tail: "" }));
  const r = await submitAndRun(w, box);
  assert.equal(r.status, "rejected");
  assert.match(r.summary, /REJECTED .*gate failed on the candidate and passes on the champion[\s\S]*gates: exact FAIL \(47\/48\)/);
  assert.equal(readClosedDoors(w.cfg).length, 1);
  assert.equal(readState(w.cfg.stateDir).champion, undefined);
});

test("HALT: a step that halts the box is never retried; the lane is told a person clears it", async () => {
  const w = boxWs();
  const box = fakeBox((c) => (c.step === "bench" ? { rc: 99, tail: "HALT: page fault" } : { rc: 0, tail: "" }));
  const r = await submitAndRun(w, box);
  assert.equal(r.status, "unmeasured");
  assert.equal(r.verdict.class, "halt");
  assert.equal(r.verdict.verdict, "halted");
  assert.match(r.summary, /NOT MEASURED: bench halted the box\. An incident went to the overseer; a person clears the halt/);
  assert.equal(box.calls.filter((c) => c.step === "bench").length, 1);
  assert.deepEqual(r.sleeps, []);
  assert.equal(levers(w).length, 0);
});

test("a local-only workspace: no boxes, the default local transport, a real bench script; calibrate A/A, then a calibrated keep", async () => {
  await loadTransports();
  // The bench reads each arm's tree (exported by the default stage) and prints one LOOM_PAIR per pair.
  const bench = `bash {workspace}/bench.sh {championDir} {candDir} {pairs} {offset}`;
  const w = workspace({ bench: { cmd: bench, looks: [3, 5], primary: ["speed"] }, gates: [{ name: "same", cmd: "bash {workspace}/gate.sh {candDir}" }], keep: { noiseFloorPct: 0.5 } });
  fs.writeFileSync(
    path.join(w.ws, "bench.sh"),
    `#!/bin/bash
# speed = 100 x the number in the arm's src/speed (default 1), with a little deterministic jitter per pair.
s() { [ -f "$1/src/speed" ] && cat "$1/src/speed" || echo 1; }
A=$(s "$1"); B=$(s "$2")
for ((i=$4; i<$4+$3; i++)); do
  j=$(( i % 2 ))
  o=$([ $j = 0 ] && echo AB || echo BA)
  echo "LOOM_PAIR {\\"order\\":\\"$o\\",\\"champion\\":{\\"speed\\":$(awk "BEGIN{print 100*$A + $j*0.05}")},\\"candidate\\":{\\"speed\\":$(awk "BEGIN{print 100*$B - $j*0.05}")}}"
done
`,
  );
  fs.writeFileSync(path.join(w.ws, "gate.sh"), `echo 'LOOM_GATE {"name":"same","pass":true}'\n`);
  const d = { cfg: w.cfg, ledger: w.ledger, git: w.git, sleep: async () => {} };
  const cal = await calibrateRecipe(d, "default", 4);
  assert.ok(cal.ok, JSON.stringify(cal));
  assert.equal(cal.cal.device, "local");
  assert.ok(readCalibration(w.cfg.stateDir, "local"));
  const r = await submitAndRun(w, fakeBox(() => ({ rc: 1, tail: "" })), { edit: "v2\n", lever: "speed up" });
  // That edit does not touch src/speed: both arms run at 100 -> no gain.
  assert.equal(r.status, "rejected", r.summary);
  assert.match(r.summary, /noise|no gain/);
  fs.writeFileSync(path.join(w.ws, "src", "speed"), "1.05\n");
  const k = await submitAndRun(w, fakeBox(() => ({ rc: 1, tail: "" })), { edit: "v3\n", lever: "faster" });
  assert.equal(k.status, "kept", k.summary);
  assert.equal(k.verdict.uncalibrated, false);
  assert.match(k.summary, /KEPT vs HEAD \w+ on local, 3 pairs: speed \+4\.9\d%/);
  assert.equal(readState(w.cfg.stateDir).champion!.measuredOn, "local");
  const rows = fs.readFileSync(path.join(w.cfg.stateDir, "box-runs.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(rows.some((x) => x.box === "local" && x.stage === "bench") && rows.some((x) => x.stage === "stage"), "a box-runs row per step");
});

test("runners: no recipes, no submit runner; with recipes the submit runner takes recipe items and trial runners never do", async () => {
  const { runnerJobs, runnersToStart, SUBMIT_JOB } = await import("../lib/pause.ts");
  const { JobStore } = await import("../lib/jobs.ts");
  const { enqueue, queued } = await import("../lib/queue.ts");
  const plain = workspace({ bench: { cmd: "b" } });
  fs.writeFileSync(path.join(plain.ws, "loom-distro.json"), JSON.stringify({ workspace: plain.ws }));
  const none = loadConfig(plain.ws);
  assert.ok(!runnerJobs(none).some((j) => j.name === SUBMIT_JOB));
  const w = boxWs();
  const store = new JobStore(path.join(w.cfg.stateDir, "jobs"));
  assert.ok(runnerJobs(w.cfg).some((j) => j.name === SUBMIT_JOB));
  assert.deepEqual(runnersToStart(w.cfg, store, [{ recipe: "default" }]).map((j) => j.name), [SUBMIT_JOB], "a recipe item starts only the submit runner");
  assert.ok(!runnersToStart(w.cfg, store, [{}]).some((j) => j.name === SUBMIT_JOB));
  // The submit runner script leaves plain trials queued and exits when no recipe item is left.
  enqueue(w.cfg.stateDir, { frozen: { trial: "t9", hash: "h", commit: "c", env: {}, submittedAt: new Date().toISOString() }, input: { lever: "plain trial" } });
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("../scripts/submit-run.mjs", import.meta.url).pathname, w.ws], { encoding: "utf-8", env: { ...process.env, LOOM_DISTRO_TEST: "1" }, timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(queued(w.cfg.stateDir).map((i) => i.frozen.trial), ["t9"]);
});

test("the loom_submit tool: hidden without recipes; with one it queues back to back, the submit runner job runs them and the verdicts arrive as messages; loom-pi submit list/status", async () => {
  const bench = `bash {workspace}/bench.sh {pairs} {offset}`;
  const w = workspace({ bench: { cmd: bench, looks: [3], primary: ["tok_s"] } });
  fs.writeFileSync(path.join(w.ws, "bench.sh"), `for ((i=$2; i<$2+$1; i++)); do echo "LOOM_PAIR {\\"champion\\":{\\"tok_s\\":$((100 + i % 2))},\\"candidate\\":{\\"tok_s\\":$((106 + i % 2))}}"; done\n`);
  const host = (cwd: string) => {
    const tools: Record<string, any> = {};
    const handlers: Record<string, Function[]> = {};
    const sent: string[] = [];
    let active = ["loom_try", "loom_submit", "loom_lead"];
    const pi: any = { on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool: (t: any) => (tools[t.name] = t), registerCommand() {}, sendMessage: (m: any) => sent.push(m.content), getActiveTools: () => active, setActiveTools: (a: string[]) => (active = a), events: { on() {}, emit() {} } };
    return { pi, tools, sent, active: () => active, start: async () => { for (const f of handlers.session_start ?? []) await f({}, { cwd }); }, stop: async () => { for (const f of handlers.session_shutdown ?? []) await f({}, {}); } };
  };
  const ext = (await import("../extensions/loom-bench.ts")).default;
  const none = workspace({ bench: { cmd: "b" } });
  fs.writeFileSync(path.join(none.ws, "loom-distro.json"), JSON.stringify({ workspace: none.ws }));
  const h0 = host(none.ws);
  ext(h0.pi);
  await h0.start();
  assert.ok(!h0.active().includes("loom_submit"), "no recipes: the tool costs no context");
  const h = host(w.ws);
  ext(h.pi);
  await h.start();
  assert.ok(h.active().includes("loom_submit"));
  for (const v of ["v2", "v3"]) {
    fs.writeFileSync(path.join(w.ws, "src", "k.txt"), `${v}\n`);
    const r = await h.tools.loom_submit.execute("1", { lever: `edit ${v}`, hypothesis: "faster", family: "test" });
    assert.match(r.content[0].text, /^t\d+ edit v\d: queued for recipe default on local/, r.content[0].text);
  }
  for (let i = 0; i < 600 && h.sent.length < 2; i++) await new Promise((res) => setTimeout(res, 100));
  await h.stop();
  assert.equal(h.sent.length, 2, h.sent.join("\n"));
  assert.match(h.sent[0], /^Result of t1:\nt1 edit v2: KEPT vs HEAD \w+ on local/);
  assert.match(h.sent[1], /^Result of t2:\nt2 edit v3: /);
  const cli = (...a: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("../scripts/launch.mjs", import.meta.url).pathname, "submit", ...a], { cwd: w.ws, encoding: "utf-8", env: { ...process.env, LOOM_DISTRO_TEST: "1" } });
  assert.match(cli("list").stdout, /^default: local on local, looks 3, primary tok_s, gates none, uncalibrated/);
  assert.match(cli("status").stdout, /nothing in flight\n.* t1 edit v2: kept on local, 3 pairs/);
});

test("submit.repo: a workspace that is not a repo submits commits of the code repo next to it; a keep moves that repo's champion", async () => {
  await loadTransports();
  const root = tmp("sub-split-");
  const ws = path.join(root, "lane");
  const repo = path.join(root, "code");
  fs.mkdirSync(ws);
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  sh(repo, "git init -q && echo v1 > src/k.txt && git add -A && git -c user.name=t -c user.email=t@t commit -qm base");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", source: ["src"], boxes: [{ name: "box-a", host: "u@box-a" }], submit: { repo: "../code", recipes: { default: { ...BOX_RECIPE, stage: "git -C {repo} rev-parse --verify {commit}" } } } }));
  const cfg = loadConfig(ws);
  assert.equal(cfg.submit.repo, repo);
  const git = new Git(defaultRunner, cfg.submit.repo, cfg.source);
  const ledger = new Ledger(cfg.ledgerPath);
  fs.writeFileSync(path.join(repo, "src", "k.txt"), "v2\n");
  sh(repo, "git add -A && git -c user.name=t -c user.email=t@t commit -qm cand");
  const head = sh(repo, "git rev-parse HEAD");
  const box = fakeBox((c) => (c.step === "bench" ? { rc: 0, tail: pairs(c.pairs, c.offset, 3) } : c.step === "gate" ? passGate(c) : { rc: 0, tail: "ok" }));
  const sub = await submitRecipe({ cfg, ledger, git, run: defaultRunner, startRunner: () => {} }, { lever: "tile 128", hypothesis: "fewer passes", family: "tiling", recipe: "default" }, head);
  assert.equal(sub.kind, "queued", sub.text);
  assert.equal(sh(repo, "git rev-parse refs/loom-distro/trials/t1"), head, "the trial ref is in the code repo");
  const item = takeNext(cfg.stateDir, process.pid, (it) => !!it.input.recipe)!;
  const r = await processItem({ cfg, ledger, git, transport: (n) => (n === "boxjob" ? box.t : getTransport(n)), sleep: async () => {} }, item);
  assert.equal(r.status, "kept", r.summary);
  assert.ok(fs.existsSync(path.join(ws, ".loom-distro", "state.json")), "state stays in the workspace");
  assert.match(sh(repo, "git log -1 --format=%s"), /^champion t1: tile 128/);
  const missing = await submitRecipe({ cfg, ledger, git, run: defaultRunner, startRunner: () => {} }, { lever: "x", hypothesis: "y", family: "z", recipe: "default" }, "0000000");
  assert.match(missing.text, new RegExp(`is not a commit in ${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});
