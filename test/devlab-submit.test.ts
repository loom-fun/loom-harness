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

const SHA_A = "93d2bc98bcb2aaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_B = "1158850f7858ab6b89b90909a9523835adc8aadd";
const SHA_C = "c6293d10596de9e09f700e4a83521ee3a4ae5134";

test("devlabqueue: qwen38 capped strictly at P1/P2, Inkling P0 preempts, and 40-char SHA enforced", () => {
  // qwen38 P0 MUST be refused
  assert.throws(
    () => validateQueueSubmission({ lane: "qwen38", jobClass: "P0", kind: "gates", card: `loom-fun/unsloth-Qwen3.8-Flash-Next-loom@${SHA_A}`, label: "bad" }),
    /qwen38 lane is strictly capped at P1\/P2/,
  );
  // Mutable @main ref MUST be refused
  assert.throws(
    () => validateQueueSubmission({ lane: "qwen38", jobClass: "P1", kind: "gates", card: "loom-fun/unsloth-Qwen3.8-Flash-Next-loom@main", label: "bad" }),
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
    const q1 = enqueueDevlabItem(validateQueueSubmission({
      lane: "qwen38", jobClass: "P1", kind: "gates",
      card: `loom-fun/unsloth-Qwen3.8-Flash-Next-loom@${SHA_A}`, label: "qwen-base-gates", source: "own",
    }), qPath);
    const i1 = enqueueDevlabItem(validateQueueSubmission({
      lane: "inkling2", jobClass: "P1", kind: "abba",
      card: `example-user/inkling2-loom-candidates@${SHA_C}`, baseCard: `example-user/inkling2-loom-candidates@${SHA_B}`, label: "ink-b2", source: "sweep",
      evidence: GOOD_EVIDENCE,
    }), qPath);
    const i0 = enqueueDevlabItem(validateQueueSubmission({
      lane: "inkling2", jobClass: "P0", kind: "gates",
      card: `example-user/inkling2-loom-candidates@${SHA_B}`, label: "ink-fix6", source: "own",
    }), qPath);

    const sorted = sortPendingQueue(loadDevlabQueue(qPath));
    // Order: Inkling P0 -> Inkling P1 -> Qwen38 P1!
    assert.deepEqual(sorted.map((x) => x.label), ["ink-fix6", "ink-b2", "qwen-base-gates"]);

    markQueueItemsDispatched([i0.id], "batch-p0", qPath);
    const remaining = sortPendingQueue(loadDevlabQueue(qPath));
    assert.deepEqual(remaining.map((x) => x.label), ["ink-b2", "qwen-base-gates"]);

    // CLI submit + --list offline test
    const root = path.resolve(import.meta.dirname, "..");
    const out = JSON.parse(execFileSync(process.execPath, [
      "--disable-warning=ExperimentalWarning", path.join(root, "scripts", "devlab-submit.mjs"),
      "--lane", "qwen38", "--class", "P2", "--kind", "profile",
      "--card", `loom-fun/unsloth-Qwen3.8-Flash-Next-loom@${SHA_A}`,
      "--label", "qwen-prof", "--source", "own", "--queue", qPath,
    ], { encoding: "utf8" }));
    assert.equal(out.queued, true);
    assert.equal(out.entry.lane, "qwen38");
    assert.equal(out.entry.modelCard, "loom-fun/unsloth-Qwen3.8-Flash-Next-loom");

    const listed = JSON.parse(execFileSync(process.execPath, [
      "--disable-warning=ExperimentalWarning", path.join(root, "scripts", "devlab-submit.mjs"),
      "--list", "--queue", qPath,
    ], { encoding: "utf8" }));
    assert.equal(listed.pendingCount, 3);
    assert.equal(q1.lane, "qwen38");
    assert.equal(i1.lane, "inkling2");

    // Verify new `--kind correctness --suite prefix_reuse` submission for parallel DevLab bisect fan-out!
    const corrOut = JSON.parse(execFileSync(process.execPath, [
      "--disable-warning=ExperimentalWarning", path.join(root, "scripts", "devlab-submit.mjs"),
      "--lane", "inkling2", "--class", "P0", "--kind", "correctness", "--suite", "prefix_reuse",
      "--card", `example-user/inkling2-loom-candidates@${SHA_C}`, "--label", "bisect-p01-twin", "--queue", qPath,
    ], { encoding: "utf8" }));
    assert.equal(corrOut.queued, true);
    assert.equal(corrOut.entry.kind, "correctness");
    assert.equal(corrOut.entry.suite, "prefix_reuse");

    const CAND_SHA = `example-user/inkling2-loom-candidates@${SHA_A}`;
    const BASE_SHA = `loom-fun/unsloth-Inkling-2-Mini-loom@${SHA_B}`;

    // Inkling abba WITHOUT 4-step evidence ladder MUST be refused!
    assert.throws(
      () => validateQueueSubmission({ lane: "inkling2", jobClass: "P1", kind: "abba", card: CAND_SHA, baseCard: BASE_SHA, label: "missing-ladder-cand" }),
      /EVIDENCE_LADDER_REJECTED/,
    );

    // DevLab kind="kbench" MUST be accepted without end-to-end A/B ladder (kbench IS how Rung 3 evidence is gathered)!
    const kbEntry = validateQueueSubmission({
      lane: "inkling2", jobClass: "P1", kind: "kbench",
      kernelName: "g_ink_attention_flash2_far", shapes: ["seq=131072,heads=32"],
      card: CAND_SHA, baseCard: BASE_SHA, label: "a6-kbench-far",
    });
    assert.equal(kbEntry.kind, "kbench");
    assert.equal(kbEntry.kbench?.kernelName, "g_ink_attention_flash2_far");

    // Closed-door families (b3mega, pfcap8192, pf8192) MUST be rejected at submit!
    for (const bad of ["a1r13_a2r5_b3mega_clean_pf8192_u2_adapt3", "a1r13_a2r5_pfcap8192_clean_r11_adapt3"]) {
      assert.throws(
        () => validateQueueSubmission({ lane: "inkling2", jobClass: "P1", kind: "abba", card: CAND_SHA, baseCard: BASE_SHA, label: bad, evidence: GOOD_EVIDENCE }),
        /CLOSED_DOOR_FAMILY/,
      );
    }

    // Queue cap (maxInklingPending) & priorityRank ordering!
    const capQ = path.join(path.dirname(qPath), "cap.jsonl");
    const eLow = validateQueueSubmission({ lane: "inkling2", jobClass: "P1", kind: "abba", card: CAND_SHA, baseCard: BASE_SHA, label: "later-item", evidence: GOOD_EVIDENCE });
    eLow.priorityRank = 20;
    enqueueDevlabItem(eLow, capQ, 2);
    const eTop = validateQueueSubmission({ lane: "inkling2", jobClass: "P1", kind: "abba", card: CAND_SHA, baseCard: BASE_SHA, label: "a5r9-q8-single", evidence: GOOD_EVIDENCE });
    eTop.priorityRank = 1;
    enqueueDevlabItem(eTop, capQ, 2);
    const eOver = validateQueueSubmission({ lane: "inkling2", jobClass: "P1", kind: "abba", card: CAND_SHA, baseCard: BASE_SHA, label: "overflow-3", evidence: GOOD_EVIDENCE });
    assert.throws(() => enqueueDevlabItem(eOver, capQ, 2, 2), /QUEUE_CAP_REACHED/);
    // kind="kbench" has its OWN separate cap (default 60), so abba cap=2 MUST NOT block kbench!
    const kb1 = validateQueueSubmission({ lane: "inkling2", jobClass: "P1", kind: "kbench", kernelName: "g_a", shapes: ["t1"], card: CAND_SHA, baseCard: BASE_SHA, label: "kb-sep-1" });
    const kb2 = validateQueueSubmission({ lane: "inkling2", jobClass: "P1", kind: "kbench", kernelName: "g_b", shapes: ["t1"], card: CAND_SHA, baseCard: BASE_SHA, label: "kb-sep-2" });
    const kb3 = validateQueueSubmission({ lane: "inkling2", jobClass: "P1", kind: "kbench", kernelName: "g_c", shapes: ["t1"], card: CAND_SHA, baseCard: BASE_SHA, label: "kb-sep-3" });
    enqueueDevlabItem(kb1, capQ, 2, 2);
    enqueueDevlabItem(kb2, capQ, 2, 2);
    assert.throws(() => enqueueDevlabItem(kb3, capQ, 2, 2), /kbench queue is at cap/);
    const rankedSorted = sortPendingQueue(loadDevlabQueue(capQ));
    assert.deepEqual(rankedSorted.slice(0, 2).map((x) => x.label), ["a5r9-q8-single", "later-item"]);

    // qwen4 lane: pins modelCard to @<40-hex-sha> (dev-only repo has no main!), supports --device strix & --device r9700 (gfx1201 alias), allows P0/P1!
    const q4Strix = validateQueueSubmission({
      lane: "qwen4", jobClass: "P0", kind: "gates",
      card: "example-user/Qwen4-35B-A3B-loom@51e86741b28c1e3763159d3e94edaa9a135c0796",
      label: "qwen4-dev1-gates",
    });
    assert.equal(q4Strix.lane, "qwen4");
    assert.equal(q4Strix.device, "strix");
    assert.equal(q4Strix.modelCard, "example-user/Qwen4-35B-A3B-loom@51e86741b28c1e3763159d3e94edaa9a135c0796");

    const q4R9700 = validateQueueSubmission({
      lane: "qwen4", device: "gfx1201", jobClass: "P1", kind: "abba",
      card: "example-user/Qwen4-35B-A3B-loom@20e2d319dc8aac9b8c9183973309ac23eac21b2d",
      baseCard: "example-user/Qwen4-35B-A3B-loom@51e86741b28c1e3763159d3e94edaa9a135c0796",
      label: "qwen4-r9700-abba",
    });
    assert.equal(q4R9700.lane, "qwen4");
    assert.equal(q4R9700.device, "r9700");
    assert.equal(q4R9700.modelCard, "example-user/Qwen4-35B-A3B-loom@51e86741b28c1e3763159d3e94edaa9a135c0796");
    assert.match(q4R9700.id, /^qwen4-r9700-p1-/);
  } finally {
    fs.rmSync(path.dirname(qPath), { recursive: true, force: true });
  }
});
