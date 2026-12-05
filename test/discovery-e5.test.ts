// E5: K-Search (K=3 + falsifiedIf) + KOPE (prevCaseId lineage & Hot/Warm/Cold caps) + KLineage lever-card distiller.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/discovery-e5.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { openHypothesis, recordHypothesisAttempt, retrievePairedContext, type ExperienceCase } from "../lib/ksearch.ts";
import { distillFromLedgerFile } from "../lib/klineage.ts";

test("K-Search keeps hypothesis open across impl-bug/perf-miss until K=3 exhausted or explicit falsifiedIf triggered", () => {
  const sd = fs.mkdtempSync(path.join(os.tmpdir(), "ksearch-"));
  const h = openHypothesis(sd, {
    title: "Decode ctrl_apply vector fusion",
    hotspot: "ctrl_apply",
    mechanism: "fusion",
    falsifiedIf: "exactness gate fails even with bitwise-identical FP order",
    maxAttempts: 3,
  });

  // Attempt 1: implementation bug -> door stays OPEN!
  const a1 = recordHypothesisAttempt(sd, h.id, { trial: "t216", outcome: "impl-bug", detail: "1-ULP greedy flip from reordered reduction" });
  assert.equal(a1.shouldCloseDoor, false);
  assert.equal(a1.node.status, "open");

  // Attempt 2: perf miss -> still OPEN (2/3)
  const a2 = recordHypothesisAttempt(sd, h.id, { trial: "t217", outcome: "perf-miss", detail: "+0.1% under floor" });
  assert.equal(a2.shouldCloseDoor, false);

  // Attempt 3: budget exhausted (3/3) -> door CLOSES
  const a3 = recordHypothesisAttempt(sd, h.id, { trial: "t218", outcome: "perf-miss", detail: "0% gain" });
  assert.equal(a3.shouldCloseDoor, true);
  assert.equal(a3.node.status, "closed");

  // Explicit falsification closes immediately on attempt 1
  const h2 = openHypothesis(sd, { title: "XOR LDS swizzle", hotspot: "m256i", mechanism: "swizzle", falsifiedIf: "splits vec16 loads" });
  const f1 = recordHypothesisAttempt(sd, h2.id, { trial: "t25", outcome: "falsified", detail: "splits vec16 loads into 2xvec8" });
  assert.equal(f1.shouldCloseDoor, true);
});

test("KOPE retrieves paired win + nearby failure with lineage chain under Hot/Warm/Cold caps", () => {
  const cases: ExperienceCase[] = [
    { id: "c1", hotspot: "flash2_far", mechanism: "v3-schedule", outcome: "failure", platform: "windows", shapePrecondition: "pf8k Linux != Win", deltaPct: -4.13, summary: "FAR_V3 regressed Linux despite Win win" },
    { id: "c2", prevCaseId: "c1", hotspot: "flash2_far", mechanism: "v4-schedule", outcome: "win", platform: "linux", shapePrecondition: "pf8k/pf64k Linux gfx1151", deltaPct: 2.1, summary: "INK_FAR_V4=1 Linux win" },
  ];
  const r = retrievePairedContext(cases, { hotspot: "flash2_far", platform: "linux" }, { hotChars: 200, warmChars: 200, coldChars: 80 });
  assert.equal(r.wins.length, 1);
  assert.equal(r.failures.length, 1);
  assert.deepEqual(r.lineageChain, ["c2", "c1"]);
  assert.match(r.formatted, /HOT \(wins\):/);
  assert.match(r.formatted, /WARM \(nearby failures\):/);
  assert.match(r.formatted, /lineage: c2 -> c1/);
});

test("KLineage distills (intent, anchor, carrier, pre, effect, risk) cards from kept ledger entries in range", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "klineage-"));
  const lp = path.join(dir, "ledger.jsonl");
  fs.writeFileSync(
    lp,
    [
      JSON.stringify({ kind: "variant", label: "t100", verdict: "kept", lever: "old", exact: true }),
      JSON.stringify({ kind: "variant", label: "t198", verdict: "kept", lever: "SKIP16", hypothesis: "Skip empty 16-row tiles", commit: "abcdef123456", exact: true, focus: "pf8k", kernels: ["g_ink_moe_m128i"], envDiff: { set: { MOE_M128_SKIP16: "2" } }, comparisons: { pf8k: { deltaPct: 1.45 } } }),
      JSON.stringify({ kind: "variant", label: "t199", verdict: "rejected: slower", lever: "bad" }),
      JSON.stringify({ kind: "variant", label: "t205", verdict: "kept", lever: "stride pad", hypothesis: "Avoid 4096B channel aliasing", commit: "a60a1d900000", exact: true, focus: "pf8k", comparisons: { pf8k: { deltaPct: 1.12 } } }),
    ].join("\n") + "\n",
  );
  const cards = distillFromLedgerFile(lp, { workspace: "inkling2", minTrial: 103, maxTrial: 205 });
  assert.equal(cards.length, 2);
  assert.equal(cards[0].trial, "t198");
  assert.equal(cards[0].risk, "bitwise-exact");
  assert.match(cards[0].carrier, /MOE_M128_SKIP16=2/);
  assert.match(cards[0].effect, /pf8k \+1\.45%/);
  assert.equal(cards[1].trial, "t205");
});
