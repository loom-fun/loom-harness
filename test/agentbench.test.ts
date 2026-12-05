// Harness Item L2: milestone-only agentic long-context benchmark parser & no-regression comparator.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/agentbench.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { compareAgentBenchMilestone, parseAgentBenchStdout } from "../lib/agentbench.ts";

test("parseAgentBenchStdout extracts flat JSON summary and compareAgentBenchMilestone detects wins & regressions", () => {
  const baseOut =
    'info line\n{"dec_tps_geomean": 53.13, "inc_pf_tps_geomean": 1174.1, "ttft_128k_s": 44.55, "dec_128k_tps": 31.23, "prefix_hit_ratio_min": 1.0, "correctness_ok": true}\n';
  const base = parseAgentBenchStdout(baseOut);
  assert.ok(base);
  assert.equal(base.decTpsGeomean, 53.13);
  assert.equal(base.ttft128kS, 44.55);

  // Clear improvement across depth metrics -> PASS
  const win = parseAgentBenchStdout(
    '{"dec_tps_geomean": 56.8, "inc_pf_tps_geomean": 1310.0, "ttft_128k_s": 38.0, "dec_128k_tps": 35.1, "prefix_hit_ratio_min": 1.0, "correctness_ok": true}\n',
  )!;
  const cmpOk = compareAgentBenchMilestone(base, win);
  assert.equal(cmpOk.ok, true);
  assert.ok(cmpOk.improved.length >= 3);

  // Prefix cache break or 128k regression -> REGRESSED
  const bad = parseAgentBenchStdout(
    '{"dec_tps_geomean": 53.0, "inc_pf_tps_geomean": 1180.0, "ttft_128k_s": 50.0, "dec_128k_tps": 28.0, "prefix_hit_ratio_min": 0.45, "correctness_ok": true}\n',
  )!;
  const cmpBad = compareAgentBenchMilestone(base, bad);
  assert.equal(cmpBad.ok, false);
  assert.ok(cmpBad.regressed.some((r) => r.includes("prefix_hit_ratio_min")));
  assert.ok(cmpBad.regressed.some((r) => r.includes("ttft_128k_s")));
  assert.ok(cmpBad.regressed.some((r) => r.includes("dec_128k_tps")));
});
