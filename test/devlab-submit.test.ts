import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  enqueueDevlabItem,
  loadDevlabQueue,
  markQueueItemsDispatched,
  sortPendingQueue,
  validateQueueSubmission,
} from "../lib/devlabqueue.ts";
import { loadConfig } from "../lib/config.ts";
import { tmp, writeFleetConfig } from "./helpers.ts";

const WS = tmp("loom-dlq-ws-");
writeFleetConfig(WS);
const DEVLAB = loadConfig(WS).devlab;
const submit = (input: Parameters<typeof validateQueueSubmission>[0]) => validateQueueSubmission(input, DEVLAB);

const SHA_A = "93d2bc98bcb2aaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_B = "1158850f7858ab6b89b90909a9523835adc8aadd";
const SHA_C = "c6293d10596de9e09f700e4a83521ee3a4ae5134";

test("devlabqueue: a lane limited to P1/P2 refuses P0, a primary lane's P0 goes first, and 40-char SHAs are enforced", () => {
  // beta P0 MUST be refused
  assert.throws(
    () => submit({ lane: "beta", jobClass: "P0", kind: "gates", card: `example-org/beta-model-loom@${SHA_A}`, label: "bad" }),
    /beta lane is limited to P1\/P2/,
  );
  // Mutable @main ref MUST be refused
  assert.throws(
    () => submit({ lane: "beta", jobClass: "P1", kind: "gates", card: "example-org/beta-model-loom@main", label: "bad" }),
    /40-char hex SHA/,
  );

  const qPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "loom-dlq-")), "pending_queue.jsonl");
  const GOOD_EVIDENCE = {
    loads: { pass: true, target: "gfx1151", method: "local-load-only-boot" as const, seconds: 16.2 },
    pathTaken: { pass: true, kernelName: "g_ink_moe_decode", targetContext: "dec1k", dispatchCount: 64, profileRef: "bench/longctx_profile_20261203.md" },
    kbench: { pass: true, source: "devlab-kbench" as const, kernelName: "g_ink_moe_decode", shapes: ["m=1,k=1152"], baseUs: 120, candUs: 96 },
    amdahl: { targetContext: "dec1k", kernelTimeSharePct: 22.0, profileRef: "bench/longctx_profile_20261203.md", claimedGainPct: 4.5 },
  };
  try {
    const q1 = enqueueDevlabItem(submit({
      lane: "beta", jobClass: "P1", kind: "gates",
      card: `example-org/beta-model-loom@${SHA_A}`, label: "beta-base-gates", source: "own",
    }), qPath);
    const i1 = enqueueDevlabItem(submit({
      lane: "alpha", jobClass: "P1", kind: "abba",
      card: `example-user/alpha-loom-candidates@${SHA_C}`, baseCard: `example-user/alpha-loom-candidates@${SHA_B}`, label: "ink-b2", source: "sweep",
      evidence: GOOD_EVIDENCE,
    }), qPath);
    const i0 = enqueueDevlabItem(submit({
      lane: "alpha", jobClass: "P0", kind: "gates",
      card: `example-user/alpha-loom-candidates@${SHA_B}`, label: "ink-fix6", source: "own",
    }), qPath);

    const sorted = sortPendingQueue(loadDevlabQueue(qPath), DEVLAB.lanes);
    // Order: alpha P0 -> alpha P1 -> beta P1 (a primary lane ahead of a shared one within a class)
    assert.deepEqual(sorted.map((x) => x.label), ["ink-fix6", "ink-b2", "beta-base-gates"]);

    markQueueItemsDispatched([i0.id], "batch-p0", qPath);
    const remaining = sortPendingQueue(loadDevlabQueue(qPath), DEVLAB.lanes);
    assert.deepEqual(remaining.map((x) => x.label), ["ink-b2", "beta-base-gates"]);

    // CLI submit + --list offline test
    const root = path.resolve(import.meta.dirname, "..");
    const out = JSON.parse(execFileSync(process.execPath, [
      "--disable-warning=ExperimentalWarning", path.join(root, "scripts", "devlab-submit.mjs"),
      "--lane", "beta", "--class", "P2", "--kind", "profile",
      "--card", `example-org/beta-model-loom@${SHA_A}`,
      "--label", "beta-prof", "--source", "own", "--queue", qPath, "--ws", WS,
    ], { encoding: "utf8" }));
    assert.equal(out.queued, true);
    assert.equal(out.entry.lane, "beta");
    assert.equal(out.entry.modelCard, "example-org/beta-model-loom");

    const listed = JSON.parse(execFileSync(process.execPath, [
      "--disable-warning=ExperimentalWarning", path.join(root, "scripts", "devlab-submit.mjs"),
      "--list", "--queue", qPath, "--ws", WS,
    ], { encoding: "utf8" }));
    assert.equal(listed.pendingCount, 3);
    assert.equal(q1.lane, "beta");
    assert.equal(i1.lane, "alpha");

    // Verify new `--kind correctness --suite prefix_reuse` submission for parallel DevLab bisect fan-out!
    const corrOut = JSON.parse(execFileSync(process.execPath, [
      "--disable-warning=ExperimentalWarning", path.join(root, "scripts", "devlab-submit.mjs"),
      "--lane", "alpha", "--class", "P0", "--kind", "correctness", "--suite", "prefix_reuse",
      "--card", `example-user/alpha-loom-candidates@${SHA_C}`, "--label", "bisect-p01-twin", "--queue", qPath, "--ws", WS,
    ], { encoding: "utf8" }));
    assert.equal(corrOut.queued, true);
    assert.equal(corrOut.entry.kind, "correctness");
    assert.equal(corrOut.entry.suite, "prefix_reuse");

    const CAND_SHA = `example-user/alpha-loom-candidates@${SHA_A}`;
    const BASE_SHA = `example-org/alpha-model-loom@${SHA_B}`;

    // abba on a lane with evidenceLadder WITHOUT the 4-step evidence ladder MUST be refused!
    assert.throws(
      () => submit({ lane: "alpha", jobClass: "P1", kind: "abba", card: CAND_SHA, baseCard: BASE_SHA, label: "missing-ladder-cand" }),
      /EVIDENCE_LADDER_REJECTED/,
    );

    // DevLab kind="kbench" MUST be accepted without end-to-end A/B ladder (kbench IS how Rung 3 evidence is gathered)!
    const kbEntry = submit({
      lane: "alpha", jobClass: "P1", kind: "kbench",
      kernelName: "g_ink_attention_flash2_far", shapes: ["seq=131072,heads=32"],
      card: CAND_SHA, baseCard: BASE_SHA, label: "a6-kbench-far",
    });
    assert.equal(kbEntry.kind, "kbench");
    assert.equal(kbEntry.kbench?.kernelName, "g_ink_attention_flash2_far");

    // The lane's closed-door families MUST be rejected at submit!
    for (const bad of ["a1r13_closedfam_clean_u2_adapt3", "a1r13_cf8192_clean_r11_adapt3", "s08_old_variant"]) {
      assert.throws(
        () => submit({ lane: "alpha", jobClass: "P1", kind: "abba", card: CAND_SHA, baseCard: BASE_SHA, label: bad, evidence: GOOD_EVIDENCE }),
        /CLOSED_DOOR_FAMILY/,
      );
    }

    // Queue cap (the lane's maxPending) & priorityRank ordering!
    const capLane = { ...DEVLAB.lanes.alpha, maxPending: 2, maxKbenchPending: 2 };
    const capQ = path.join(path.dirname(qPath), "cap.jsonl");
    const eLow = submit({ lane: "alpha", jobClass: "P1", kind: "abba", card: CAND_SHA, baseCard: BASE_SHA, label: "later-item", evidence: GOOD_EVIDENCE });
    eLow.priorityRank = 20;
    enqueueDevlabItem(eLow, capQ, capLane);
    const eTop = submit({ lane: "alpha", jobClass: "P1", kind: "abba", card: CAND_SHA, baseCard: BASE_SHA, label: "a5r9-q8-single", evidence: GOOD_EVIDENCE });
    eTop.priorityRank = 1;
    enqueueDevlabItem(eTop, capQ, capLane);
    const eOver = submit({ lane: "alpha", jobClass: "P1", kind: "abba", card: CAND_SHA, baseCard: BASE_SHA, label: "overflow-3", evidence: GOOD_EVIDENCE });
    assert.throws(() => enqueueDevlabItem(eOver, capQ, capLane), /QUEUE_CAP_REACHED: alpha pending P1\/P2/);
    // kind="kbench" has its OWN separate cap (maxKbenchPending), so the abba cap MUST NOT block kbench!
    const kb1 = submit({ lane: "alpha", jobClass: "P1", kind: "kbench", kernelName: "g_a", shapes: ["t1"], card: CAND_SHA, baseCard: BASE_SHA, label: "kb-sep-1" });
    const kb2 = submit({ lane: "alpha", jobClass: "P1", kind: "kbench", kernelName: "g_b", shapes: ["t1"], card: CAND_SHA, baseCard: BASE_SHA, label: "kb-sep-2" });
    const kb3 = submit({ lane: "alpha", jobClass: "P1", kind: "kbench", kernelName: "g_c", shapes: ["t1"], card: CAND_SHA, baseCard: BASE_SHA, label: "kb-sep-3" });
    enqueueDevlabItem(kb1, capQ, capLane);
    enqueueDevlabItem(kb2, capQ, capLane);
    assert.throws(() => enqueueDevlabItem(kb3, capQ, capLane), /kbench queue is at cap/);
    const rankedSorted = sortPendingQueue(loadDevlabQueue(capQ), DEVLAB.lanes);
    assert.deepEqual(rankedSorted.slice(0, 2).map((x) => x.label), ["a5r9-q8-single", "later-item"]);

    // gamma (pinModelCard, tagDevice): pins modelCard to @<40-hex-sha> (a dev-only repo has no main), takes the
    // default device igpu and dgpu by its gfx1201 alias, allows P0/P1!
    const gIgpu = submit({
      lane: "gamma", jobClass: "P0", kind: "gates",
      card: "example-user/gamma-model-loom@51e86741b28c1e3763159d3e94edaa9a135c0796",
      label: "gamma-dev1-gates",
    });
    assert.equal(gIgpu.lane, "gamma");
    assert.equal(gIgpu.device, "igpu");
    assert.equal(gIgpu.modelCard, "example-user/gamma-model-loom@51e86741b28c1e3763159d3e94edaa9a135c0796");

    const gDgpu = submit({
      lane: "gamma", device: "gfx1201", jobClass: "P1", kind: "abba",
      card: "example-user/gamma-model-loom@20e2d319dc8aac9b8c9183973309ac23eac21b2d",
      baseCard: "example-user/gamma-model-loom@51e86741b28c1e3763159d3e94edaa9a135c0796",
      label: "gamma-dgpu-abba",
    });
    assert.equal(gDgpu.lane, "gamma");
    assert.equal(gDgpu.device, "dgpu");
    assert.equal(gDgpu.modelCard, "example-user/gamma-model-loom@51e86741b28c1e3763159d3e94edaa9a135c0796");
    assert.match(gDgpu.id, /^gamma-dgpu-p1-/);
    // A lane without tagDevice records only a non-default device.
    assert.equal(i1.device, undefined);
    assert.throws(() => submit({ lane: "alpha", device: "tpu", jobClass: "P0", kind: "gates", card: CAND_SHA, label: "x" }), /unsupported --device "tpu"/);
  } finally {
    fs.rmSync(path.dirname(qPath), { recursive: true, force: true });
  }
});
