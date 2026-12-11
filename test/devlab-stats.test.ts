import test from "node:test";
import assert from "node:assert/strict";
import {
  checkRunnerDecodeCollapse,
  checkTelemetryDegraded,
  computeAaCalibrationTable,
  filterOutliers3Mad,
  getQuarantinedTimedRunners,
  recordRunnerOutcome,
  shouldInjectStandingAa,
} from "../lib/devlabstats.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

test("filterOutliers3Mad drops sporadic +10% 32k decode outlier and logs every drop", () => {
  // Real DevLab 32k decode outlier shape: [51.23, 51.09, 51.31, 51.18, 56.80]
  const res = filterOutliers3Mad([51.23, 51.09, 51.31, 51.18, 56.80]);
  assert.equal(res.kept.length, 4);
  assert.equal(res.dropped.length, 1);
  assert.equal(res.dropped[0].value, 56.80);
  assert.ok(res.dropped[0].score > 3);

  // Tight normal sessions -> 0 drops
  const tight = filterOutliers3Mad([70.1, 70.2, 70.0, 70.3, 70.15]);
  assert.equal(tight.dropped.length, 0);
  assert.equal(tight.kept.length, 5);
});

test("checkTelemetryDegraded flags >5% power drift or throttle counter increment as DEGRADED", () => {
  const clean = checkTelemetryDegraded([
    { powerW: 85.0, sclkMhz: 2400, tempEdgeC: 68, throttleCount: 0 },
    { powerW: 86.2, sclkMhz: 2400, tempEdgeC: 71, throttleCount: 0 },
    { powerW: 84.5, sclkMhz: 2400, tempEdgeC: 70, throttleCount: 0 },
  ]);
  assert.equal(clean.degraded, false);
  assert.equal(clean.throttleDelta, 0);

  const pwrDrift = checkTelemetryDegraded([
    { powerW: 85.0, throttleCount: 0 },
    { powerW: 85.2, throttleCount: 0 },
    { powerW: 72.0, throttleCount: 0 },
  ]);
  assert.equal(pwrDrift.degraded, true);
  assert.match(pwrDrift.reasons[0], /power drift/);

  const throttled = checkTelemetryDegraded([
    { powerW: 85.0, throttleCount: 0 },
    { powerW: 85.1, throttleCount: 2 },
  ]);
  assert.equal(throttled.degraded, true);
  assert.equal(throttled.throttleDelta, 2);
});

test("computeAaCalibrationTable computes p95 |delta|, outlier rate, runner spread & recommended bands; standing 1-in-10 A/A schedule", () => {
  const cal = computeAaCalibrationTable([
    {
      runner: "X2-LA03-S01-D01",
      funSessions: { decode: [70.0, 70.1, 70.2, 70.0, 70.1], decode_32k: [51.0, 51.1, 51.2, 51.0, 56.9] },
      stagingSessions: { decode: [70.1, 70.2, 70.0, 70.1, 70.2], decode_32k: [51.2, 51.1, 51.0, 51.3, 51.1] },
    },
    {
      runner: "X2-LA03-S03-D05",
      funSessions: { decode: [68.0, 68.1, 68.2, 68.0, 68.1], decode_32k: [49.5, 49.6, 49.4, 49.5, 49.6] },
      stagingSessions: { decode: [68.2, 68.0, 68.1, 68.3, 68.1], decode_32k: [49.9, 49.7, 49.6, 49.8, 49.5] },
    },
    {
      runner: "X2-LA03-S04-D08",
      degraded: true,
      funSessions: { decode: [50.0] },
      stagingSessions: { decode: [70.0] },
    },
  ]);
  assert.equal(cal.totalJobs, 3);
  assert.equal(cal.validJobs, 2);
  assert.equal(cal.degradedJobs, 1);
  assert.equal(cal.metrics.decode.runners, 2);
  assert.ok(cal.metrics.decode.runnerSpreadPct > 2.0);
  assert.ok(cal.metrics.decode_32k.outlierRatePct > 0);
  assert.ok(cal.recommendedBandsPct.decode >= 0.5);

  // Standing 1-in-10 A/A control check
  assert.equal(shouldInjectStandingAa(0), false);
  assert.equal(shouldInjectStandingAa(9), false);
  assert.equal(shouldInjectStandingAa(10), true);
  assert.equal(shouldInjectStandingAa(20), true);
});

test("checkRunnerDecodeCollapse catches PR #1861's 3-5x collapse (7.8-17.5 tok/s) as DEGRADED_RUNNER and quarantines runner for timed jobs overnight", () => {
  // PR #1861's real collapse pattern on D01/D03: 7.8-17.5 tok/s vs 43.7 tok/s median!
  const bad = checkRunnerDecodeCollapse({ decode: [43.5, 43.8, 17.5, 43.7, 7.8, 43.6] }, "beta");
  assert.equal(bad.degraded, true);
  assert.equal(bad.code, "DEGRADED_RUNNER");
  assert.ok(bad.reasons.some((r) => r.includes("collapsed to 17.5") || r.includes("collapsed to 7.8")));

  // Clean runner (D06) passes cleanly
  const clean = checkRunnerDecodeCollapse({ decode: [43.5, 43.8, 43.4, 43.7, 43.6, 43.9] }, "beta");
  // A lane's own floors replace the defaults: 30 tok/s is fine by the default 25 but below a lane floor of 40.
  assert.equal(checkRunnerDecodeCollapse({ decode: [30, 30.2] }, "beta").degraded, false);
  assert.match(checkRunnerDecodeCollapse({ decode: [30, 30.2] }, "alpha", { decode: 40 }).reasons[0], /< absolute floor 40\.0 tok\/s \(alpha\)/);
  assert.equal(clean.degraded, false);

  // Per-runner health score & 8h timed-job quarantine
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "loom-rhealth-"));
  const hp = path.join(tmp, "runner_health.json");
  const t0 = Date.parse("2026-12-03T09:00:00Z");
  const eBad = recordRunnerOutcome("X2-LA03-S04-D03", false, { reason: "PR #1861 7.8 tok/s collapse", nowMs: t0, healthPath: hp });
  const eGood = recordRunnerOutcome("X2-LA03-S04-D06", true, { nowMs: t0, healthPath: hp });
  assert.equal(eBad.score, 0);
  assert.equal(eGood.score, 1);
  assert.deepEqual(getQuarantinedTimedRunners(t0 + 60_000, hp), ["X2-LA03-S04-D03"]);
  // After 8h overnight window expires, runner leaves quarantine automatically
  assert.deepEqual(getQuarantinedTimedRunners(t0 + 9 * 3600_000, hp), []);
  fs.rmSync(tmp, { recursive: true, force: true });
});
