// Automatic shared closed-door lever memory (lib/closeddoors.ts; user request 2026-11-28, process fix — never blocks).
//
//   node --test test/closed-doors.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import {
  appendClosedDoor,
  closedDoorsFile,
  closedDoorsForQueueItem,
  findPriorAttempts,
  formatPriorAttempts,
  readClosedDoors,
  recordTrialClosedDoor,
  seedClosedDoorsFromLedger,
} from "../lib/closeddoors.ts";
import { afterCompaction, buildSummary, recordNote } from "../lib/compaction.ts";
import { resolveConfig } from "../lib/config.ts";
import { formatCandidates, rankCandidates } from "../lib/creativity.ts";
import { dashboard } from "../lib/dashboard.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { Ledger } from "../lib/ledger.ts";
import { formatStatus } from "../lib/status.ts";
import { submitTrial } from "../lib/submit.ts";
import { writeState } from "../lib/state.ts";
import { loomTry } from "../lib/trial.ts";
import { addItem, items, startItem } from "../lib/workqueue.ts";
import { tmp } from "./helpers.ts";

const QWEN_FAMILIES: Array<[string, string]> = [
  ["MoE experts decode (gate/up + down)", "^g_moe_(gu|dn)_"],
  ["MoE experts prefill (grouped GEMM)", "^g_moe_(ggu|gdn)_"],
  ["prefill GEMM (dense q8_0/k-quant)", "^g_gemm_"],
  ["gated delta-net (conv, recurrence, norms, capture)", "^g_gdn_"],
  ["attention (split/combine/flash2)", "attention"],
];

const INKLING_FAMILIES: Array<[string, string]> = [
  ["attention (split/combine/flash)", "attn|attention|flash"],
  ["short conv / state", "sconv|^g_ink_kv_prep"],
];

const quietProbe = {
  procs: async () => [],
  busy: () => [0],
  tempC: () => 50,
  exists: () => false,
  memAvailableBytes: () => 100 * 2 ** 30,
};

function makeWs(root: string, name: string, families: Array<[string, string]>, share: string[] = [], extra: Record<string, unknown> = {}) {
  const ws = path.join(root, name);
  fs.mkdirSync(ws, { recursive: true });
  const cfg = resolveConfig(
    {
      workspace: ws,
      profile: { families },
      closedDoors: { enabled: true, share },
      ...extra,
    },
    { cwd: ws },
  );
  return { ws, cfg, ledger: new Ledger(cfg.ledgerPath) };
}

test("closedDoors is off by default; seeding + sibling sharing filters inkling2 by matching family while sharing qwen35", () => {
  const root = tmp("cd-share-");
  const q35 = makeWs(root, "qwen35", QWEN_FAMILIES);
  const ink = makeWs(root, "inkling2", INKLING_FAMILIES);
  const q36 = makeWs(root, "qwen36", QWEN_FAMILIES, ["../qwen35", "../inkling2"]);

  // Seed qwen35 with t31 (noise) and t93 (worse) on flash2 NG=1.
  const v31 = q35.ledger.append({
    kind: "variant",
    label: "t31",
    verdict: "noise",
    envDiff: { vs: "t23", set: {}, removed: [] },
    kernels: ["g_attention_flash2"],
    mechanism: "Reuses %ks_tile so NG drops from 2 to 1 (all 8 query heads per KV head share one K/V staging pass).",
    focus: "prefill",
  } as any);
  q35.ledger.append({
    kind: "lever",
    source: "harness",
    lever: "prefill g_attention_flash2 K/S LDS aliasing -> NG=1 (16 waves/WG)",
    outcome: "rejected",
    reason: "noise: no metric moved beyond its noise floor (pf8k_tps -0.33% [-0.55%, -0.11%])",
    evidence: `t31 ${v31.id}`,
  });
  const v93 = q35.ledger.append({
    kind: "variant",
    label: "t93",
    verdict: "worse",
    envDiff: { vs: "t70", set: { FLASH2_KT256: "16" }, removed: [] },
    kernels: ["g_attention_flash2", "g_attention_flash2_partial"],
    mechanism: "FLASH2_KT256=16 fits all 8 GQA query heads of each KV head into 1 WG (NG=1, 16 waves).",
    focus: "long",
  } as any);
  q35.ledger.append({
    kind: "lever",
    source: "harness",
    lever: "GQA-8:1 NG=1 (KT=16, 16w/WG) in g_attention_flash2",
    outcome: "rejected",
    reason: "worse: pf32k_tps -5.91% [-8.08%, -3.68%]",
    evidence: `t93 ${v93.id}`,
  });
  // A kept win and a RESOURCE_EXHAUSTED infra error must NOT be seeded as closed doors.
  q35.ledger.append({ kind: "variant", label: "t94", verdict: "better", kernels: ["g_attention_flash2"] } as any);
  q35.ledger.append({ kind: "variant", label: "t95", verdict: "rejected: RESOURCE_EXHAUSTED" } as any);
  const s35 = seedClosedDoorsFromLedger(q35.cfg, q35.ledger);
  assert.deepEqual(s35, { added: 2, total: 2 });
  assert.deepEqual(seedClosedDoorsFromLedger(q35.cfg, q35.ledger), { added: 0, total: 2 }, "seeding is idempotent");

  // Seed inkling2 with one attention closed door (matching family) and one sconv closed door (non-matching family).
  appendClosedDoor(ink.cfg, {
    ts: "2026-11-24T10:00:00Z",
    workspace: "inkling2",
    trial: "t50",
    lever: "flash attention single-WG 16-wave GQA packing",
    knobs: { ATTN_NG1: "1" },
    kernels: ["g_ink_attn_flash"],
    newKernels: [],
    families: ["attention (split/combine/flash)"],
    outcome: "worse",
    result: "worse: pf32k_tps -4.20% [-5.10%, -3.30%]",
  });
  appendClosedDoor(ink.cfg, {
    ts: "2026-11-24T11:00:00Z",
    workspace: "inkling2",
    trial: "t51",
    lever: "sconv ring buffer packing",
    knobs: { SCONV_RING: "1" },
    kernels: ["g_ink_sconv_step"],
    newKernels: [],
    families: ["short conv / state"],
    outcome: "worse",
    result: "worse: dec_tps -2.10% [-2.90%, -1.30%]",
  });

  // Record qwen36 t33 (FLASH2_NG1) + an unrelated GEMM trial t48.
  appendClosedDoor(q36.cfg, {
    ts: "2026-11-28T22:11:39Z",
    workspace: "qwen36",
    trial: "t33",
    lever: "q9 NG=1 KT=32 GQA-packed flash2 via K/S_buf LDS aliasing (FLASH2_NG1=1)",
    knobs: { FLASH2_NG1: "1" },
    kernels: ["g_attention_flash2", "g_attention_flash2_partial"],
    newKernels: [],
    families: ["attention (split/combine/flash2)"],
    outcome: "worse",
    result: "worse: pf32k_tps -6.09% [-7.50%, -4.65%]; pf64k_tps -9.33% [-10.54%, -8.11%]",
    mechanism: "Packs all 8 GQA query heads of a KV head into one 16-wave workgroup by aliasing K_tile onto S_buf.",
  });
  appendClosedDoor(q36.cfg, {
    ts: "2026-11-28T23:00:00Z",
    workspace: "qwen36",
    trial: "t48",
    lever: "GEMM LDS software pipeline",
    knobs: { GEMM_LDS_PIPE: "1" },
    kernels: ["g_gemm_q8_0_store_m256"],
    newKernels: [],
    families: ["prefill GEMM (dense q8_0/k-quant)"],
    outcome: "noise",
    result: "noise: pf8k_tps +0.05% [-0.30%, +0.40%]",
  });

  const visible = readClosedDoors(q36.cfg);
  const ids = visible.map((d) => `${d.workspace} ${d.trial}`);
  assert.ok(ids.includes("qwen36 t33") && ids.includes("qwen35 t31") && ids.includes("qwen35 t93"));
  assert.ok(ids.includes("inkling2 t50"), "matching attention family from inkling2 is visible");
  assert.ok(!ids.includes("inkling2 t51"), "inkling2-only sconv family is filtered out");

  // Exact motivating case: Neon prepares "all 8 GQA heads of a KV head in one workgroup (g6_v2 NG=1)".
  const hits = findPriorAttempts(q36.cfg, {
    lever: "g6_v2 NG=1: all 8 GQA heads of a KV head in one workgroup",
    knobs: { FLASH2_G6_V2: "1" },
    kernels: ["g_attention_flash2"],
    text: "Pack all 8 GQA query heads of a KV head into one workgroup (NG=1) in g_attention_flash2.",
  });
  const hitIds = hits.map((h) => `${h.door.workspace} ${h.door.trial}`);
  assert.ok(hitIds.includes("qwen36 t33"), `expected qwen36 t33 in ${hitIds}`);
  assert.ok(hitIds.includes("qwen35 t31"), `expected qwen35 t31 in ${hitIds}`);
  assert.ok(hitIds.includes("qwen35 t93"), `expected qwen35 t93 in ${hitIds}`);
  assert.ok(!hitIds.includes("qwen36 t48"), "unrelated GEMM trial must not match");
  assert.match(formatPriorAttempts(hits), /Prior attempts \(informational, not a rejection/);

  // Off by default: returns no prior attempts.
  const cfgOff = resolveConfig({ workspace: q36.ws, profile: { families: QWEN_FAMILIES } }, { cwd: q36.ws });
  assert.equal(cfgOff.closedDoors.enabled, false);
  assert.deepEqual(findPriorAttempts(cfgOff, { lever: "NG=1 GQA flash2", kernels: ["g_attention_flash2"] }), []);
});

test("surfacing: post-compaction resume, compaction summary, loom_status / NEXT BY EXPECTED GAIN, and async loom_try preflight (informational, never blocks)", async () => {
  const root = tmp("cd-surf-");
  const q35 = makeWs(root, "qwen35", QWEN_FAMILIES);
  appendClosedDoor(q35.cfg, {
    ts: "2026-11-26T08:59:00Z",
    workspace: "qwen35",
    trial: "t31",
    lever: "prefill g_attention_flash2 K/S LDS aliasing -> NG=1",
    knobs: {},
    kernels: ["g_attention_flash2"],
    newKernels: [],
    families: ["attention (split/combine/flash2)"],
    outcome: "noise",
    result: "noise: pf8k_tps -0.33% [-0.55%, -0.11%]",
    mechanism: "All 8 GQA query heads per KV head in one workgroup (NG=1).",
  });

  const q36 = makeWs(root, "qwen36", QWEN_FAMILIES, ["../qwen35"], {
    source: ["k.py"],
    commands: { build: "mkdir -p {pkg} && cp {src}/k.py {pkg}/k.py", perf: "true" },
    trial: { async: "always", maxInFlight: 2 },
  });
  fs.writeFileSync(path.join(q36.ws, "k.py"), "x = 1\n");
  const git = new Git(defaultRunner, q36.ws, ["k.py"]);
  await defaultRunner("git", ["init", "-q"], { cwd: q36.ws });
  await defaultRunner("git", ["config", "user.email", "t@t"], { cwd: q36.ws });
  await defaultRunner("git", ["config", "user.name", "t"], { cwd: q36.ws });
  await defaultRunner("git", ["add", "k.py"], { cwd: q36.ws });
  await defaultRunner("git", ["commit", "-q", "-m", "init"], { cwd: q36.ws });
  writeState(q36.cfg.stateDir, { champion: { label: "t1", hash: "h0", commit: "HEAD", metrics: { pf32k_tps: 2500 }, ts: "2026-11-28T00:00:00Z" } });

  appendClosedDoor(q36.cfg, {
    ts: "2026-11-28T22:11:39Z",
    workspace: "qwen36",
    trial: "t33",
    lever: "q9 NG=1 GQA-packed flash2 (FLASH2_NG1=1)",
    knobs: { FLASH2_NG1: "1" },
    kernels: ["g_attention_flash2"],
    newKernels: [],
    families: ["attention (split/combine/flash2)"],
    outcome: "worse",
    result: "worse: pf32k_tps -6.09% [-7.50%, -4.65%]",
    mechanism: "Packs all 8 GQA heads of a KV head into one 16-wave workgroup.",
  });

  // 1. Post-compaction resume message + compaction summary show closed doors for the active queue item's family.
  const qi = addItem(q36.cfg.stateDir, "q9 flash2 long-context prefill attention");
  startItem(q36.cfg.stateDir, qi.id);
  const active = items(q36.cfg.stateDir).find((x) => x.status === "active");
  const doorsForQ = closedDoorsForQueueItem(q36.cfg, active, 6);
  assert.ok(doorsForQ.some((l) => l.includes("[qwen36 t33]")));
  assert.ok(doorsForQ.some((l) => l.includes("[qwen35 t31]")));
  const res = afterCompaction({ midRun: true, resumeIdle: true, what: "Compaction is done", closedDoors: doorsForQ, queueItem: `${active!.id} ${active!.title}` });
  assert.match(res.message!, /Closed doors for q1 q9 flash2 long-context prefill attention[\s\S]*\[qwen36 t33\][\s\S]*\[qwen35 t31\]/);
  const sum = buildSummary({ userMessages: [], ledger: q36.ledger, closedDoors: doorsForQ });
  assert.match(sum, /## Closed doors for current queue families[\s\S]*\[qwen36 t33\]/);

  // 2. NEXT BY EXPECTED GAIN (formatCandidates + dashboard + formatStatus) tags matching ideas with prior trial ids.
  recordNote(q36.ledger, { kind: "idea", target: "g_attention_flash2", text: "Pack all 8 GQA heads of a KV head into one workgroup (NG=1)" });
  recordNote(q36.ledger, { kind: "idea", target: "g_gdn_chunk", text: "Fuse GDN norm into chunk prologue" });
  const cands = rankCandidates(q36.cfg.stateDir, q36.ledger, q36.cfg, "t1");
  const gqa = cands.find((c) => /GQA/.test(c.title));
  const gdn = cands.find((c) => /GDN/.test(c.title));
  assert.ok(gqa?.priorTrials?.includes("qwen36 t33") && gqa?.priorTrials?.includes("qwen35 t31"));
  assert.equal(gdn?.priorTrials, undefined);
  assert.match(formatCandidates(cands, 5), /\[prior closed doors: [^\]]*qwen36 t33[^\]]*\]/);
  assert.match(formatCandidates(cands, 5), /\[prior closed doors: [^\]]*qwen35 t31[^\]]*\]/);
  assert.match(dashboard(q36.cfg), /NEXT BY EXPECTED GAIN[\s\S]*\[prior: [^\]]*qwen36 t33[^\]]*\]/);
  assert.match(formatStatus({ state: { champion: { label: "t1", hash: "h0", metrics: { pf32k_tps: 2500 }, ts: "x" } }, ledger: q36.ledger, closedDoors: doorsForQ }), /closed doors \(shared log\):[\s\S]*\[qwen36 t33\]/);

  // 3. Async loom_try preflight (`submitTrial`) surfaces prior attempts as informational and NEVER rejects.
  fs.writeFileSync(path.join(q36.ws, "k.py"), "x = 2\n");
  const sub = await submitTrial(
    { cfg: q36.cfg, ledger: q36.ledger, git, probe: quietProbe, startRunner: () => {} },
    {
      lever: "g6_v2 NG=1 all 8 GQA heads in one workgroup",
      env: { FLASH2_NG1: "1" },
      kernels: ["g_attention_flash2"],
      mechanism: "Pack all 8 GQA heads of a KV head into one 16-wave workgroup.",
    },
  );
  assert.equal(sub.kind, "queued", "prior attempts are informational, never a rejection");
  assert.match(sub.text, /Prior attempts \(informational, not a rejection[\s\S]*\[qwen36 t33\][\s\S]*\[qwen35 t31\]/);
});

test("loomTry automatically appends a closed-door record on a concluded worse trial with CI and no agent loom_note", async () => {
  const root = tmp("cd-trial-");
  const { ws, cfg, ledger } = makeWs(root, "qwen36", QWEN_FAMILIES, [], {
    source: ["k.py"],
    noiseFloorPct: 0.5,
    measure: { primary: ["dec_tps"], looks: [3] },
    commands: {
      build: 'mkdir -p {pkg} && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json',
      perf: "cat {pkg}/m.json",
    },
  });
  fs.writeFileSync(path.join(ws, "k.py"), "v = 0\n");
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  await defaultRunner("git", ["config", "user.email", "t@t"], { cwd: ws });
  await defaultRunner("git", ["config", "user.name", "t"], { cwd: ws });
  await defaultRunner("git", ["add", "k.py"], { cwd: ws });
  await defaultRunner("git", ["commit", "-q", "-m", "init"], { cwd: ws });
  const git = new Git(defaultRunner, ws, ["k.py"]);
  const deps = { cfg, run: defaultRunner, ledger, git, probe: quietProbe, sleep: async () => {} };

  const base = await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });
  assert.equal(base.status, "baseline");

  // Trial t2 is worse -> automatically recorded in closed-doors.jsonl with CI and knobs.
  fs.writeFileSync(path.join(ws, "k.py"), "v = 1\n");
  const r2 = await loomTry(deps, {
    lever: "flash2 NG=1 8 GQA heads per workgroup",
    env: { TPS: "46", FLASH2_NG1: "1" },
    kernels: ["g_attention_flash2"],
    mechanism: "Pack all 8 GQA heads into one workgroup.",
  });
  assert.equal(r2.status, "rejected");
  assert.ok(fs.existsSync(closedDoorsFile(cfg)));
  const doors = readClosedDoors(cfg);
  assert.equal(doors.length, 1);
  assert.equal(doors[0].trial, "t2");
  assert.equal(doors[0].workspace, "qwen36");
  assert.equal(doors[0].outcome, "worse");
  assert.equal(doors[0].knobs.FLASH2_NG1, "1");
  assert.deepEqual(doors[0].kernels, ["g_attention_flash2"]);
  assert.deepEqual(doors[0].families, ["attention (split/combine/flash2)"]);
  assert.match(doors[0].result, /dec_tps -8\.00% \[-8\.00%, -8\.00%\]/);

  // Trial t3 tries a similar idea -> its result output surfaces t2 as an informational prior attempt and still runs!
  fs.writeFileSync(path.join(ws, "k.py"), "v = 2\n");
  const r3 = await loomTry(deps, {
    lever: "g6_v2 NG=1 flash2 GQA packing",
    env: { TPS: "55", FLASH2_NG1: "1" },
    kernels: ["g_attention_flash2"],
    mechanism: "Pack all 8 GQA heads into one workgroup v2.",
  });
  assert.equal(r3.status, "kept", "prior attempts never block a winning trial");
  assert.match(r3.summary, /Prior attempts \(informational, not a rejection[\s\S]*\[qwen36 t2\]/);
});

test("closedDoors.conditions: a door records what was held fixed and is tagged re-openable once that changes", () => {
  const root = tmp("cd-held-");
  const venv = path.join(root, "venv");
  const site = path.join(venv, "lib", "python3.12", "site-packages");
  const sdk = (v: string) => {
    fs.rmSync(site, { recursive: true, force: true });
    fs.mkdirSync(path.join(site, `hrx_loom-${v}.dist-info`), { recursive: true });
  };
  sdk("0.2.0");
  const champion = (env: Record<string, string>) =>
    writeState(w.cfg.stateDir, { champion: { label: "t1", hash: "h", commit: "HEAD", env, metrics: {}, ts: "2026-12-07T00:00:00Z" } });
  const w = makeWs(root, "qwen4", QWEN_FAMILIES, [], { venv, closedDoors: { enabled: true, share: [], conditions: true } });
  champion({ MOE_TILE: "32", MOE_R: "2", GEMM_M256: "1" });
  const door = recordTrialClosedDoor(w.cfg, { trial: "t7", lever: "MoE tile 64", knobs: { MOE_TILE: "64" }, kernels: ["g_moe_gu_q4k"], outcome: "worse", cause: "worse" })!;
  // Only the champion's knobs related to the trial's own are held: MOE_*, not GEMM_*.
  assert.deepEqual(door.held, { sdk: "0.2.0", env: { MOE_TILE: "32", MOE_R: "2" } });
  const lines = () => closedDoorsForQueueItem(w.cfg, undefined, 5);
  assert.doesNotMatch(lines()[0], /re-openable/);

  champion({ MOE_TILE: "32", MOE_R: "2", GEMM_M256: "0" });
  assert.doesNotMatch(lines()[0], /re-openable/, "an unrelated knob does not re-open the door");

  champion({ MOE_TILE: "32", MOE_R: "4", MOE_SPLIT: "1", GEMM_M256: "0" });
  assert.match(lines()[0], /\[re-openable: MOE_R 2 -> 4, MOE_SPLIT unset -> 1\]/);

  sdk("0.3.0");
  champion({ MOE_TILE: "32", MOE_R: "2" });
  assert.match(lines()[0], /\[re-openable: SDK 0\.2\.0 -> 0\.3\.0\]/);
  const prior = findPriorAttempts(w.cfg, { lever: "MoE tile 128", knobs: { MOE_TILE: "128" } });
  assert.equal(prior[0]?.reopen, "SDK 0.2.0 -> 0.3.0");
  assert.match(formatPriorAttempts(prior), /re-openable: SDK 0\.2\.0 -> 0\.3\.0/);

  // Off by default: nothing held, nothing tagged.
  const off = makeWs(root, "qwen5", QWEN_FAMILIES, [], { venv });
  const d2 = recordTrialClosedDoor(off.cfg, { trial: "t1", lever: "x", knobs: { MOE_TILE: "64" }, outcome: "noise" })!;
  assert.equal(d2.held, undefined);
});
