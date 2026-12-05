// Cached profile reports: provenance and resource parsing only, with no real commands or GPU.

import assert from "node:assert/strict";
import cp from "node:child_process";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { mock, test } from "node:test";
import { formatReport, main, parseArgs, profileReport } from "../scripts/profile-report.mjs";
import { Ledger } from "../lib/ledger.ts";
import { tmp } from "./helpers.ts";

const HASH = "a".repeat(64);
const KERNEL = "g_ink_attn_q4";
const FIX = new URL("./fixtures/profile/report.json", import.meta.url).pathname;
const SCRIPT = new URL("../scripts/profile-report.mjs", import.meta.url).pathname;

function fixture(opts: { scenario?: string; depth?: number | null; box?: string; cache?: boolean; compile?: boolean; texts?: string[]; rawCache?: string; report?: unknown } = {}) {
  const ws = tmp("profile-report-");
  const sd = path.join(ws, ".loom-distro");
  const scenario = opts.scenario ?? "dec";
  const depth = opts.depth === undefined ? 0 : opts.depth;
  const box = opts.box ?? "local";
  fs.mkdirSync(path.join(sd, "profiles"), { recursive: true });
  fs.writeFileSync(path.join(ws, "roofline.json"), JSON.stringify({ bw: 228e9, weight_bytes_per_token: 1e9, bytes_by_kind: { experts: 1e9 } }));
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({
    workspace: ws,
    commands: { profile: "loom-serve MUST-NOT-RUN", compile: "loom-compile MUST-NOT-RUN" },
    profile: { reps: 5, families: [["attention", "attn"], ["MoE", "moe"]], roofline: "roofline.json", familyKinds: { MoE: ["experts"] } },
  }));
  const ledger = new Ledger(path.join(sd, "experiments.jsonl"));
  ledger.append({ id: "efixture", ts: "2026-11-24T17:30:00Z", kind: "variant", label: "t35", kernels: [KERNEL], conditions: { hash: HASH, ...(box === "local" ? {} : { box }) } });
  const cache = path.join(sd, "profiles", `${HASH.slice(0, 10)}.${scenario}${depth === null ? "" : `-d${depth}`}.json`);
  if (opts.cache !== false) fs.writeFileSync(cache, opts.rawCache ?? JSON.stringify({ texts: opts.texts ?? [hal(scenario, depth)] }));
  const report = path.join(sd, `report-t35-${KERNEL}.json`);
  if (opts.compile !== false) fs.writeFileSync(report, opts.report === undefined ? fs.readFileSync(FIX) : JSON.stringify(opts.report));
  const args = [ws, "--trial", "t35", "--scenario", scenario, "--depth", depth === null ? "default" : String(depth), "--box", box];
  return { ws, sd, cache, report, ledger, args, opts: parseArgs(args) };
}

function hal(scenario = "dec", depth: number | null = 0, factor = 1, extra: Record<string, unknown> = {}) {
  return `IREE HAL device statistics:\n session=1 dispatch ${KERNEL} count=10 total=${20 * factor} ms\n session=1 dispatch g_moe count=20 total=${60 * factor} ms\n${JSON.stringify({ scenario, depth, requests: 1, prompt_tokens: 40, completion_tokens: 40 * factor, steps: 40 * factor, wall_ms: 100 * factor, ...extra })}`;
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, name);
    if (fs.statSync(file).isDirectory()) for (const [key, value] of Object.entries(snapshot(file))) out[`${name}/${key}`] = value;
    else out[name] = fs.readFileSync(file).toString("base64");
  }
  return out;
}

test("CLI requires explicit trial, scenario, depth and box and rejects unsafe selectors", () => {
  const args = ["/workspace", "--trial", "t35", "--scenario", "dec", "--depth", "0", "--box", "local"];
  assert.equal(parseArgs(args).depth, 0);
  assert.equal(parseArgs([...args, "--kernel", KERNEL, "--kernel", KERNEL]).kernels.length, 1);
  for (const option of ["--trial", "--scenario", "--depth", "--box"]) {
    const i = args.indexOf(option);
    assert.throws(() => parseArgs(args.filter((_, n) => n !== i && n !== i + 1)), new RegExp(option));
  }
  assert.throws(() => parseArgs([...args, "--depth", "3"]), /specified twice/);
  assert.throws(() => parseArgs([...args, "--kernel", "../escape"]), /kernel name/);
  assert.throws(() => parseArgs([...args, "--run"]), /unknown option/);
  assert.throws(() => parseArgs(args.map((a) => a === "0" ? "0.5" : a)), /non-negative integer/);
  assert.throws(() => parseArgs(args.map((a) => a === "local" ? "../../box" : a)), /box name/);
});

test("cached profiles join trial/package provenance and the named static report without commands or writes", () => {
  const w = fixture({ texts: [hal(), hal("dec", 0, 2)] });
  const before = snapshot(w.ws);
  const stubs = ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"].map((name) => mock.method(cp, name as keyof typeof cp, () => assert.fail(`unexpected ${name}`)));
  syncBuiltinESMExports();
  try {
    const r = profileReport(w.opts);
    assert.deepEqual(r.trial, { id: "t35", ledgerId: "efixture", at: "2026-11-24T17:30:00Z", box: "local", boxSource: "trial-runner local default", packageHash: HASH });
    assert.equal(r.profile.file, w.cache);
    assert.equal(r.profile.box, null, "the trial box is not proof of the cache's box");
    assert.equal(r.profile.trial, null, "package linkage is not a recorded profile trial id");
    assert.equal(r.profile.runs, 2, "report the two cached runs, never fill configured reps=5");
    assert.equal(r.profile.analysis.busyMs, 120);
    assert.equal(r.profile.analysis.wallMs, 150);
    assert.equal(r.profile.analysis.steps, 60, "metadata is averaged with the kernel times");
    assert.equal(r.profile.analysis.msPerStep, 2);
    assert.ok(r.profile.analysis.families.find((f: any) => f.name === "MoE").gbps > 0);
    assert.equal(r.kernels[0].resources.vgpr, 96, "the named function, not the report's first helper");
    assert.equal(r.kernels[0].resources.wmma, 16);
    const text = formatReport(r);
    assert.match(text, /t35 .*trial box local.*scenario dec, depth 0/);
    assert.match(text, /compile reports \(static; artifact box unrecorded\)/);
    assert.match(text, /SGPR 28 VGPR 96/);
    assert.match(text, /does not verify their origin/);
    assert.doesNotMatch(text, /IREE HAL device statistics/);
    assert.deepEqual(snapshot(w.ws), before);
  } finally {
    for (const stub of stubs) stub.mock.restore();
    syncBuiltinESMExports();
  }
});

test("missing artifacts remain missing and another function's report is never attributed to the selected kernel", () => {
  const w = fixture({ cache: false, compile: false });
  const before = snapshot(w.ws);
  const r = profileReport(w.opts);
  assert.equal(r.profile.status, "missing");
  assert.equal(r.kernels[0].status, "missing");
  assert.match(formatReport(r), /No cached profile/);
  assert.deepEqual(snapshot(w.ws), before);
  const v = fixture({ report: { entries: { rows: [{ function: "g_helper", target_resources: { vector: { final: { register_count: 8 } } } }] } } });
  assert.equal(profileReport(v.opts).kernels[0].status, "unmatched");
});

test("source-function provenance selects the exact lowered row, never a preceding helper", () => {
  const resources = (n: number) => ({ vector: { final: { register_count: n } } });
  const w = fixture({ report: { entries: { rows: [
    { function: "g_helper", target_resources: resources(8) },
    { function: "lowered_entry", source_function: KERNEL, target_resources: resources(96) },
  ] } } });
  const r = profileReport(w.opts);
  assert.equal(r.kernels[0].status, "available");
  assert.equal(r.kernels[0].resources.vgpr, 96);
});

test("box selection follows the matching ledger row, never the latest row from a different box", () => {
  const w = fixture();
  w.ledger.append({ id: "eremote", ts: "2026-11-24T17:31:00Z", kind: "variant", label: "t35", conditions: { hash: "b".repeat(64), box: "rig2" } });
  assert.equal(profileReport(w.opts).trial.ledgerId, "efixture");
  const remote = profileReport({ ...w.opts, box: "rig2" });
  assert.equal(remote.trial.ledgerId, "eremote");
  assert.equal(remote.profile.status, "missing", "no fallback to another package/box's cache");
  assert.throws(() => profileReport({ ...w.opts, box: "rig15" }), /No ledger record.*rig15/);
});

test("scenario and depth provenance must agree in every cached run; missing/malformed records fail explicitly", () => {
  assert.throws(() => profileReport(fixture({ texts: [hal(), hal("pf8k", 0)] }).opts), /run 2 scenario\/depth does not match/);
  assert.throws(() => profileReport(fixture({ texts: [hal("dec", null)] }).opts), /scenario\/depth does not match/);
  assert.throws(() => profileReport(fixture({ texts: [hal().replace('"depth":0,', "")] }).opts), /no scenario\/depth provenance/);
  assert.throws(() => profileReport(fixture({ texts: [hal("dec", 0, 1, { wall_ms: -1 })] }).opts), /invalid wall_ms/);
  assert.throws(() => profileReport(fixture({ texts: [] }).opts), /invalid cached profile texts/);
  assert.throws(() => profileReport(fixture({ rawCache: "{" }).opts), /cannot read cached JSON/);
});

test("prefill and package-default profiles do not invent undrafted bandwidth or effective depth; dropped records stay visible", () => {
  const w = fixture({ scenario: "pf8k", depth: null, texts: ["dropped_records=7\n" + hal("pf8k", null)] });
  const r = profileReport(w.opts);
  assert.equal(r.profile.scenario, "pf8k");
  assert.equal(r.profile.depth, null);
  assert.equal(r.profile.analysis.steps, undefined);
  assert.equal(r.profile.analysis.families[0].gbps, undefined);
  assert.match(formatReport(r), /7 dispatch records were dropped/);
  assert.match(r.warnings.join(" "), /effective draft depth is unrecorded/);
});

test("CLI text/JSON are concise, use only cached artifacts and return nonzero for missing data", () => {
  const w = fixture();
  const before = snapshot(w.ws);
  const r = cp.spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", SCRIPT, ...w.args, "--json"], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  const json = JSON.parse(r.stdout);
  assert.equal(json.trial.id, "t35");
  assert.equal(json.profile.runs, 1);
  assert.equal(json.profile.box, null);
  assert.equal(json.kernels[0].resources.vgpr, 96);
  assert.doesNotMatch(r.stdout, /IREE HAL|"texts"|MUST-NOT-RUN/);
  assert.deepEqual(snapshot(w.ws), before);
  const v = fixture({ cache: false });
  const log = mock.method(console, "log", () => {});
  try {
    assert.equal(main(v.args), 1);
    assert.equal(main(["--help"]), 0);
  } finally {
    log.mock.restore();
  }
});
