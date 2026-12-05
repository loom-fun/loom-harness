// The startup dry run of benchmark and guard inputs (lib/doctor.ts checkGuardInputs): every perf_decode.py command
// runs with --check against the champion's package. Fake runner; no Python, no GPU.
//
//   node --test test/doctor-inputs.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { checkGuardInputs } from "../lib/doctor.ts";
import { fakeRunner, tmp } from "./helpers.ts";

test("every perf_decode.py benchmark and guard is dry-run with --check against the champion; a missing input fails by name", async () => {
  const ws = tmp();
  const cfg = resolveConfig(
    {
      workspace: ws,
      commands: { perf: "{python} perf_decode.py {pkg} --part decode", perfFocus: { prefill: "{python} perf_decode.py {pkg} --part prefill" } },
      measure: { guards: [{ name: "long64k", command: "{python} perf_decode.py {pkg} --context 64000" }, { name: "other", command: "my_bench {pkg}" }] },
    },
    { cwd: ws },
  );
  const f = fakeRunner([
    [/--context 64000 --check/, () => ({ code: 1, stderr: "FileNotFoundError: doc_64000.txt" })],
    [/perf_decode\.py \/pkgs\/champ .* --check/, () => ({ stdout: '{"check": "ok"}' })],
  ]);
  const checks = await checkGuardInputs(cfg, f.run, "/pkgs/champ");
  assert.deepEqual(checks.map((c) => [c.name, c.level]), [["perf", "ok"], ["perfFocus.prefill", "ok"], ["guard long64k", "fail"]]);
  assert.match(checks[2].detail, /doc_64000/);
  assert.ok(f.calls.every((c) => c.args.join(" ").endsWith("--check")), "only dry runs");
  assert.deepEqual(await checkGuardInputs(cfg, f.run, undefined), [], "no champion yet: nothing to check against");
});
