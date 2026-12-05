// The autonomous release (lib/autorelease.ts): policy, finish on the champion's exact package, release, devtest job file
// and ping, failure events with one retry for environmental failures, and no loops.
//
//   node --test test/autorelease.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { autoReleaseTick, environmental } from "../lib/autorelease.ts";
import { paneDraft } from "../lib/mux.ts";
import { resolveConfig } from "../lib/config.ts";
import { emitEvent, readEvents } from "../lib/events.ts";
import { JobStore } from "../lib/jobs.ts";
import { Ledger } from "../lib/ledger.ts";
import { updateState } from "../lib/state.ts";
import { tmp } from "./helpers.ts";

const H = 3_600_000;
function world(over: Record<string, unknown> = {}) {
  const ws = tmp("ws-");
  const cfg = resolveConfig({ workspace: ws, measure: { primary: ["dec_tps"] }, autoRelease: { enabled: true, devtest: { pane: "%57" } }, ...over }, { cwd: ws });
  const ledger = new Ledger(cfg.ledgerPath);
  const store = new JobStore(path.join(cfg.stateDir, "jobs"));
  let t = Date.parse("2026-11-25T12:00:00Z");
  const calls: string[] = [];
  const pings: string[] = [];
  let pingResult: string | undefined;
  const champion = (label: string, pkg: string, dec: number) =>
    updateState(cfg.stateDir, (s) => {
      s.champion = { label, hash: "h", commit: "c", pkg: path.join(cfg.stateDir, "pkgs", pkg), metrics: { dec_tps: dec }, ts: new Date(t).toISOString() } as any;
    });
  const row = (label: string, verdict: string, evidence: string, extra: Record<string, unknown> = {}) => ledger.append({ kind: "task", label, verdict, evidence, ts: new Date(t).toISOString(), ...extra } as any);
  const tick = () =>
    autoReleaseTick({
      cfg,
      store,
      ledger,
      now: () => t,
      startFinish: (label, pkg) => calls.push(`finish ${label} ${path.basename(pkg)}`),
      startRelease: () => calls.push("release"),
      ping: async (pane, text) => (pings.push(`${pane}: ${text}`), pingResult),
      mainBaseline: async () => "main@abc123 (t41)",
    });
  return { cfg, ledger, tick, calls, pings, champion, row, advance: (ms: number) => (t += ms), setPing: (r?: string) => (pingResult = r), events: () => readEvents(cfg.stateDir) };
}

test("first tick: earlier finishes and releases are history (no events, no devtest job); the policy then waits 3 h or a 1% gain", async () => {
  const w = world();
  w.champion("t8", "p8", 50);
  w.row("finish", "FAIL at gates-full", "t7", { text: "GATES FAIL" });
  w.ledger.append({ kind: "variant", label: "t8", verdict: "better", metrics: { dec_tps: 50 } } as any);
  w.row("release-dev", "PASS", "t8", { pkg: "p8", sha: "s8" });
  assert.equal(await w.tick(), "released: t8");
  assert.deepEqual(w.events(), []);
  assert.ok(!fs.existsSync(path.join(w.cfg.workspace, "devtest", "inbox")));
  w.advance(2 * H);
  w.champion("t9", "p9", 50.25); // +0.5%
  assert.match(await w.tick(), /^policy: only 2\.0 h and no primary metric up 1% since the last dev release \(t8\)/);
  w.champion("t9", "p9", 50.6); // +1.2%
  assert.match(await w.tick(), /^finish started: t9 p9 \(dec_tps \+1\.20% since the last dev release \(t8\)\)/);
  assert.deepEqual(w.calls, ["finish t9 p9"]);
});

test("finish on the champion's exact package, then release, then devtest's job file and a ping", async () => {
  const w = world();
  await w.tick(); // fresh state, no history
  w.champion("t58", "a04c325ddd", 48);
  w.row("finish", "PASS", "t58", { pkg: "360c47c757", text: "Finish PASS on champion t58" }); // the old, dirty build
  emitEvent(w.cfg, "kept", "t58 q19-moe-m256-xcarry-xclamp: pf8k_tps +0.90%", undefined, () => new Date("2026-11-25T12:00:30Z"));
  assert.match(await w.tick(), /^finish started: t58 a04c325ddd \(no earlier dev release\)/, "a finish of another build does not count");
  w.advance(20 * 60_000);
  w.row("finish", "PASS", "t58", { pkg: "a04c325ddd", text: "Finish PASS on champion t58: gates-full 971s, card-evidence 40s" });
  assert.match(await w.tick(), /^release started: t58 a04c325ddd/);
  w.advance(5 * 60_000);
  w.row("release-dev", "PASS", "t58", { pkg: "a04c325ddd", sha: "0123456789abcdef0123", text: "released t58 to dev" });
  assert.equal(await w.tick(), "released: t58");
  assert.deepEqual(w.calls, ["finish t58 a04c325ddd", "release"]);
  const job = fs.readFileSync(path.join(w.cfg.workspace, "devtest", "inbox", "0123456789abcdef0123.md"), "utf-8");
  assert.match(job, /^# Dev release 0123456789ab: champion t58/);
  assert.match(job, /- dev commit: 0123456789abcdef0123 \(dev branch\)/);
  assert.match(job, /- main baseline: main@abc123 \(t41\)/);
  assert.match(job, /## Changes since the previous release\n- .* UTC t58 q19-moe-m256-xcarry-xclamp: pf8k_tps \+0\.90%/);
  assert.match(job, /- finish: PASS at .*gates-full 971s/);
  assert.deepEqual(w.pings, ["%57: New dev release 0123456789ab (champion t58): job file devtest/inbox/0123456789abcdef0123.md; please test it against main."]);
  assert.equal(await w.tick(), "released: t58", "nothing more for the same champion");
  assert.equal(w.pings.length, 1);
});

test("failures: an event each; a quality failure stops, an environmental one is retried once; nothing loops", async () => {
  const w = world();
  await w.tick();
  w.champion("t60", "p60", 50);
  await w.tick();
  w.row("finish", "FAIL at gates-full", "t60", { pkg: "p60", text: "Finish stopped at gates-full: GATES FAIL golden" });
  assert.match(await w.tick(), /^stopped: the finish of t60 p60 failed/);
  for (let i = 0; i < 3; i++) assert.match(await w.tick(), /^stopped/);
  assert.deepEqual(w.calls, ["finish t60 p60"], "no retry after a quality failure");
  assert.deepEqual(w.events().map((e) => e.type), ["release-failed"]);
  assert.match(w.events()[0].text, /^finish of champion t60 failed: Finish stopped at gates-full: GATES FAIL golden$/);

  w.champion("t61", "p61", 52); // +4%: allowed at once
  await w.tick();
  w.row("finish", "FAIL at gates-full", "t61", { pkg: "p61", text: "Connection refused on http://127.0.0.1:8178" });
  assert.match(await w.tick(), /^finish started \(retry\): t61 p61/);
  w.row("finish", "FAIL at gates-full", "t61", { pkg: "p61", text: "Connection refused again" });
  assert.match(await w.tick(), /^stopped: the finish of t61 p61 failed twice/);
  assert.match(await w.tick(), /^stopped/);
  assert.deepEqual(w.calls, ["finish t60 p60", "finish t61 p61", "finish t61 p61"]);
  assert.match(w.events()[1].text, /\(environmental: retried once\)$/);
});

test("a release whose ping cannot be delivered (a draft in devtest's pane) says so; off does nothing", async () => {
  const w = world();
  await w.tick();
  w.champion("t70", "p70", 50);
  w.row("finish", "PASS", "t70", { pkg: "p70" });
  await w.tick();
  w.setPing("pane %57 has a draft (half a sentence), not typing over it");
  w.row("release-dev", "PASS", "t70", { pkg: "p70", sha: "feedbeef" });
  await w.tick();
  assert.ok(fs.existsSync(path.join(w.cfg.workspace, "devtest", "inbox", "feedbeef.md")));
  assert.match(w.events().at(-1)!.text, /^released t70 \(feedbeef\) and wrote the devtest job file, but did not ping devtest: pane %57 has a draft/);
  const off = world({ autoRelease: { enabled: false } });
  off.champion("t1", "p1", 50);
  assert.equal(await off.tick(), "off");
  assert.deepEqual(off.calls, []);
});

test("paneDraft: the text in a pane's input box; environmental failures", () => {
  const rule = "─".repeat(40);
  assert.equal(paneDraft(`out\n${rule}\n❯ \n${rule}\n  status`), "");
  assert.equal(paneDraft(`out\n${rule}\n❯ half a sentence\n${rule}\n  status`), "half a sentence");
  assert.equal(paneDraft(`${rule}\n\n${rule}\n~/dir (main)`), "");
  assert.equal(paneDraft("no box here"), undefined);
  assert.equal(environmental("ConnectionRefusedError: [Errno 111] Connection refused"), true);
  assert.equal(environmental("hf_push_dev: REFUSED: package was built with environment generator choices"), false);
  assert.equal(environmental("GATES FAIL level=full golden"), false);
});

test("holdWhileTesting: a champion kept while trials are in flight waits; after 10 quiet minutes the current champion is finished and released once", async () => {
  const w = world({ autoRelease: { enabled: true, holdWhileTesting: true, devtest: { pane: "%57" } } });
  const sd = w.cfg.stateDir;
  w.champion("t97", "e51233071f", 52);
  fs.mkdirSync(path.join(sd, "queue"), { recursive: true });
  fs.mkdirSync(path.join(sd, "stages", "running"), { recursive: true });
  fs.writeFileSync(path.join(sd, "queue", "t102.json"), "{}");
  assert.match(await w.tick(), /^holding while testing: 1 trial\(s\) and 0 stage task\(s\)/);
  fs.rmSync(path.join(sd, "queue", "t102.json"));
  fs.writeFileSync(path.join(sd, "stages", "running", "t99-1-long.json"), "{}");
  assert.match(await w.tick(), /0 trial\(s\) and 1 stage task\(s\)/, "stage tasks count too");
  fs.rmSync(path.join(sd, "stages", "running", "t99-1-long.json"));
  assert.match(await w.tick(), /^holding while testing: quiet for 0\.0 of 10 min/);
  w.advance(5 * 60_000);
  // A trial appears again: the quiet time starts over.
  fs.writeFileSync(path.join(sd, "queue", "t103.json"), "{}");
  assert.match(await w.tick(), /^holding while testing/);
  fs.rmSync(path.join(sd, "queue", "t103.json"));
  await w.tick();
  w.advance(9 * 60_000);
  assert.match(await w.tick(), /quiet for 9\.0 of 10 min/);
  assert.deepEqual(w.calls, []);
  // A newer champion (kept before the quiet) is the one released; minHours does not apply.
  w.champion("t102", "f00ba12345", 55);
  w.advance(60_000);
  await w.tick();
  assert.deepEqual(w.calls, ["finish t102 f00ba12345"]);
});

test("autoRelease.main: after a dev release, its main checks start once per dev sha (in a job), not again while evidence exists", async () => {
  const w = world({ autoRelease: { enabled: true, holdWhileTesting: true, main: { enabled: true, box: "rig3" }, devtest: { pane: "%57" } } });
  const started: string[] = [];
  const { autoReleaseTick } = await import("../lib/autorelease.ts");
  const { JobStore } = await import("../lib/jobs.ts");
  const store = new JobStore(path.join(w.cfg.stateDir, "jobs"));
  const { Ledger } = await import("../lib/ledger.ts");
  const ledger = new Ledger(w.cfg.ledgerPath);
  fs.mkdirSync(w.cfg.stateDir, { recursive: true });
  fs.writeFileSync(path.join(w.cfg.stateDir, "autorelease.json"), JSON.stringify({ seen: [], attempts: {}, last: { label: "t103", ts: new Date().toISOString(), metrics: {}, sha: "2e5ffb830755d61f60c7860be537700212da1289" } }));
  const tick = () => autoReleaseTick({ cfg: w.cfg, store, ledger, startMain: () => started.push("main"), startFinish: () => {}, startRelease: () => {}, ping: async () => undefined, mainBaseline: async () => "main" });
  assert.match(await tick(), /^main checks started for t103 \(2e5ffb830755\)/);
  await tick();
  assert.deepEqual(started, ["main"], "once per dev sha");
});

test("a finish waiting for the GPU is stale once the champion changes or its package is swapped (t4's finish waited 28 min, then ran on t13)", async () => {
  const { finishSuperseded } = await import("../lib/autorelease.ts");
  const { updateState } = await import("../lib/state.ts");
  const sd = tmp("sd-");
  assert.equal(finishSuperseded(sd, "t4", "/p/pkgs/aaaaaaaaaa"), undefined, "no champion: nothing to say");
  updateState(sd, (s) => void (s.champion = { label: "t4", pkg: "/p/pkgs/aaaaaaaaaa" } as any));
  assert.equal(finishSuperseded(sd, "t4", "/p/pkgs/aaaaaaaaaa"), undefined);
  updateState(sd, (s) => void (s.champion = { label: "t4", pkg: "/p/pkgs/bbbbbbbbbb" } as any));
  assert.equal(finishSuperseded(sd, "t4", "/p/pkgs/aaaaaaaaaa"), "champion t4's package is now bbbbbbbbbb");
  updateState(sd, (s) => void (s.champion = { label: "t13", pkg: "/p/pkgs/cccccccccc" } as any));
  assert.equal(finishSuperseded(sd, "t4", "/p/pkgs/aaaaaaaaaa"), "the champion is now t13");
});

test("releaseFinished: while the current champion is unfinished, the newest finished one is released if kept, better than the last release, clean and with the programs its finish recorded", async () => {
  const { finishedCandidate } = await import("../lib/autorelease.ts");
  const ws = tmp("ws-");
  const raw = { autoRelease: { enabled: true, releaseFinished: true, minHours: 1, minGainPct: 0.5, holdWhileTesting: false }, measure: { primary: ["dec_tps"] } };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
  const cfg = resolveConfig(raw, { cwd: ws });
  const ledger = new Ledger(cfg.ledgerPath);
  const t0 = Date.now() - 2 * 3600_000;
  const last = { label: "t27", pkg: "40b778d0e3", ts: new Date(t0).toISOString(), metrics: { dec_tps: 83.6 }, sha: "23bad65e" };
  await new Promise((r) => setTimeout(r, 5));
  ledger.append({ kind: "variant", label: "t37", verdict: "better", metrics: { dec_tps: 85 } } as any);
  ledger.append({ kind: "task", label: "finish", verdict: "PASS", evidence: "t37", pkg: "d0efb13d76" } as any);
  const pkg = path.join(cfg.stateDir, "pkgs", "d0efb13d76");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "llm_config.json"), "{}");
  const fd = path.join(ws, cfg.finish.dir, "t37-abc");
  fs.mkdirSync(fd, { recursive: true });
  fs.writeFileSync(path.join(fd, "DONE"), JSON.stringify({ verdict: "PASS", pkg: "d0efb13d76" }));
  fs.writeFileSync(path.join(fd, "card_inputs.json"), JSON.stringify({ programs_sha256: "P37" }));
  const now = Date.now();
  const p37 = () => "P37";
  assert.deepEqual(finishedCandidate(cfg, ledger, last, "t42", now, p37).cand, { label: "t37", pkg: "d0efb13d76", programs: "P37" });
  assert.match(finishedCandidate(cfg, ledger, last, "t37", now, p37).why, /current champion/);
  assert.match(finishedCandidate(cfg, ledger, last, "t42", now, () => "OTHER").why, /programs OTHER differ from its finish's record P37/);
  // The release policy: 30 min after the last release and only +0.12%: not yet.
  const recent = { ...last, ts: new Date(now - 1_800_000).toISOString(), metrics: { dec_tps: 84.9 } };
  assert.match(finishedCandidate(cfg, ledger, { ...recent, ts: new Date(t0).toISOString() }, "t42", now, p37).why, /h since the last dev release/);
  const notYet = finishedCandidate(cfg, ledger, recent, "t42", now, p37);
  assert.equal(notYet.cand, undefined);
  assert.match(notYet.why, /^t37: only 0\.5 h and no primary metric up 0\.5% since the last dev release \(t27\)/);
  // Kept before the last release: not an improvement on it.
  assert.match(finishedCandidate(cfg, ledger, { ...recent, ts: new Date(now + 1000).toISOString() }, "t42", now + 2000, p37).why, /no finish passed since|kept before the last release/);
  fs.writeFileSync(path.join(pkg, "llm_config.json"), JSON.stringify({ generator: { dirty_choices: ["draft.propose.head"] } }));
  assert.match(finishedCandidate(cfg, ledger, last, "t42", now, p37).why, /not clean/);
  fs.writeFileSync(path.join(pkg, "llm_config.json"), "{}");
  // The tick: t42's finish is running; the finished t37 is released (once), with its label and package.
  updateState(cfg.stateDir, (s) => void (s.champion = { label: "t42", pkg: path.join(cfg.stateDir, "pkgs", "1111111111"), hash: "h", metrics: { dec_tps: 86 }, ts: "" } as any));
  fs.writeFileSync(path.join(cfg.stateDir, "autorelease.json"), JSON.stringify({ seen: [], attempts: {}, last }));
  const store = new JobStore(path.join(cfg.stateDir, "jobs"));
  store.start({ name: "autorelease-finish", cmd: "sleep 30", cwd: ws });
  const started: string[] = [];
  const d = { cfg, store, ledger, programsOf: p37, startReleaseOf: (l: string, p: string) => void started.push(`${l} ${p}`), startFinish: () => assert.fail("no second finish"), mainBaseline: async () => "m" };
  try {
    assert.match(await autoReleaseTick(d), /^release started: finished champion t37 d0efb13d76 \(t42 is not finished yet/);
    assert.deepEqual(started, ["t37 d0efb13d76"]);
    assert.equal(await autoReleaseTick(d), "waiting for a running finish", "once per finished package");
    // Off by switch: as before.
    assert.equal(await autoReleaseTick({ ...d, cfg: { ...cfg, autoRelease: { ...cfg.autoRelease, releaseFinished: false } } }), "waiting for a running finish or release");
  } finally {
    await store.stop("autorelease-finish", 500);
  }
});

test("no finish on a champion package with environment choices while cleanChoices will swap it (t62's card step failed on it)", async () => {
  const ws = tmp("ws-");
  const raw = { autoRelease: { enabled: true, holdWhileTesting: false, minHours: 0 }, quality: { cleanChoices: { enabled: true, slug: "s" } } };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
  const cfg = resolveConfig(raw, { cwd: ws });
  const pkg = path.join(cfg.stateDir, "pkgs", "2e4bcd8d0d");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "llm_config.json"), JSON.stringify({ generator: { dirty_choices: ["decode.spec.gdn_fold"] } }));
  updateState(cfg.stateDir, (s) => void (s.champion = { label: "t62", pkg, hash: "h", metrics: {}, ts: "" } as any));
  fs.writeFileSync(path.join(cfg.stateDir, "autorelease.json"), JSON.stringify({ seen: [], attempts: {} }));
  const started: string[] = [];
  const d = { cfg, store: new JobStore(path.join(cfg.stateDir, "jobs")), ledger: new Ledger(cfg.ledgerPath), startFinish: (l: string) => void started.push(l), mainBaseline: async () => "m" };
  assert.match(await autoReleaseTick(d), /^waiting: champion t62's package 2e4bcd8d0d took decode\.spec\.gdn_fold from the environment/);
  assert.deepEqual(started, []);
  fs.writeFileSync(path.join(pkg, "llm_config.json"), "{}");
  assert.match(await autoReleaseTick(d), /^finish started: t62/);
});

test("autoRelease.main.batch: main checks wait for N dev releases since the last main (or H hours); the dev release packages since main are kept", async () => {
  const w = world({ autoRelease: { enabled: true, holdWhileTesting: true, main: { enabled: true, box: "rig3", batch: { minReleases: 3, maxHours: 12 } }, devtest: { pane: "%57" } } });
  const started: string[] = [];
  const { autoReleaseTick } = await import("../lib/autorelease.ts");
  const { JobStore } = await import("../lib/jobs.ts");
  const { readState } = await import("../lib/state.ts");
  const store = new JobStore(path.join(w.cfg.stateDir, "jobs"));
  const { Ledger } = await import("../lib/ledger.ts");
  const ledger = new Ledger(w.cfg.ledgerPath);
  fs.mkdirSync(w.cfg.stateDir, { recursive: true });
  ledger.append({ kind: "task", label: "release-main", evidence: "t100", verdict: "PASS", sha: "m100" } as any);
  const release = (label: string) => ledger.append({ kind: "task", label: "release-dev", evidence: label, verdict: "PASS", sha: `sha-${label}`, pkg: `pkg${label}` } as any);
  release("t101");
  release("t102");
  const last = (label: string) => fs.writeFileSync(path.join(w.cfg.stateDir, "autorelease.json"), JSON.stringify({ seen: ledger.query({ kind: "task" }).map((r) => r.id), attempts: {}, last: { label, ts: new Date().toISOString(), metrics: {}, sha: `sha-${label}` } }));
  last("t102");
  const tick = () => autoReleaseTick({ cfg: w.cfg, store, ledger, startMain: () => started.push("main"), startFinish: () => {}, startRelease: () => {}, ping: async () => undefined, mainBaseline: async () => "main" });
  await tick();
  assert.deepEqual(started, [], "2 of 3 dev releases: not yet");
  assert.deepEqual(readState(w.cfg.stateDir).pkgsInUse?.devSinceMain, ["pkgt101", "pkgt102"], "kept for the bisect");
  release("t103");
  last("t103");
  assert.match(await tick(), /^main checks started for t103 \(sha-t103\): 3 dev releases since the last main/);
  assert.deepEqual(started, ["main"]);
});
