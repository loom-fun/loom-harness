import test from "node:test";
import assert from "node:assert/strict";
import { evaluateCpuRefNonInferiority, type CpuRefMetrics } from "../lib/cpuref.ts";

const CHAMP: CpuRefMetrics = {
  top1Agreement: 0.962,
  meanKld: 0.0085,
  p95Kld: 0.041,
  meanNll: 1.412,
  positions: 4568,
  greedyPassRate: 0.96,
  toolPassCount: 12,
  toolTotal: 12,
};

test("cpuref: non-exact candidate passes when non-inferior to champion within noise vs llama.cpp CPU ref; inferior candidate fails closed", () => {
  // Non-exact candidate within noise (slightly lower top-1 by -0.2%, KLD +0.0005, NLL +0.001, same tools) -> PASS!
  const goodNonExact = evaluateCpuRefNonInferiority({
    exactness: "non-exact",
    champ: CHAMP,
    cand: { ...CHAMP, top1Agreement: 0.960, meanKld: 0.0090, p95Kld: 0.043, meanNll: 1.413 },
  });
  assert.equal(goodNonExact.verdict, "PASS");
  assert.equal(goodNonExact.nonInferior, true);
  assert.equal(goodNonExact.exactness, "non-exact");

  // Non-exact candidate BETTER than champion -> PASS!
  const better = evaluateCpuRefNonInferiority({
    exactness: "non-exact",
    champ: CHAMP,
    cand: { ...CHAMP, top1Agreement: 0.971, meanKld: 0.0062, p95Kld: 0.032, meanNll: 1.409, greedyPassRate: 0.98 },
  });
  assert.equal(better.verdict, "PASS");

  // Regressed KLD (+0.015) or dropped tool fixture (11/12) -> FAIL closed!
  const badKld = evaluateCpuRefNonInferiority({
    exactness: "non-exact",
    champ: CHAMP,
    cand: { ...CHAMP, meanKld: 0.0235 },
  });
  assert.equal(badKld.verdict, "FAIL");
  assert.ok(badKld.reasons.some((r) => r.includes("mean KLD increased")));

  const badTool = evaluateCpuRefNonInferiority({
    exactness: "exact",
    champ: CHAMP,
    cand: { ...CHAMP, toolPassCount: 11 },
  });
  assert.equal(badTool.verdict, "FAIL");
  assert.ok(badTool.reasons.some((r) => r.includes("tool fixture regression")));

  // Zero corpus positions -> FAIL closed!
  const zeroPos = evaluateCpuRefNonInferiority({
    exactness: "non-exact",
    champ: CHAMP,
    cand: { ...CHAMP, positions: 0 },
  });
  assert.equal(zeroPos.verdict, "FAIL");
});
