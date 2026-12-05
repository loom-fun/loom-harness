// Job (B) Batch 1 (B2): AMD GEAK v4 BoxConfig.platform routing & warm interleaved confirm + outlier re-measure.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/kernelgen-b2.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { allowedBoxes, eligible, freshBoxStates } from "../lib/runnerfair.ts";

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test("AMD GEAK v4 platform routing excludes Windows boxes when trial.targetPlatform is linux", () => {
  const ws = tmp("plat-");
  const raw = {
    trial: { localTimed: false, targetPlatform: "linux" as const },
    boxes: [
      { name: "rig3", host: "h3", enabled: true, platform: "linux" as const },
      { name: "winbox1", host: "w1", enabled: true, platform: "windows" as const },
      { name: "rig2", host: "h2", enabled: false, platform: "linux" as const },
    ],
  };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
  const cfg = resolveConfig(raw, { cwd: ws });

  const st = freshBoxStates(cfg);
  assert.deepEqual(st.enabled, ["rig3"]);
  assert.ok(st.disabled.includes("winbox1"));
  assert.ok(st.disabled.includes("rig2"));

  assert.deepEqual(allowedBoxes(cfg, {}), ["rig3"]);
  assert.equal(eligible(cfg, {}, "rig3"), true);
  assert.equal(eligible(cfg, {}, "winbox1"), false);
  // Stale box preference for winbox1 falls back to rig3 rather than stranding.
  assert.deepEqual(allowedBoxes(cfg, { box: "winbox1" }), ["rig3"]);

  // Without targetPlatform set, both enabled boxes are eligible.
  const openWs = tmp("plat-open-");
  const openCfg = resolveConfig(
    {
      trial: { localTimed: false },
      boxes: [
        { name: "rig3", host: "h3", enabled: true, platform: "linux" },
        { name: "winbox1", host: "w1", enabled: true, platform: "windows" },
      ],
    },
    { cwd: openWs },
  );
  assert.deepEqual(freshBoxStates(openCfg).enabled, ["rig3", "winbox1"]);
});
