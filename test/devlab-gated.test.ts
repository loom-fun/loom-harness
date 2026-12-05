import test from "node:test";
import assert from "node:assert/strict";
import { validateGatedKeepEvidence } from "../lib/devlab.ts";

test("validateGatedKeepEvidence allows clean non-gated candidates (preferred) and refuses gated candidates missing boundary/decode evidence", () => {
  // Non-gated -> allowed (preferred)
  assert.equal(validateGatedKeepEvidence({ gated: "no" }).allowed, true);
  assert.equal(validateGatedKeepEvidence(undefined).allowed, true);

  // Gated prefill candidate missing chunking / prefix_reuse -> REFUSED
  const badPrefill = validateGatedKeepEvidence({
    gated: "yes",
    gateCondition: "prefill_len >= 16384",
    gateKind: "prefill",
    chunkingBothSidesPass: true,
    prefixReuseBothSidesPass: false,
  });
  assert.equal(badPrefill.allowed, false);
  assert.match(badPrefill.reason, /prefixReuseBothSidesPass/);

  // Gated prefill candidate with BOTH chunking + prefix_reuse on both sides -> ALLOWED
  const okPrefill = validateGatedKeepEvidence({
    gated: "yes",
    gateCondition: "prefill_len >= 16384",
    gateKind: "prefill",
    chunkingBothSidesPass: true,
    prefixReuseBothSidesPass: true,
  });
  assert.equal(okPrefill.allowed, true);

  // Gated decode candidate without bitwise identity OR cannotFlipMidGenerationProof -> REFUSED
  const badDecode = validateGatedKeepEvidence({
    gated: "yes",
    gateCondition: "kv_len >= 32768",
    gateKind: "decode",
    chunkingBothSidesPass: true,
    prefixReuseBothSidesPass: true,
  });
  assert.equal(badDecode.allowed, false);
  assert.match(badDecode.reason, /decodeBitwiseAcrossGate|cannotFlipMidGenerationProof/);

  // Gated decode candidate with bitwise identity across gate -> ALLOWED
  const okDecodeBitwise = validateGatedKeepEvidence({
    gated: "yes",
    gateCondition: "batch_size >= 4",
    gateKind: "decode",
    chunkingBothSidesPass: true,
    prefixReuseBothSidesPass: true,
    decodeBitwiseAcrossGate: true,
  });
  assert.equal(okDecodeBitwise.allowed, true);

  // Gated decode candidate with proof it cannot flip mid-generation -> ALLOWED
  const okDecodeProof = validateGatedKeepEvidence({
    gated: "yes",
    gateCondition: "static compile-time model config flag",
    gateKind: "decode",
    chunkingBothSidesPass: true,
    prefixReuseBothSidesPass: true,
    cannotFlipMidGenerationProof: "Checked once at session init; invariant across all decode steps.",
  });
  assert.equal(okDecodeProof.allowed, true);
});
