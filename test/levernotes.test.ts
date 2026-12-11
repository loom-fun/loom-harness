// Lever notes as the lanes' trial record (lib/levernotes.ts): family keys, closed doors from rejected lever notes,
// the "what differs?" advice, and seeding from past notes and REJECTED.md. Temp dirs only; no GPU, no network.
//
//   LOOM_DISTRO_TEST=1 node --test test/levernotes.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import compaction from "../extensions/compaction.ts";
import { closedDoorsFile, readClosedDoors } from "../lib/closeddoors.ts";
import { resolveConfig } from "../lib/config.ts";
import { Ledger } from "../lib/ledger.ts";
import { dashboard } from "../lib/dashboard.ts";
import { formatLeverHealth, kernelMentions, kernelStem, leverHealth, ruleState, labelled, leverFamily, leverPrefix, parseEffect, parseStage, sameFamily, seedDoorsFromLeverNotes, seedDoorsFromRejectedMd, sourceClass, stemsMatch } from "../lib/levernotes.ts";
import { tmp } from "./helpers.ts";

/** A workspace with the compaction extension loaded and loom_note callable. */
function lane(raw: Record<string, unknown> = {}, dir?: string) {
  const ws = dir ?? tmp("lane-");
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", ...raw }));
  const tools: Record<string, any> = {};
  const pi: any = { on() {}, registerTool: (t: any) => (tools[t.name] = t), registerCommand() {}, sendMessage() {} };
  compaction(pi);
  const ctx = { cwd: ws };
  const note = async (p: Record<string, unknown>) => (await tools.loom_note.execute("1", p, undefined, undefined, ctx)).content[0].text as string;
  const cfg = () => resolveConfig({ workspace: ".", ...raw }, { cwd: ws });
  return { ws, note, cfg, ledger: () => new Ledger(path.join(ws, ".loom-distro", "experiments.jsonl")) };
}

test("kernel stems drop shape and variant tokens, so variants of one kernel are one family", () => {
  assert.equal(kernelStem("@hc_fused_cdu_le16"), "hc_fused_cdu");
  assert.equal(kernelStem("hc_fused_cdu_moe_le4"), "hc_fused_cdu");
  assert.equal(kernelStem("q6_hc_fused_cdu_le4"), "hc_fused_cdu");
  assert.equal(kernelStem("hc_down_ss_m16_g4_8w"), "hc_down_ss");
  assert.equal(kernelStem("hc_down_sk1_m16_n32_fused_ss"), "hc_down_fused");
  assert.equal(kernelStem("qsa_attend_q4reg"), "qsa_attend_q4reg");
  assert.equal(kernelStem("flash_next_project_qkv_le8_gfx12"), "flash_next_project");
  // Fewer than two plain tokens: the leading raw tokens, not a bare "gate".
  assert.equal(kernelStem("q4_s4_gate_0ulp_q4k"), "q4_s4_gate");
  assert.equal(kernelStem("projection"), "projection");
});

test("kernel mentions skip lane@commit and hashes, and expand one brace group", () => {
  assert.deepEqual(kernelMentions("dual-design@c4b4760 and lane @ e831bba fused @experts_combine into @hc_fused_cdu_moe_le{4,8}."), ["experts_combine", "hc_fused_cdu_moe_le4", "hc_fused_cdu_moe_le8"]);
  assert.deepEqual(kernelMentions("@deadbeef1 is a hash"), []);
  assert.deepEqual(kernelMentions("Credits: @qwen-pflong (Stage 2) on @gdn_recur_window"), ["gdn_recur_window"]);
});

test("stems match only when equal (a short stem would absorb every longer kernel)", () => {
  assert.ok(stemsMatch("hc_fused_cdu", "hc_fused_cdu"));
  assert.ok(!stemsMatch("flash_next", "flash_next_matrix"));
  assert.ok(!stemsMatch("hc_down_ss", "hc_down_fused"));
});

test("lever prefix: the first two non-parameter tokens of the name", () => {
  assert.equal(leverPrefix("hc_down_ss_m16_g4_8w"), "hc_down");
  assert.equal(leverPrefix("pf4k_0ulp_hc_comb_qsa_lazy"), "hc_comb");
  assert.equal(leverPrefix("r4_lane_hcle4"), "lane_hcle4");
});

test("family: same lever name, a shared kernel stem, or (with no kernels) the same prefix", () => {
  const a = { lever: "sqtt_hcle16_fused_hc", family: leverFamily("sqtt_hcle16_fused_hc", "0-ULP 65-WG @hc_fused_cdu_le16 passed gates") };
  const b = { lever: "moecmb_experts_combine_hc_fusion", family: leverFamily("moecmb_experts_combine_hc_fusion", "Fusing @experts_combine into @hc_fused_cdu_moe_le{4,8}") };
  assert.equal(sameFamily(a, b), "same kernel family @hc_fused_cdu");
  const c = { lever: "dflash2_evict_cw_recal", family: leverFamily("dflash2_evict_cw_recal", "swept 8 EVICT variants") };
  const d = { lever: "dflash2_evict_slope", family: leverFamily("dflash2_evict_slope", "steeper slope") };
  assert.equal(sameFamily(c, d), "same lever prefix dflash2_evict");
  assert.equal(sameFamily({ lever: "Hc Down", family: leverFamily("x") }, { lever: "hc-down", family: leverFamily("y") }), "same lever name");
  assert.equal(sameFamily(a, c), undefined);
});

test("stage, effect and labelled lines are read from the note", () => {
  assert.equal(parseStage("KILLED at microbench rung (d) on win-rig-03 (0 wasted A/B)"), "microbench rung (d) on win-rig-03");
  assert.equal(parseStage("won microbench +60% but e2e 3-pair ABBAAB showed only +0.1%"), "e2e A/B");
  assert.equal(parseStage("cold-DRAM microbench rung (d): 0.80x"), "microbench");
  assert.equal(parseStage("0 spills, 4/4 twins; regressed in ABBA"), "e2e A/B", "no spill is not a build failure");
  assert.equal(parseStage("build failed: unknown op"), "build");
  assert.equal(parseEffect("unsloth-think -1.21% [-1.65%, -0.77%] worse"), "-1.21% CI [-1.65%,-0.77%]");
  assert.equal(parseEffect("regressed -8.38% at ring=32"), "-8.38%");
  assert.equal(parseEffect("no numbers"), undefined);
  const text = "flat in e2e.\nHELD-FIXED: SDK 0.3.0, MOE_R=2\nNEGATIVES: occupancy 8->16 did not help\nDisproof: a cold-ring microbench beating 26.97 us";
  assert.equal(labelled(text, "HELD-FIXED"), "SDK 0.3.0, MOE_R=2");
  assert.equal(labelled(text, "NEGATIVES"), "occupancy 8->16 did not help");
  assert.equal(labelled(text, "DISPROOF"), "a cold-ring microbench beating 26.97 us");
});

test("source class: spec-decode, reference port, algorithmic, kernel micro-opt", () => {
  assert.equal(sourceClass("c23dfl_multistream", "DFlash2 w=8 probation cutoff"), "spec-decode");
  assert.equal(sourceClass("mmq_tiles", "port llama.cpp's MMQ tile schedule"), "reference");
  assert.equal(sourceClass("c4mb", "2+2 inter-layer microbatching"), "algorithmic");
  // On a named kernel the text's other words do not count (it cites kernels and batches of every kind).
  assert.equal(sourceClass("sqtt_dfl16x16_wmma", "0-ULP @dflash_linear_q8_wmma_16x16, 1-batch", leverFamily("x", "@dflash_linear_q8_wmma_16x16")), "kernel");
  assert.equal(sourceClass("rename_flag", "rename a flag"), "other");
});

test("a rejected lever note appends a closed door with family, stage, effect, held lines and conditions", async () => {
  const l = lane({ closedDoors: { conditions: true } });
  const out = await l.note({ kind: "lever", lever: "hc_down_ss_m16_g4_8w", outcome: "rejected", text: "Closed cleanly at Rung (d) cold-DRAM shootout: 1-batch 65-WG @hc_down_ss_m16_g4_8w regressed -8.38% vs ctrl.\nHELD-FIXED: SDK 0.3.0\nDISPROOF: ring=1 MALL-resident timing" });
  assert.match(out, /^recorded /);
  const doors = readClosedDoors(l.cfg());
  assert.equal(doors.length, 1);
  const d = doors[0];
  assert.equal(d.from, "note");
  assert.match(d.trial, /^note:/);
  assert.deepEqual(d.familyKeys, ["@hc_down_ss", "lever:hc_down"]);
  assert.equal(d.stage, "Rung (d) cold-DRAM shootout");
  assert.equal(d.effect, "-8.38%");
  assert.equal(d.heldFixed, "SDK 0.3.0");
  assert.equal(d.disproof, "ring=1 MALL-resident timing");
  assert.ok(d.held, "closedDoors.conditions records what was held fixed");
  // The row keeps the family, class and stage.
  const row = l.ledger().read().at(-1)!;
  assert.deepEqual(row.family, ["@hc_down_ss", "lever:hc_down"]);
  assert.equal(row.sourceClass, "kernel");
  assert.equal(row.stage, "Rung (d) cold-DRAM shootout");
});

test("kept, inconclusive and open levers append no door; closedDoors.notes false turns the path off", async () => {
  const l = lane();
  await l.note({ kind: "lever", lever: "a_kept", outcome: "kept", text: "+3.1% dec, 3/3 pairs" });
  await l.note({ kind: "lever", lever: "b_inc", outcome: "inconclusive", text: "within noise" });
  await l.note({ kind: "lever", lever: "c_open" });
  assert.equal(readClosedDoors(l.cfg()).length, 0);
  const off = lane({ closedDoors: { notes: false } });
  await off.note({ kind: "lever", lever: "x_rej", outcome: "rejected", text: "regressed -2% in ABBA" });
  assert.equal(fs.existsSync(closedDoorsFile(off.cfg())), false);
});

test("re-recording a lever in a closed family returns the door and asks what differs (never refuses)", async () => {
  const l = lane({ leverRules: { roofHeadroomPct: 0 } });
  await l.note({ kind: "lever", lever: "hc_down_ss_m16_g4_8w", outcome: "rejected", text: "Closed at Rung (d): @hc_down_ss_m16_g4_8w regressed -8.38%" });
  // The same lever name proposed again (open): the door comes back with the question.
  const again = await l.note({ kind: "lever", lever: "hc_down_ss_m16_g4_8w", text: "retry with 4 waves" });
  assert.match(again, /^recorded /);
  assert.match(again, /Closed doors in this family \(same lever name\)/);
  assert.match(again, /regressed -8\.38%/);
  assert.match(again, /What differs this time\?/);
  // An idea on the same kernel family is a proposal too.
  const idea = await l.note({ kind: "idea", target: "hc_down_ss_m32", text: "wider M tile" });
  assert.match(idea, /same kernel family @hc_down_ss/);
  // With a mechanism the advice says it was recorded, and the row keeps it.
  const withWhy = await l.note({ kind: "lever", lever: "hc_down_ss_m16_lds", text: "@hc_down_ss_m16 with LDS-staged X", mechanism: "Stages X in LDS once per WG: the cold-DRAM loss came from 4x X re-reads, which this removes." });
  assert.match(withWhy, /Recorded with your account of what differs/);
  assert.match(l.ledger().read().at(-1)!.mechanism ?? "", /Stages X in LDS/);
  // An unrelated lever gets no door.
  assert.doesNotMatch(await l.note({ kind: "lever", lever: "dflash2_evict_slope", text: "steeper EVICT slope" }), /Closed doors/);
});

test("doors are shared per project through closedDoors.share, and a lever never matches its own door", async () => {
  const root = tmp("proj-");
  const a = lane({}, path.join(root, "q6-hc"));
  const b = lane({ closedDoors: { share: ["../q6-hc"] }, leverRules: { roofHeadroomPct: 0 } }, path.join(root, "qwen4-dmtp"));
  const first = await a.note({ kind: "lever", lever: "q6_hc_fused_le4", outcome: "rejected", text: "@q6_hc_fused_cdu_le4 closed at 98.7% of the hardware floor" });
  assert.doesNotMatch(first, /Closed doors/);
  const there = await b.note({ kind: "lever", lever: "hc_fused_cdu_m16", text: "@hc_fused_cdu_m16 for dmtp verify" });
  assert.match(there, /\[q6-hc note:/);
});

test("seeding imports past rejected lever notes and REJECTED.md sections, idempotently", () => {
  const l = lane();
  const ledger = l.ledger();
  ledger.append({ kind: "lever", lever: "old_rej", outcome: "rejected", reason: "KILLED at Pair 1: code_g -5.5%" });
  ledger.append({ kind: "lever", lever: "old_kept", outcome: "kept", reason: "+2%" });
  ledger.append({ kind: "lever", lever: "harness_row", outcome: "rejected", reason: "auto", source: "harness" });
  assert.equal(seedDoorsFromLeverNotes(l.cfg(), ledger), 1);
  assert.equal(seedDoorsFromLeverNotes(l.cfg(), ledger), 0);
  const md = path.join(l.ws, "REJECTED.md");
  fs.writeFileSync(
    md,
    [
      "# Rejected",
      "",
      "## 2026-12-09 — [Qwen4] [qwen4-lanes]: r4 Lane `hcle4`: `@hc_fused_cdu_le4` (strict 0-ULP) — **CLOSED AT HARDWARE CEILING**",
      "- **Why**: +0.34% E2E < 0.5% noise.",
      "- HELD-FIXED: 123W rig3",
      "",
      "### `lane/qwen4-zerosync` (Zero-Sync GPU Command Buffers — 2026-12-10, REJECTED)",
      "- regressed code_g -1.2%",
    ].join("\n"),
  );
  assert.equal(seedDoorsFromRejectedMd(l.cfg(), md), 2);
  assert.equal(seedDoorsFromRejectedMd(l.cfg(), md), 0);
  const doors = readClosedDoors(l.cfg()).filter((d) => d.from === "rejected-md");
  const hc = doors.find((d) => d.familyKeys?.includes("@hc_fused_cdu"))!;
  assert.ok(hc, "the heading's kernel gives the family");
  assert.equal(hc.ts, "2026-12-09T00:00:00.000Z");
  assert.equal(hc.heldFixed, "123W rig3");
  assert.match(hc.lever, /^r4 Lane hcle4:/, "without the date and the [Project] [lane]: tags");
});

test("scripts/seed-closed-doors.mjs seeds lever notes and --rejected REJECTED.md", () => {
  const l = lane();
  l.ledger().append({ kind: "lever", lever: "old_rej", outcome: "rejected", reason: "regressed -3% in ABBA" });
  const md = path.join(l.ws, "REJECTED.md");
  fs.writeFileSync(md, "# R\n\n## 2026-12-05 — `@qsa_score_dec_v2` Q-hoist — DROPPED\n- dec512k +0.96% slower\n");
  const script = path.resolve(import.meta.dirname, "../scripts/seed-closed-doors.mjs");
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", script, "--rejected", md, l.ws], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 from lever notes, 1 from /);
  assert.equal(readClosedDoors(l.cfg()).length, 2);
});

test("roof: a kernel lever proposal under the headroom bar is warned, and every lever row records the roof figure", async () => {
  const l = lane();
  l.ledger().append({ kind: "note", noteKind: "ceiling", target: "hc_fused_cdu_le4", ceilingPct: 92, text: "closed at 92% of the 201 GB/s roof", evidence: "mb" });
  const out = await l.note({ kind: "lever", lever: "hcle16_widen", text: "widen @hc_fused_cdu_le16 to 128t" });
  assert.match(out, /Roof: @hc_fused_cdu is at 92% of its ceiling \(ceiling note \S+\): 8% headroom, under the 15% bar/);
  assert.equal(l.ledger().read().at(-1)!.roofPct, 92);
  // A concluded lever records the figure without the warning.
  const done = await l.note({ kind: "lever", lever: "hcle16_widen", outcome: "rejected", text: "flat in ABBA on @hc_fused_cdu_le16" });
  assert.doesNotMatch(done, /Roof:/);
  assert.equal(l.ledger().read().at(-1)!.roofPct, 92);
  assert.equal(readClosedDoors(l.cfg())[0].roofPct, 92);
  // A checkpoint repeats the conclusion: still one door per lever.
  await l.note({ kind: "lever", lever: "hcle16_widen", outcome: "rejected", text: "flat in ABBA on @hc_fused_cdu_le16 (again)" });
  assert.equal(readClosedDoors(l.cfg()).length, 1);
  // Headroom above the bar: no warning. A cited roofPct wins over the ledger's.
  assert.doesNotMatch(await l.note({ kind: "lever", lever: "hc_other", text: "@hc_fused_cdu_le4 split", roofPct: 60 }), /Roof:/);
  assert.equal(l.ledger().read().at(-1)!.roofPct, 60);
  // No figure at all: asked for one. Not a kernel lever: nothing.
  assert.match(await l.note({ kind: "idea", target: "gdn_decode_cap", text: "lazy flush" }), /Roof: no %-of-roof figure for @gdn_decode_cap/);
  assert.doesNotMatch(await l.note({ kind: "lever", lever: "c23dfl_w8", text: "DFlash2 C=2 w=8" }), /Roof:/);
  // roofHeadroomPct 0 turns it off.
  const off = lane({ leverRules: { roofHeadroomPct: 0 } });
  assert.doesNotMatch(await off.note({ kind: "idea", target: "gdn_decode_cap", text: "lazy flush" }), /Roof:/);
});

test("roof from the champion's profile when no ceiling was measured", async () => {
  const l = lane();
  l.ledger().append({ kind: "variant", label: "t1", verdict: "baseline", profileFamilies: [{ name: "GDN", sharePct: 20, bwPct: 90, kernels: ["gdn_decode_c64_cap_le4"] }] });
  const out = await l.note({ kind: "idea", target: "gdn_decode_c64_cap_le8", text: "LDS ring" });
  assert.match(out, /Roof: @gdn_decode_cap is at 90% of its ceiling \(profile family GDN\): 10% headroom/);
});

test("streak rule: after W non-keeps in a row the next same-class lever is asked to switch or justify; a keep resets it", async () => {
  const l = lane({ leverRules: { streak: 3, roofHeadroomPct: 0, familyRejects: 0 } });
  await l.note({ kind: "lever", lever: "k1", outcome: "rejected", text: "@q4_moe_gate_f16 M_tile 32: -1.2% in ABBA" });
  await l.note({ kind: "lever", lever: "k2", outcome: "inconclusive", text: "@gdn_decode_cap step 8: within noise" });
  await l.note({ kind: "lever", lever: "k2b" }); // an open lever neither extends nor ends the run
  const third = await l.note({ kind: "lever", lever: "k3", outcome: "rejected", text: "@qsa_index_dot coalesced: -0.8% in ABBA" });
  assert.match(third, /Streak rule in force: 3 non-keeps in a row \(k1, k2, k3\)/);
  // Another kernel micro-opt on a kernel the streak already hit: asked to switch or justify.
  const same = await l.note({ kind: "lever", lever: "k4", text: "@qsa_index_dot_v2 unroll 4" });
  assert.match(same, /Streak rule: 3 non-keeps in a row/);
  assert.match(same, /record a one-paragraph new-mechanism justification/);
  assert.match(l.ledger().read().at(-1)!.lever!, /k4/, "recorded all the same (soft)");
  // A different source class passes; so does a new mechanism paragraph, which is kept.
  assert.doesNotMatch(await l.note({ kind: "lever", lever: "c23dfl_w8", text: "DFlash2 C=2 w=8 drafting" }), /Streak rule/);
  const why = await l.note({ kind: "lever", lever: "k5", text: "@qsa_index_dot split-K", mechanism: "Splits K across 2 WGs: the misses were tail waves, not bytes." });
  assert.match(why, /Your new-mechanism paragraph is recorded in the ledger/);
  assert.equal(l.ledger().read().at(-1)!.mechanism, "Splits K across 2 WGs: the misses were tail waves, not bytes.");
  // A keep ends the streak.
  await l.note({ kind: "lever", lever: "k6", outcome: "kept", text: "+2.1% dec on @qsa_index_dot" });
  assert.doesNotMatch(await l.note({ kind: "lever", lever: "k7", text: "@qsa_index_dot again" }), /Streak rule/);
});

test("family rule: 3 rejects in one family within 24 h (shared across lanes) ask the next lever in it to leave or justify", async () => {
  const root = tmp("proj-");
  const a = lane({ leverRules: { roofHeadroomPct: 0, streak: 0 } }, path.join(root, "q6-hc"));
  const b = lane({ closedDoors: { share: ["../q6-hc"] }, leverRules: { roofHeadroomPct: 0, streak: 0 } }, path.join(root, "qwen4"));
  await a.note({ kind: "lever", lever: "rank5b", outcome: "rejected", text: "@hc_fused_cdu_le4 65 WG: -1% ABBA" });
  await a.note({ kind: "lever", lever: "le4_v8", outcome: "rejected", text: "@hc_fused_cdu_le4 v8: flat" });
  const third = await b.note({ kind: "lever", lever: "hc_le16", outcome: "rejected", text: "@hc_fused_cdu_le16 KILLED at Rung (d)" });
  assert.match(third, /Family rule in force: 3 rejects in @hc_fused_cdu within 24 h/);
  const next = await b.note({ kind: "idea", target: "hc_fused_cdu_moe_le8", text: "fold experts_combine in" });
  assert.match(next, /Family rule: 3 rejects in @hc_fused_cdu within 24 h/);
  assert.doesNotMatch(await b.note({ kind: "idea", target: "gdn_decode_cap", text: "lazy flush" }), /Family rule/);
});

test("ruleState counts only doors inside the window (injected clock)", () => {
  const l = lane({ leverRules: { familyRejects: 2, familyWindowH: 24 } });
  const cfg = l.cfg();
  const file = closedDoorsFile(cfg);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const door = (trial: string, ts: string) => JSON.stringify({ ts, workspace: "w", trial, lever: trial, knobs: {}, kernels: [], newKernels: [], families: [], outcome: "rejected", result: "x", familyKeys: ["@hc_down_ss"] });
  fs.writeFileSync(file, `${door("a", "2026-12-08T00:00:00.000Z")}\n${door("b", "2026-12-09T12:00:00.000Z")}\n${door("c", "2026-12-09T20:00:00.000Z")}\n`);
  const at = (iso: string) => ruleState(cfg, l.ledger(), Date.parse(iso)).hot.map((h) => `${h.key}:${h.count}`);
  assert.deepEqual(at("2026-12-09T21:00:00.000Z"), ["@hc_down_ss:2"]);
  assert.deepEqual(at("2026-12-10T13:00:00.000Z"), []);
});

test("lever health: keep rate, streak and champion-curve AUC over the window (injected clock)", () => {
  const ws = tmp("auc-");
  let now = Date.parse("2026-12-10T00:00:00.000Z");
  const ledger = new Ledger(path.join(ws, "x.jsonl"), () => new Date(now));
  now -= 36 * 3_600_000;
  ledger.append({ kind: "lever", lever: "a", outcome: "kept", reason: "+4.0% dec", gainPct: 2 }); // gainPct wins over the text
  now += 12 * 3_600_000;
  ledger.append({ kind: "lever", lever: "b", outcome: "kept", reason: "won +6% at C=4" }); // read from the text
  ledger.append({ kind: "lever", lever: "c", outcome: "kept", reason: "kept, no number" });
  ledger.append({ kind: "lever", lever: "d", outcome: "rejected", reason: "-1%" });
  ledger.append({ kind: "lever", lever: "e", outcome: "open" });
  const h = leverHealth(ledger, 48, Date.parse("2026-12-10T00:00:00.000Z"));
  // 2% held for 36 h and 6% for 24 h, over 48 h: (2*36 + 6*24) / 48 = 4.5.
  assert.equal(h.auc, 4.5);
  assert.deepEqual([h.kept, h.concluded, h.streak, h.keepsInWindow, h.unsized], [3, 4, 1, 3, 1]);
  assert.match(formatLeverHealth(h), /3 kept of 4 concluded, non-keep streak 1; champion-curve AUC 4\.50% over 48 h \(3 keeps, 1 without a gain figure\)/);
  // Outside the window nothing counts.
  assert.equal(leverHealth(ledger, 12, Date.parse("2026-12-10T00:00:00.000Z")).auc, 0);
});

test("loom-pi status shows the lever health line for a lane that concludes levers with notes", () => {
  const l = lane();
  l.ledger().append({ kind: "lever", lever: "a", outcome: "kept", reason: "+3% dec" });
  assert.match(dashboard(l.cfg()), /levers \(notes\): 1 kept of 1 concluded, non-keep streak 0; champion-curve AUC/);
});
