// E3: Variant pool archive & UCB parent sampler (ShinkaEvolve / AlphaEvolve / KernelFoundry §3.4).
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/discovery-e3.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { addToVariantPool, computeDiffSignature, readVariantPool, sampleParent } from "../lib/variantpool.ts";

test("variant pool dedupes by diffSignature and samples non-champion stepping-stone parents", () => {
  const sd = fs.mkdtempSync(path.join(os.tmpdir(), "vpool-"));
  const sig1 = computeDiffSignature("+const X = 1;\n", { KNOB: "1" });
  const sig1Same = computeDiffSignature("@@ -1,1 +1,1 @@\n+const X = 1;\n", { KNOB: "1" });
  assert.equal(sig1, sig1Same);

  const a = addToVariantPool(sd, {
    trial: "t205",
    commit: "aaa",
    diffSignature: sig1,
    status: "champion",
    exact: true,
    principle: "layout",
    focus: "pf8k",
    shapeBucket: "pf8k",
    primaryDeltaPct: 1.5,
    metrics: { pf8k: 2718 },
    childrenCount: 12, // heavily exploited champion
  });
  assert.equal(a.added, true);
  // Duplicate diffSignature is rejected cleanly
  const dup = addToVariantPool(sd, {
    trial: "t206",
    commit: "bbb",
    diffSignature: sig1Same,
    status: "parked",
    exact: true,
    primaryDeltaPct: 0.2,
    metrics: {},
  });
  assert.equal(dup.added, false);
  assert.equal(dup.variant.id, a.variant.id);

  // Add an exact near-miss stepping stone with 0 children
  const sig2 = computeDiffSignature("+const Y = 2;\n", { KNOB: "2" });
  addToVariantPool(sd, {
    trial: "t212",
    commit: "ccc",
    diffSignature: sig2,
    status: "near-miss",
    exact: true,
    principle: "fusion",
    focus: "pf8k",
    shapeBucket: "pf8k",
    primaryDeltaPct: 0.27,
    metrics: { pf8k: 2725 },
    childrenCount: 0,
  });

  const pool = readVariantPool(sd);
  assert.equal(pool.length, 2);

  // Sampling with rng across [0, 1) selects both champion and non-champion stepping stone!
  const picks = new Set([0.05, 0.35, 0.65, 0.95].map((u) => sampleParent(pool, { focus: "pf8k", shapeBucket: "pf8k", exactOnly: true, rng: () => u })?.trial));
  assert.ok(picks.has("t212"), "pool sampler must sample non-champion stepping-stone variant");
  assert.ok(picks.has("t205"), "pool sampler must also sample champion");
});
