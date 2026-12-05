// Fix (2) / L6: tests for perf_longproxy.py flat-metric extraction, --check preflight, and focus=long/longprefill >64k visibility.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/longproxy.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { focusMeasureCfg } from "../lib/measure.ts";

const SCRIPT = path.resolve("scripts/loom/perf_longproxy.py");

test("perf_longproxy.py extract_flat_metrics emits decode & prefill >64k proxy metrics cleanly", () => {
  const py = `
import importlib.util, json
spec = importlib.util.spec_from_file_location("plp", ${JSON.stringify(SCRIPT)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
proxy = {"depths": {"128k": {"ink_flash2_far": {"tflops": 9.56}}, "512k": {"ink_split_q1": {"bw_gbps": 143.23}, "ink_flash2_far": {"tflops": 8.93}}}}
model = {"predictions": [
  {"depth_label": "128k", "draft_tps": 38.05, "d0_tps": 24.90, "c4_agg_tps": 35.4, "pf4k_chunk_tps": 589.9},
  {"depth_label": "512k", "draft_tps": 18.24, "d0_tps": 7.17, "c4_agg_tps": 7.3, "pf4k_chunk_tps": 163.4}
]}
print(json.dumps({"dec": m.extract_flat_metrics(proxy, model, "decode"), "pf": m.extract_flat_metrics(proxy, model, "prefill")}))
`;
  const out = JSON.parse(execFileSync("python3", ["-c", py], { encoding: "utf8" }).trim());
  assert.equal(out.dec.dec128k_proxy_tps, 38.05);
  assert.equal(out.dec.dec512k_proxy_tps, 18.24);
  assert.equal(out.dec.d0_512k_proxy_tps, 7.17);
  assert.equal(out.dec.c4_512k_proxy_tps, 7.3);
  assert.equal(out.dec.q1_512k_gbs, 143.23);
  assert.equal(out.pf.pf128k_proxy_tps, 589.9);
  assert.equal(out.pf.pf512k_proxy_tps, 163.4);
  assert.equal(out.pf.far_512k_tflops, 8.93);
});

test("perf_longproxy.py --check verifies required files and exits 0 without touching GPU", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "loom-lp-check-"));
  try {
    const pkg = path.join(tmp, "pkg");
    const lp = path.join(tmp, "prof", "neon_longproxy");
    const cal = path.join(lp, "data", "rig3");
    fs.mkdirSync(path.join(pkg, "program"), { recursive: true });
    fs.mkdirSync(cal, { recursive: true });
    fs.writeFileSync(path.join(pkg, "program", "llm.loom"), "// dummy\n");
    fs.writeFileSync(path.join(lp, "bench_longctx.py"), "");
    fs.writeFileSync(path.join(lp, "cost_model.py"), "");
    fs.writeFileSync(path.join(cal, "linux_rig3_e2e_cal_128k.json"), "{}");

    const out = execFileSync("python3", [SCRIPT, pkg, "--workspace", tmp, "--part", "decode", "--check"], { encoding: "utf8" });
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.check, "ok");
    assert.equal(parsed.part, "decode");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("focus=long and focus=longprefill expose >64k proxy primaries so pos>=65536 wins are visible", () => {
  const cfg = resolveConfig(
    {
      commands: { perf: "perf_decode.py {pkg}" },
      measure: {
        primary: ["dec_tps", "code_tps", "pf8k_tps"],
        focusPrimary: {
          long: ["dec32k_tps", "dec64k_tps", "dec128k_proxy_tps", "dec512k_proxy_tps", "d0_512k_proxy_tps"],
          longprefill: ["pf32k_tps", "pf64k_tps", "pf128k_proxy_tps", "pf512k_proxy_tps"],
        },
      },
    },
    { cwd: "/tmp/fake" },
  );
  const fLong = focusMeasureCfg(cfg, "long");
  assert.ok(fLong.measure.primary.includes("dec128k_proxy_tps"));
  assert.ok(fLong.measure.primary.includes("dec512k_proxy_tps"));
  assert.ok(fLong.measure.primary.includes("d0_512k_proxy_tps"));
  const fPf = focusMeasureCfg(cfg, "longprefill");
  assert.ok(fPf.measure.primary.includes("pf128k_proxy_tps"));
  assert.ok(fPf.measure.primary.includes("pf512k_proxy_tps"));
});

test("validate_proxy_results fails closed when ink_flash2_far fails (prevents t239/t248 bogus 2639.1 tok/s +1608%)", () => {
  const py = `
import importlib.util, json
spec = importlib.util.spec_from_file_location("plp", ${JSON.stringify(SCRIPT)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
bad_proxy = {"depths": {
  "128k": {"ink_flash2_far": {"ok": False, "dev_p50_us": None, "error": "signature mismatch"}},
  "512k": {"ink_flash2_far": {"ok": False, "dev_p50_us": 0}}
}}
good_proxy = {"depths": {
  "128k": {"ink_flash2_far": {"ok": True, "dev_p50_us": 673966.9}},
  "512k": {"ink_flash2_far": {"ok": True, "dev_p50_us": 2939279.9}}
}}
print(json.dumps({
  "bad": m.validate_proxy_results(bad_proxy, ["128k", "512k"], "prefill"),
  "good": m.validate_proxy_results(good_proxy, ["128k", "512k"], "prefill"),
}))
`;
  const out = JSON.parse(execFileSync("python3", ["-c", py], { encoding: "utf8" }).trim());
  assert.equal(out.bad.length, 2, "failed ink_flash2_far at 128k & 512k MUST be rejected");
  assert.match(out.bad[0], /128k:ink_flash2_far failed/);
  assert.equal(out.good.length, 0, "valid ok=True dev_p50_us>0 MUST pass");
});
