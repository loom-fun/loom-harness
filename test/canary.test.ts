// Prevention Part 3: Daily harness canary trials (lib/canary.ts).
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/canary.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { canaryDue, readCanary, runCanaries } from "../lib/canary.ts";
import { resolveConfig } from "../lib/config.ts";
import { readEvents } from "../lib/events.ts";
import { tmp } from "./helpers.ts";

test("runCanaries verifies no-op flagged, known +15% win kept, and known regression rejected, and persists canary.json", async () => {
  const hostWs = tmp("canary-host-");
  const hostCfg = resolveConfig({}, { cwd: hostWs });
  assert.equal(canaryDue(hostCfg.stateDir), true, "due before first run");

  const report = await runCanaries({ hostCfg });
  assert.equal(report.ok, true, JSON.stringify(report, null, 2));
  assert.deepEqual(report.cases.map((c) => [c.name, c.ok]), [
    ["no-op", true],
    ["known-win", true],
    ["known-regression", true],
  ]);
  assert.equal(readCanary(hostCfg.stateDir)?.ok, true);
  assert.equal(canaryDue(hostCfg.stateDir, 24, Date.parse(report.at) + 60_000), false, "not due 1 min later");
  assert.equal(canaryDue(hostCfg.stateDir, 24, Date.parse(report.at) + 25 * 3_600_000), true, "due after 24h");
  assert.equal(readEvents(hostCfg.stateDir).filter((e) => e.type === "infra").length, 0);
});

test("runCanaries emits an infra event when a canary fails (e.g. broken confirm rejects known win)", async () => {
  const hostWs = tmp("canary-fail-");
  const hostCfg = resolveConfig({}, { cwd: hostWs });
  let step = 0;
  const brokenExec = async () => {
    step++;
    if (step === 1) return { status: "baseline", summary: "baseline" };
    if (step === 2) return { status: "rejected", cause: "no-op", summary: "no-op" };
    if (step === 3) return { status: "rejected", cause: "confirm: unconfirmed", summary: "unconfirmed" };
    return { status: "rejected", summary: "worse" };
  };
  const report = await runCanaries({ hostCfg, execTrial: brokenExec });
  assert.equal(report.ok, false);
  assert.equal(report.cases.find((c) => c.name === "known-win")?.ok, false);
  const infra = readEvents(hostCfg.stateDir).filter((e) => e.type === "infra");
  assert.equal(infra.length, 1);
  assert.match(infra[0].text, /harness canary FAILED.*known-win/);
});
