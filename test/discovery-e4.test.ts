// E4: Plateau + principle-collapse detector (Principle-Level Local Optima §3 + AdaEvolve §3.4).
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/discovery-e4.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { detectPrincipleCollapse, improvementEma, principleEntropyNeff } from "../lib/creativity.ts";

test("detectPrincipleCollapse triggers Headroom ^ Plateau ^ Narrow and reserves branch for untried mechanism", () => {
  const all = ["valu-schedule", "swizzle", "fusion", "layered-prefill", "speculation"];
  // 6 stagnant trials all stuck on valu-schedule / swizzle
  const stuck = [
    { principle: "valu-schedule", kept: false, gainPct: 0 },
    { principle: "valu-schedule", kept: false, gainPct: 0.1 },
    { principle: "valu-schedule", kept: false, gainPct: -0.2 },
    { principle: "swizzle", kept: false, gainPct: 0.05 },
    { principle: "valu-schedule", kept: false, gainPct: 0 },
    { principle: "valu-schedule", kept: false, gainPct: 0.08 },
  ];
  const { neff } = principleEntropyNeff(stuck, 8);
  assert.ok(neff < 1.6, `expected low N_eff, got ${neff}`);
  assert.equal(improvementEma(stuck), 0);

  const rep = detectPrincipleCollapse({ samples: stuck, allPrinciples: all, headroomPct: 12.0 });
  assert.equal(rep.collapsed, true);
  assert.equal(rep.reservedBranchBudget, 1);
  assert.deepEqual(rep.untriedPrinciples, ["fusion", "layered-prefill", "speculation"]);
  assert.match(rep.prompt ?? "", /Principle collapse detected/);

  // Diverse or actively winning runs do NOT trigger collapse
  const winning = [
    { principle: "fusion", kept: true, gainPct: 1.4 },
    { principle: "speculation", kept: true, gainPct: 2.2 },
    { principle: "layered-prefill", kept: false, gainPct: 0 },
    { principle: "swizzle", kept: true, gainPct: 0.9 },
  ];
  const okRep = detectPrincipleCollapse({ samples: winning, allPrinciples: all, headroomPct: 12.0 });
  assert.equal(okRep.collapsed, false);
  assert.equal(okRep.reservedBranchBudget, 0);
});
