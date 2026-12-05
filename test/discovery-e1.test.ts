// E1: Formulation-first discovery step (Mirage / Cleave / Nautilus / Prism / AlphaTensor).
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/discovery-e1.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { formatFormulationHypothesis, validateFormulationPlan, type FormulationPlan } from "../lib/formulation.ts";

test("validateFormulationPlan enforces >=3 distinct formulations, baseline bytes, and flags non-bitwise numeric contract", () => {
  const good: FormulationPlan = {
    hotspot: "qr_norm_proj",
    equations: "Y = W_q @ RMSNorm(X)",
    formulations: [
      { name: "baseline", kind: "existing", equations: "N = RMSNorm(X); Y = W_q @ N", intermediateBytes: 65536, newSync: "none", numericContract: "bitwise" },
      { name: "stream-lds", kind: "streaming", equations: "tile RMSNorm(X) into LDS; W_q @ tile", intermediateBytes: 0, newSync: "1 WGP barrier", numericContract: "bitwise" },
      { name: "commute-scale", kind: "algebraic", equations: "Y = (W_q @ X) * rsqrt(mean(X^2)+eps)", intermediateBytes: 0, newSync: "cross-K norm sync", numericContract: "reordered-fp" },
    ],
    chosen: "commute-scale",
    rationale: "Eliminates 64KB intermediate round-trip while keeping WMMA pipeline full",
  };
  const v = validateFormulationPlan(good);
  assert.equal(v.ok, true);
  assert.equal(v.bytesSaved, 65536);
  assert.equal(v.requiresNumericGate, true);
  assert.equal(v.warnings.length, 1);

  const hyp = formatFormulationHypothesis(good);
  assert.match(hyp, /\[formulation-first\] hotspot=qr_norm_proj/);
  assert.match(hyp, /saves 65536 B intermediate/);

  // Reject plans with fewer than 3 formulations or missing existing baseline
  const tooFew = validateFormulationPlan({ ...good, formulations: good.formulations.slice(0, 2), chosen: "baseline" });
  assert.equal(tooFew.ok, false);
  assert.ok(tooFew.errors.some((e) => />= 3 formulations/.test(e)));
});
