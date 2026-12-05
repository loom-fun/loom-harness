import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { localEnv, venvEnv } from "../lib/platform.ts";
import { sdkMismatch } from "../lib/sdkcheck.ts";

function fakeVenv(root: string, version: string, tools: string[]): string {
  fs.mkdirSync(path.join(root, "lib", "python3.12", "site-packages", `hrx_loom-${version}.dist-info`), { recursive: true });
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });
  for (const t of tools) fs.writeFileSync(path.join(root, "bin", t), "");
  return root;
}

test("venvEnv: LOOM_VENV and the venv's bin prepended to the inherited PATH at call time (no literal PATH in config)", () => {
  assert.deepEqual(venvEnv("/v", "linux", "/usr/bin:/bin"), { LOOM_VENV: "/v", PATH: "/v/bin:/usr/bin:/bin" });
  assert.deepEqual(venvEnv(undefined, "linux", "/usr/bin"), {});
  assert.equal(localEnv({ venv: "/v" }, "linux").LOOM_VENV, "/v");
});

test("sdkMismatch: loom-compile on PATH and $LOOM_VENV's loom-serve must be the configured venv's hrx-loom (local 0.2 vs config 0.3, 2026-11-25)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdk-"));
  const v03 = fakeVenv(path.join(dir, "venv03"), "0.3.0", ["loom-compile", "loom-serve"]);
  const pipx = fakeVenv(path.join(dir, "pipx"), "0.2.0", ["loom-compile", "loom-serve"]);
  const local = path.join(dir, "localbin");
  fs.mkdirSync(local);
  fs.symlinkSync(path.join(pipx, "bin", "loom-compile"), path.join(local, "loom-compile")); // ~/.local/bin -> pipx
  // As it was: the inherited PATH only (pipx 0.2 compile), no LOOM_VENV (loomserve.py's default ~/loom/.venv, 0.2).
  const before = sdkMismatch(v03, { PATH: local, LOOM_VENV: pipx });
  assert.match(before!, /loom-compile resolves to .*localbin\/loom-compile \(hrx-loom 0\.2\.0\); loom-serve resolves to .*pipx\/bin\/loom-serve \(hrx-loom 0\.2\.0\), but the configured venv .*venv03 has hrx-loom 0\.3\.0/);
  // With the harness's local env: the venv's bin first and LOOM_VENV set.
  assert.equal(sdkMismatch(v03, venvEnv(v03, "linux", local)), undefined);
  // A venv without its own loom-compile still falls through to PATH: caught.
  const bare = fakeVenv(path.join(dir, "bare03"), "0.3.0", ["loom-serve"]);
  assert.match(sdkMismatch(bare, venvEnv(bare, "linux", local))!, /loom-compile resolves to .*\(hrx-loom 0\.2\.0\)/);
  assert.equal(sdkMismatch(path.join(dir, "none"), { PATH: local }), undefined, "no venv configured: nothing to check");
});

test("applyVenvToProcess: LOOM_VENV set and the venv's bin first in PATH, idempotent across reloads", async () => {
  const { applyVenvToProcess } = await import("../lib/platform.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "venvp-"));
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };
  applyVenvToProcess(dir, env, "linux");
  applyVenvToProcess(dir, env, "linux");
  assert.equal(env.LOOM_VENV, dir);
  assert.equal(env.PATH, `${dir}/bin:/usr/bin:/bin`);
  applyVenvToProcess(path.join(dir, "missing"), env, "linux");
  assert.equal(env.PATH, `${dir}/bin:/usr/bin:/bin`, "a missing venv changes nothing");
});

test("buildEnvSdkMismatch fails loudly on PackageNotFoundError or hrx-loom version mismatch (t185/t186 root cause)", async () => {
  const { buildEnvSdkMismatch, buildPythonFromCommand } = await import("../lib/sdkcheck.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "build-sdk-"));
  const venv = path.join(root, "venv03");
  const tools = path.join(root, "tools");
  fs.mkdirSync(path.join(venv, "bin"), { recursive: true });
  fs.mkdirSync(path.join(tools, "bin"), { recursive: true });
  const venvPy = path.join(venv, "bin", "python");
  const toolsPy = path.join(tools, "bin", "python");
  fs.writeFileSync(venvPy, "");
  fs.writeFileSync(toolsPy, "");

  assert.equal(buildPythonFromCommand("FOO=1 {python} {src}/kit/build.py", { python: toolsPy, venv }), toolsPy);
  assert.equal(buildPythonFromCommand("{venv}/bin/python {src}/kit/build.py", { python: toolsPy, venv }), venvPy);
  assert.equal(buildPythonFromCommand("mkdir -p {pkg}", { python: toolsPy, venv }), undefined);

  // 1. Build python lacks hrx-loom (PackageNotFoundError) while serving venv has 0.3.0 -> FAIL loudly!
  const miss = buildEnvSdkMismatch(
    { venv, python: toolsPy, commands: { build: "{python} {src}/kit/build.py" } },
    (py) => (py === venvPy ? { ok: true, version: "0.3.0" } : { ok: false, error: "PackageNotFoundError: hrx-loom not installed" }),
    "linux",
  );
  assert.match(miss ?? "", /PackageNotFoundError.*serving venv.*0\.3\.0/);
  assert.match(miss ?? "", /install the matching hrx-loom 0\.3\.0 wheel/i);
  assert.doesNotMatch(miss ?? "", /point commands\.build at \{venv\}/);

  // 2. Build python has 0.2.0 while serving venv has 0.3.0 -> FAIL loudly!
  const diff = buildEnvSdkMismatch(
    { venv, python: toolsPy, commands: { build: "{python} {src}/kit/build.py" } },
    (py) => (py === venvPy ? { ok: true, version: "0.3.0" } : { ok: true, version: "0.2.0" }),
    "linux",
  );
  assert.match(diff ?? "", /0\.2\.0.*0\.3\.0/);

  // 3. Build python matches serving venv (both 0.3.0, or same {venv}/bin/python) -> PASS!
  assert.equal(
    buildEnvSdkMismatch(
      { venv, python: toolsPy, commands: { build: "{python} {src}/kit/build.py" } },
      () => ({ ok: true, version: "0.3.0" }),
      "linux",
    ),
    undefined,
  );
  assert.equal(
    buildEnvSdkMismatch(
      { venv, python: toolsPy, commands: { build: "{venv}/bin/python {src}/kit/build.py" } },
      () => ({ ok: true, version: "0.3.0" }),
      "linux",
    ),
    undefined,
  );
});
