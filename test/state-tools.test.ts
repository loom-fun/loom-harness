// State and limits through tools (item 12): loom_trial show, the champion's package and drift, the limits section
// from the config, no auto-continue while the agent's own job runs, and a job's ETA.
//
//   node --test test/state-tools.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { type JobStatus, jobEta } from "../lib/jobs.ts";
import { Ledger } from "../lib/ledger.ts";
import { applyPrompt, limitsSection } from "../lib/prompt.ts";
import { decideEnd } from "../lib/supervise.ts";
import { championLines, showTrial } from "../lib/trialshow.ts";
import { tmp } from "./helpers.ts";

function world() {
  const ws = tmp();
  const cfg = resolveConfig({ workspace: ws, noiseFloorPct: 0.5, measure: { primary: ["dec_tps"], guards: [{ name: "long64k", command: "x", marginPct: 2 }] }, trial: { maxInFlight: 4 } }, { cwd: ws });
  const ledger = new Ledger(path.join(cfg.stateDir, "experiments.jsonl"));
  return { cfg, ledger };
}

test("loom_trial show: verdict, mechanism, stages, pairs and drops, kernels, files, package (or that it was collected), source", () => {
  const { cfg, ledger } = world();
  fs.mkdirSync(path.join(cfg.stateDir, "pkgs", "abcdef0123"), { recursive: true });
  ledger.append({
    kind: "variant", label: "t13", vs: "t1", verdict: "better", hypothesis: "stack of exact wins", probe: "mechanism confirmed: dispatches 1121 -> 505",
    conditions: { hash: "abcdef0123456789" }, metrics: { dec_tps: 46.4 }, kernels: ["g_moe_gu"], limiters: { g_moe_gu: "max_waves" }, scope: ["kit/gen_moe.py"],
    stages: [{ name: "build", ok: true, seconds: 41 }, { name: "perf", ok: true, seconds: 380, detail: "6 pairs; 1 dropped for thermal drift" }],
    rounds: [{ c: { dec_tps: 45.9 }, t: { dec_tps: 46.4 }, tc: 50, tt: 51 }, { c: { dec_tps: 45.8 }, t: { dec_tps: 46.3 }, tc: 50, tt: 70 }],
  } as any);
  const text = showTrial(cfg, ledger, "t13");
  assert.match(text, /^t13 vs t1: better\nhypothesis: stack of exact wins\nmechanism: mechanism confirmed: dispatches 1121 -> 505\nstages: build 41s; perf 380s \(6 pairs; 1 dropped for thermal drift\)/);
  assert.match(text, /pairs: 2 measured, 1 dropped for thermal drift; dec_tps champion 45\.85 vs trial 46\.35/);
  assert.match(text, /kernels: g_moe_gu \(limited by max_waves\); full compile reports: loom_report t13 <kernel>/);
  assert.match(text, /package: .*pkgs\/abcdef0123\nsource: refs\/loom-distro\/trials\/t13$/);
  fs.rmSync(path.join(cfg.stateDir, "pkgs", "abcdef0123"), { recursive: true });
  assert.match(showTrial(cfg, ledger, "t13"), /\(collected: only the champion's and the baseline's packages are kept\)/);
  assert.match(showTrial(cfg, ledger, "t99"), /^No trial t99/);
});

test("the champion's package, and its drift: the latest champion arm against its numbers when kept", () => {
  const { cfg, ledger } = world();
  const st: any = { champion: { label: "t13", hash: "h", pkg: "/p/abc", metrics: { dec_tps: 49.22 }, ts: "x" } };
  ledger.append({ kind: "variant", label: "t16", vs: "t13", verdict: "noise", rounds: [{ c: { dec_tps: 45.9 }, t: { dec_tps: 46 } }, { c: { dec_tps: 45.89 }, t: { dec_tps: 46 } }] } as any);
  const lines = championLines(cfg, ledger, st);
  assert.equal(lines[0], "champion package: /p/abc");
  assert.match(lines[1], /^drift: the champion's dec_tps measured 45\.89 in t16 against 49\.22 when kept \(-6\.8%\): the machine's speed moved/);
});

test("the limits come from the config and the calibration, and sit after the static sections, before the rules", () => {
  const { cfg } = world();
  const text = limitsSection(cfg, { dec_tps: 0.62 });
  assert.match(text, /- Trials in flight: at most 4;/);
  assert.match(text, /- Noise floor: 0\.5% configured; this machine resolves dec_tps 0\.62%/);
  assert.match(text, /- Guards \(not worse than\): long64k 2%; uncertain ones get up to 4 pairs/);
  const o: any = { sections: {} };
  applyPrompt(o, { preamble: "P", sections: { method: "m", evidence: "e" } }, ["r"], text);
  assert.deepEqual(Object.keys(o.sections), ["method", "evidence", "limits", "standing_rules"]);
});

test("no auto-continue while the agent's own background job runs: its end wakes it", () => {
  const base = { pending: false, askedUser: false, lastText: "built it; the sweep is running", inFlight: 0, queue: [{ id: "q1", title: "x", status: "active" as const }], progressMark: "a", lastMark: undefined, idleContinues: 0, autoContinue: true, maxIdleContinues: 3, emptyAnnounced: false };
  assert.deepEqual(decideEnd({ ...base, jobsRunning: ["sweep-3"] } as any), { kind: "none", why: "waiting for job sweep-3 (its end wakes the agent)" });
  assert.equal(decideEnd({ ...base, jobsRunning: [] } as any).kind, "continue");
});

test("a running job's ETA from earlier jobs with the same stem, and a plain 'you are told'", () => {
  const dir = tmp("jobs-");
  const job = (name: string, state: JobStatus["state"], startMinAgo: number, ranMin?: number): JobStatus => {
    const startedAt = new Date(Date.now() - startMinAgo * 60_000).toISOString();
    if (ranMin !== undefined) {
      fs.writeFileSync(path.join(dir, `${name}.exit`), "0");
      const t = new Date(Date.parse(startedAt) + ranMin * 60_000);
      fs.utimesSync(path.join(dir, `${name}.exit`), t, t);
    }
    return { name, cmd: "x", cwd: "/", pid: 1, startedAt, state, seconds: startMinAgo * 60 };
  };
  const all = [job("sweep-1", "done", 60, 20), job("sweep-2", "done", 40, 24), job("sweep-3", "running", 5)];
  assert.match(jobEta(dir, all, all[2]), /^about 19 min left \(median of 2 earlier sweep jobs\); you are told when it finishes: polling does not make it faster/);
  assert.match(jobEta(dir, [job("other-1", "running", 1)], job("other-1", "running", 1)), /no earlier other job to estimate from/);
});
