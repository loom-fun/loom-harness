// Tests for scoped measure.warm (rig3 warm A/A calibration decision):
//   - Warm enabled ONLY for pure 32k/64k long measurements (warmFocus: ["long32k"], warmGuards: ["long"])
//   - Short decode/prefill, c4/c8 (conc), heldout, undrafted-d0, AND longproxy (perf_longproxy.py) MUST stay COLD.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/warm-scoped.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveConfig, type GuardRegime } from "../lib/config.ts";
import { runGuards } from "../lib/guards.ts";
import { warmEnabledForGuard, warmEnabledForPerf } from "../lib/warm.ts";

test("scoped warm policy: pure 32k/64k long runs warm; short, c4/conc, heldout, d0, and longproxy ALL stay cold", () => {
  const cfg = resolveConfig(
    {
      measure: {
        warm: false,
        warmFocus: ["long32k"],
        warmGuards: ["long"],
      },
    },
    { cwd: "/tmp/fake" },
  );

  // Perf stage checks:
  assert.equal(warmEnabledForPerf(cfg, undefined, "perf_decode.py {pkg} --temperature 1 --seed 42"), false, "default short perf MUST stay cold");
  assert.equal(warmEnabledForPerf(cfg, "decode", "perf_decode.py {pkg} --part decode --temperature 1 --seed 42"), false, "decode focus MUST stay cold");
  assert.equal(warmEnabledForPerf(cfg, "prefill", "perf_decode.py {pkg} --part prefill --temperature 1 --seed 42"), false, "prefill focus MUST stay cold");
  assert.equal(warmEnabledForPerf(cfg, "conc", "perf_decode.py {pkg} --part c4,c8 --temperature 1 --seed 42"), false, "conc (c4/c8) focus MUST stay cold");
  assert.equal(warmEnabledForPerf(cfg, "longproxy", "perf_longproxy.py {pkg} --part decode --depths 128k,512k"), false, "longproxy MUST stay cold");
  assert.equal(
    warmEnabledForPerf(cfg, "long", "perf_longproxy.py {pkg} --part decode --depths 128k,512k --with-e2e 32000,64000"),
    false,
    "focus=long running perf_longproxy.py MUST stay cold (no warm resident servers alongside longproxy)",
  );
  assert.equal(
    warmEnabledForPerf(cfg, "long32k", "perf_decode.py {pkg} --context 32000,64000 --temperature 1 --seed 42"),
    true,
    "pure 32k/64k long32k focus SHOULD run warm",
  );

  // Even if warm: true globally, perf_longproxy.py MUST still stay cold!
  const cfgAllWarm = resolveConfig({ measure: { warm: true, warmGuards: ["long"] } }, { cwd: "/tmp/fake" });
  assert.equal(warmEnabledForPerf(cfgAllWarm, "longproxy", "perf_longproxy.py {pkg} --part decode"), false);

  // Guard stage checks:
  assert.equal(
    warmEnabledForGuard(cfg, { name: "long", command: "perf_decode.py {pkg} --context 32000,64000 --temperature 1 --seed 42" }),
    true,
    "guard 'long' (32k/64k) SHOULD run warm",
  );
  assert.equal(warmEnabledForGuard(cfg, { name: "c4", command: "perf_decode.py {pkg} --part c4 --temperature 1 --seed 42" }), false, "guard 'c4' MUST stay cold");
  assert.equal(warmEnabledForGuard(cfg, { name: "tripwire-greedy", command: "perf_decode.py {pkg}" }), false, "tripwire-greedy MUST stay cold");
  assert.equal(warmEnabledForGuard(cfg, { name: "primary", command: "perf_decode.py {pkg} --full --temperature 1 --seed 42" }), false, "primary guard MUST stay cold");
  assert.equal(warmEnabledForGuard(cfg, { name: "undrafted-d0", command: "perf_decode.py {pkg} --depth 0 --temperature 1" }), false, "undrafted-d0 MUST stay cold");
  assert.equal(warmEnabledForGuard(cfg, { name: "heldout", command: "perf_decode.py {pkg} --heldout x.json", blind: true }), false, "heldout MUST stay cold");
});

test("runGuards opens and closes warm pair ONLY for guard 'long', keeping c4 and short guards cold", async () => {
  const guards: GuardRegime[] = [
    { name: "c4", command: "perf_decode.py {pkg} --part c4 --temperature 1", marginPct: 2, pairs: 2, metrics: ["c4_tps"] },
    { name: "long", command: "perf_decode.py {pkg} --context 32000,64000 --temperature 1", marginPct: 2, pairs: 2, metrics: ["dec32k_tps"] },
    { name: "tripwire-greedy", command: "perf_decode.py {pkg}", marginPct: 3, pairs: 2, metrics: ["dec_tps"] },
  ];
  const cfg = resolveConfig(
    {
      measure: { warm: false, warmGuards: ["long"], guards, guardMaxPairs: 2, higherIsBetter: ["c4_tps", "dec32k_tps", "dec_tps"] },
    },
    { cwd: "/tmp/fake" },
  );

  const openedFor: string[] = [];
  const closedFor: string[] = [];
  const seenUrls: Array<{ cmd: string; url?: string }> = [];

  const res = await runGuards(
    {
      cfg,
      probe: { procs: async () => [], busy: () => [0], tempC: () => 50, exists: () => false },
      sleep: async () => {},
      runPerf: async () => ({ ok: false, detail: "unused" }),
      openWarm: async (g) => {
        openedFor.push(g.name);
        return {
          urls: { champ: "http://127.0.0.1:9001", trial: "http://127.0.0.1:9002" },
          close: async () => {
            closedFor.push(g.name);
          },
        };
      },
      runCommand: async (command, _pkg, _pair, envExtra) => {
        seenUrls.push({ cmd: command, url: envExtra?.LOOM_PERF_URL });
        if (command.includes("--part c4")) return { ok: true, metrics: { c4_tps: 112 } };
        if (command.includes("--context")) return { ok: true, metrics: { dec32k_tps: 55 } };
        return { ok: true, metrics: { dec_tps: 63 } };
      },
    },
    cfg,
    "/champ",
    "/trial",
  );

  assert.equal(res.every((r) => r.verdict === "ok"), true);
  assert.deepEqual(openedFor, ["long"], "openWarm MUST be called ONLY for guard 'long'");
  assert.deepEqual(closedFor, ["long"], "warm pair MUST be closed cleanly after guard 'long'");
  assert.equal(seenUrls.filter((x) => x.cmd.includes("--part c4")).every((x) => x.url === undefined), true, "c4 guard must run COLD");
  assert.equal(seenUrls.filter((x) => !x.cmd.includes("--part") && !x.cmd.includes("--context")).every((x) => x.url === undefined), true, "short guard must run COLD");
  assert.equal(seenUrls.filter((x) => x.cmd.includes("--context")).every((x) => typeof x.url === "string"), true, "long 32k/64k guard must receive LOOM_PERF_URL");
});
