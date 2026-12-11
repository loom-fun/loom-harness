// The release recipe (lib/releaserecipe.ts, docs/submit.md "Release"): steps in order through the transport; publish
// steps only with a person's approval of the exact commit; done steps are not run again. Box steps go to a fake
// transport, local steps run for real (bash) in temp dirs. No network, no hub, no box.
//
//   node --test test/release-recipe.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { loadConfig, resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { readEvents } from "../lib/events.ts";
import { Git } from "../lib/git.ts";
import { recordDecision } from "../lib/orchestrator.ts";
import { parseRecipe } from "../lib/recipe.ts";
import { approveRelease, releaseApproval, runRelease, startReleaseJob } from "../lib/releaserecipe.ts";
import { type StepRequest, type Transport, getTransport, loadTransports } from "../lib/transport.ts";
import { tmp } from "./helpers.ts";

const sh = (cwd: string, cmd: string) => {
  const r = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

const RELEASE = (approve: string[] = []) => ({
  kind: "release",
  transport: "boxjob",
  box: "box-a",
  candDir: "/box/{commit}",
  build: "build {candDir}",
  release: {
    steps: [
      { name: "verify", cmd: "verify {candDir}" },
      { name: "card", cmd: "echo card for {commit} > {workspace}/card.md", where: "local" },
      { name: "gates", cmd: "gates {candDir}" },
      { name: "push-hub", cmd: "echo pushed {commit} >> {workspace}/pushed.log", where: "local", publish: true },
    ],
    approve,
  },
});

function workspace(approve: string[] = []) {
  const ws = tmp("rel-ws-");
  sh(ws, "git init -q && mkdir src && echo v1 > src/k.txt && git add -A && git -c user.name=t -c user.email=t@t commit -qm base");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ws, source: ["src"], boxes: [{ name: "box-a", host: "u@box-a" }], submit: { recipes: { release: RELEASE(approve) } } }));
  const cfg = loadConfig(ws);
  return { ws, cfg, git: new Git(defaultRunner, ws, cfg.source), head: sh(ws, "git rev-parse HEAD") };
}

function fakeBox(answer: (req: StepRequest) => { rc: number; tail: string } = () => ({ rc: 0, tail: 'LOOM_GATE {"name":"exact","pass":true}' })) {
  const calls: StepRequest[] = [];
  const t: Transport = { name: "boxjob", async run(_c, req) { calls.push(req); return { files: {}, phases: {}, waitS: 0, holdS: 0, ...answer(req) }; } };
  return { t, calls };
}

const release = async (w: ReturnType<typeof workspace>, box: ReturnType<typeof fakeBox>, commit?: string) => {
  await loadTransports();
  return runRelease({ cfg: w.cfg, git: w.git, run: defaultRunner, transport: (n) => (n === "boxjob" ? box.t : getTransport(n)), sleep: async () => {} }, { recipe: "release", ...(commit ? { commit } : {}) });
};

test("a release recipe parses: steps with where and publish; publish steps last; approve tokens are commits", () => {
  const cfgOf = (rel: Record<string, unknown>) => resolveConfig({ workspace: "/w", boxes: [{ name: "box-a", host: "h" }], submit: { recipes: { rel } } }, { cwd: "/w", home: "/h" });
  const ok = parseRecipe(cfgOf(RELEASE(["abcdef1"])), "rel");
  assert.ok("recipe" in ok, JSON.stringify(ok));
  assert.deepEqual(ok.recipe.release!.steps.map((s) => [s.name, s.where, s.publish]), [["verify", "box", false], ["card", "local", false], ["gates", "box", false], ["push-hub", "local", true]]);
  const bad = parseRecipe(cfgOf({ kind: "release", release: { steps: [{ name: "push", cmd: "p", publish: true }, { name: "verify", cmd: "v" }, { name: "x" }], approve: ["yes"] } }), "rel");
  assert.ok("errors" in bad);
  assert.match(bad.errors.join("\n"), /release step x has no cmd[\s\S]*publish steps must come after every other step[\s\S]*release\.approve yes is not a commit/);
  assert.match(((parseRecipe(cfgOf({ kind: "release" }), "rel") as any).errors ?? []).join(), /release\.steps is empty/);
});

test("without an approval: every step before publishing runs, then it stops, tells the overseer, and publishes nothing", async () => {
  const w = workspace();
  const box = fakeBox();
  const r = await release(w, box);
  assert.equal(r.status, "awaiting-approval", r.text);
  assert.deepEqual(r.ran, ["verify", "card", "gates"]);
  assert.deepEqual(box.calls.map((c) => c.stage), ["build", "release", "release"]);
  assert.equal(fs.readFileSync(path.join(w.ws, "card.md"), "utf-8").trim(), `card for ${w.head}`, "a local step ran here");
  assert.equal(fs.existsSync(path.join(w.ws, "pushed.log")), false, "nothing published");
  assert.match(r.text, new RegExp(`AWAITING APPROVAL[\\s\\S]*loom-pi submit approve-release release ${w.head.slice(0, 12)}`));
  const ev = readEvents(w.cfg.stateDir).filter((e) => e.type === "ready-for-release");
  assert.equal(ev.length, 1);
  // Again without an approval: nothing is redone, it still waits.
  const box2 = fakeBox();
  const r2 = await release(w, box2);
  assert.equal(r2.status, "awaiting-approval");
  assert.deepEqual([box2.calls.length, r2.skipped], [0, ["verify", "card", "gates"]]);
});

test("an approval of this exact commit (decision) publishes once; approvals of another commit or recipe do not count", async () => {
  const w = workspace();
  await release(w, fakeBox());
  recordDecision(w.cfg, "approve release other " + w.head.slice(0, 12));
  recordDecision(w.cfg, "approve release release 1234567");
  assert.equal(releaseApproval(w.cfg.stateDir, { name: "release", release: { steps: [], approve: [] } }, w.head).ok, false);
  assert.throws(() => approveRelease(w.cfg, "release", "HEAD"), /7 to 40 hex characters/);
  approveRelease(w.cfg, "release", w.head.slice(0, 9), "overseer");
  const r = await release(w, fakeBox());
  assert.equal(r.status, "released", r.text);
  assert.deepEqual([r.ran, r.skipped], [["push-hub"], ["verify", "card", "gates"]]);
  assert.equal(fs.readFileSync(path.join(w.ws, "pushed.log"), "utf-8").trim(), `pushed ${w.head}`);
  assert.match(fs.readFileSync(path.join(w.cfg.stateDir, "submit", "releases", "release", w.head, "push-hub.done"), "utf-8"), /approved by decision d\w+/);
  assert.equal(readEvents(w.cfg.stateDir).at(-1)!.type, "released");
  // Never twice for the same commit.
  const r2 = await release(w, fakeBox());
  assert.deepEqual([r2.status, r2.ran], ["released", []]);
  assert.equal(fs.readFileSync(path.join(w.ws, "pushed.log"), "utf-8").trim().split("\n").length, 1);
});

test("a config approval token for the commit publishes; a step that fails (or prints a failing gate) stops the release before publishing", async () => {
  const base = workspace();
  const w = workspace();
  fs.writeFileSync(path.join(w.ws, "loom-distro.json"), JSON.stringify({ workspace: w.ws, source: ["src"], boxes: [{ name: "box-a", host: "u@box-a" }], submit: { recipes: { release: RELEASE([w.head.slice(0, 7)]) } } }));
  const w2 = { ...w, cfg: loadConfig(w.ws) };
  const r = await release(w2, fakeBox());
  assert.equal(r.status, "released", r.text);
  assert.match(fs.readFileSync(path.join(w2.cfg.stateDir, "submit", "releases", "release", w.head, "push-hub.done"), "utf-8"), /release\.approve \w{7} in loom-distro\.json/);
  const bad = fakeBox((req) => (req.cmd.startsWith("gates") ? { rc: 0, tail: 'LOOM_GATE {"name":"exact","pass":false,"detail":"3/48 differ"}' } : { rc: 0, tail: "" }));
  const f = await release(base, bad);
  assert.equal(f.status, "failed");
  assert.equal(f.failedStep, "gates");
  assert.match(f.text, /FAILED at gates \(runtime\): release failed \(exit 1\); passed before it: verify, card\n[\s\S]*gate exact failed \(3\/48 differ\)/);
  assert.equal(readEvents(base.cfg.stateDir).at(-1)!.type, "release-failed");
  assert.equal(fs.existsSync(path.join(base.ws, "pushed.log")), false);
});

test("startReleaseJob: a loom-release-* job running release-run.mjs; a recipe that is not a release one is refused", () => {
  const w = workspace();
  const started: Array<{ name: string; cmd: string }> = [];
  const store = { start: (o: { name: string; cmd: string; cwd: string }) => void started.push(o) };
  const r = startReleaseJob(w.cfg, store, { recipe: "release", commit: "abc1234" }, 99);
  assert.equal(r.ok, true);
  assert.equal(started[0].name, "loom-release-release-2r");
  assert.match(started[0].cmd, /scripts\/release-run\.mjs' '[^']+' 'release' 'abc1234'$/);
  assert.match(startReleaseJob(w.cfg, store, { recipe: "nope" }).text, /no recipe nope/);
});

test("the lane's guard refuses to record a release approval from its own shell or a job", async () => {
  const { approvesRelease, checkCommand } = await import("../lib/guard.ts");
  for (const c of ["loom-pi submit approve-release release abc1234", "cd /w && loom-pi decide 'approve release release abc1234'", "node -e 'approveRelease(cfg, \"r\", \"abc1234\")'"]) {
    assert.match(approvesRelease(c)?.reason ?? "", /a person's decision/, c);
    assert.match(checkCommand(c, { foreignGpu: [], markerPresent: false, maxBashTimeoutS: 600 } as any)?.reason ?? "", /a person's decision/);
  }
  for (const c of ["loom-pi submit release release", "loom-pi decide 'stop the lane'", "loom-pi submit status"]) assert.equal(approvesRelease(c), undefined, c);
});
