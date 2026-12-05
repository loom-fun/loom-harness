// E2: Contour-Ext §3.5 knob invention protocol & byte-for-byte default invariant verifier.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/discovery-e2.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { readKnobRegistry, recordKnobProposal, validateKnobProposal, verifyKnobInvariant, type KnobProposal } from "../lib/knobinv.ts";

test("Contour-Ext knob proposal validates schema, enforces default byte-identity, and persists to registry", () => {
  const p: KnobProposal = {
    name: "INK_FAR_K_SPLIT",
    hotspot: "flash2_far",
    bottleneck: "low wave occupancy at 64k context on gfx1151",
    values: [1, 2, 4],
    defaultValue: 1,
    loweringRule: "splits KV K-loop into N partial accumulators when INK_FAR_K_SPLIT > 1",
    legalityCheck: "N divides num_kv_tiles and VGPR <= 216 with 0 scratch spill",
  };
  assert.equal(validateKnobProposal(p).ok, true);

  // Byte-identical default + distinct non-default -> PASS
  const okInv = verifyKnobInvariant({ championPkgHash: "aaa111", defaultPkgHash: "aaa111", nonDefaultPkgHash: "bbb222" });
  assert.equal(okInv.ok, true);

  // Changed default OR no-op non-default -> FAIL
  const badDef = verifyKnobInvariant({ championPkgHash: "aaa111", defaultPkgHash: "ccc333", nonDefaultPkgHash: "bbb222" });
  assert.equal(badDef.ok, false);
  assert.equal(badDef.defaultByteIdentical, false);

  const noop = verifyKnobInvariant({ championPkgHash: "aaa111", defaultPkgHash: "aaa111", nonDefaultPkgHash: "aaa111" });
  assert.equal(noop.ok, false);
  assert.equal(noop.nonDefaultEffective, false);

  const sd = fs.mkdtempSync(path.join(os.tmpdir(), "knobreg-"));
  recordKnobProposal(sd, p);
  const rows = readKnobRegistry(sd);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, "INK_FAR_K_SPLIT");
});
