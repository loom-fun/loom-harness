// E7: selfDiscovery workspace config mode (leads/scout/researchRounds off, E1-E5 on) & keptWinsPerGpuHour scorecard.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/discovery-e7.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { comparePipelineArms, effectivePipelineMode, scorePipelineArm } from "../lib/selfdiscovery.ts";

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test("selfDiscovery.enabled=true shuts off external leads, scout, and researchRounds while turning E1-E5 on", () => {
  const base = {
    leads: { tool: true, announce: true, perDelivery: 3 },
    scout: { model: "sonnet" },
    researchRounds: { enabled: true },
  };
  const leadFed = resolveConfig(base, { cwd: tmp("lf-") });
  const mLf = effectivePipelineMode(leadFed);
  assert.equal(mLf.mode, "lead-fed");
  assert.equal(mLf.externalLeadsOff, false);
  assert.equal(mLf.externalScoutOff, false);
  assert.equal(mLf.externalResearchRoundsOff, false);
  assert.equal(mLf.activeDiscovery.formulationFirst, false);

  const selfDisc = resolveConfig({ ...base, selfDiscovery: { enabled: true } as any }, { cwd: tmp("sd-") });
  const mSd = effectivePipelineMode(selfDisc);
  assert.equal(mSd.mode, "self-discovery");
  assert.equal(mSd.externalLeadsOff, true);
  assert.equal(mSd.externalScoutOff, true);
  assert.equal(mSd.externalResearchRoundsOff, true);
  assert.deepEqual(mSd.activeDiscovery, {
    formulationFirst: true,
    knobInvention: true,
    variantPool: true,
    principleCollapse: true,
    kSearch: true,
  });
});

test("scorePipelineArm & comparePipelineArms compute kept wins per GPU-hour cleanly", () => {
  const sd = scorePipelineArm("self-discovery", [
    { label: "t1", verdict: "better", box: "box-a", primaryDeltaPct: 1.4, stages: [{ name: "build", seconds: 60 }, { name: "perf", seconds: 900 }, { name: "gate", seconds: 900 }] },
    { label: "t2", verdict: "rejected", box: "box-a", stages: [{ name: "perf", seconds: 900 }] },
    { label: "t3", verdict: "better", box: "box-a", primaryDeltaPct: 2.1, stages: [{ name: "perf", seconds: 900 }] },
  ]);
  const lf = scorePipelineArm("lead-fed", [
    { label: "t10", verdict: "better", box: "box-a", primaryDeltaPct: 1.0, stages: [{ name: "perf", seconds: 1800 }, { name: "guards", seconds: 1800 }] },
    { label: "t11", verdict: "rejected", box: "box-a", stages: [{ name: "perf", seconds: 3600 }] },
  ]);
  assert.equal(sd.keptWins, 2);
  assert.equal(sd.gpuHours, 1);
  assert.equal(sd.keptWinsPerGpuHour, 2);
  assert.equal(lf.keptWins, 1);
  assert.equal(lf.gpuHours, 2);
  assert.equal(lf.keptWinsPerGpuHour, 0.5);
  const cmp = comparePipelineArms(sd, lf);
  assert.equal(cmp.winner, "self-discovery");
  assert.equal(cmp.deltaWinsPerGpuHour, 1.5);
});
