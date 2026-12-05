/**
 * Does this machine's Loom toolchain match the configured venv? A local trial is compiled by the first loom-compile on
 * its PATH and served by $LOOM_VENV/bin/loom-serve (scripts/loom/loomserve.py). On 2026-11-25 the config said hrx-loom
 * 0.3 while both resolved to 0.2 installs, and local trials were recorded as 0.3 measurements.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { sdkVersion } from "./conditions.ts";
export { buildEnvSdkMismatch, buildPythonFromCommand, pythonHrxLoomVersion, type HrxLoomProbeResult } from "./buildenv.ts";

function onPath(name: string, PATH: string | undefined): string | undefined {
  for (const dir of (PATH ?? "").split(path.delimiter)) {
    const f = dir && path.join(dir, name);
    if (f && fs.existsSync(f)) return f;
  }
  return undefined;
}

/** The venv a tool's executable belongs to: <venv>/bin/<tool>, after following symlinks (pipx links ~/.local/bin). */
const venvOf = (exe: string) => path.dirname(path.dirname(fs.realpathSync(exe)));

/** Why the toolchain a local command would use is not the configured venv's hrx-loom, or undefined when it is. */
export function sdkMismatch(venv: string, env: Record<string, string | undefined>, platform = process.platform): string | undefined {
  // No venv at all: nothing configured to check against (lib/doctor.ts reports a missing venv).
  if (platform === "win32" || !fs.existsSync(venv)) return undefined;
  const want = sdkVersion(venv);
  if (!want) return `the configured venv ${venv} has no hrx-loom installed`;
  const bad: string[] = [];
  for (const tool of ["loom-compile", "loom-serve"]) {
    const exe = tool === "loom-serve" && env.LOOM_VENV ? path.join(env.LOOM_VENV, "bin", tool) : onPath(tool, env.PATH);
    if (!exe || !fs.existsSync(exe)) {
      bad.push(`${tool} was not found`);
      continue;
    }
    const got = sdkVersion(venvOf(exe));
    if (got !== want) bad.push(`${tool} resolves to ${exe} (hrx-loom ${got ?? "unknown"})`);
  }
  return bad.length ? `${bad.join("; ")}, but the configured venv ${venv} has hrx-loom ${want}` : undefined;
}

/** The SDK of a venv in card evidence's shape (scripts/loom/card_inputs.py sdk_identity): {venv}/loom-install.json,
 * else the hrx_loom dist-info version and pip's direct_url.json wheel sha256. Undefined without hrx_loom. */
export function sdkIdentity(venv: string): { hrx_loom: string; source: string | null; wheel_sha256: string | null; hrx_system_sha: string | null } | undefined {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(venv, "loom-install.json"), "utf-8"));
    return { hrx_loom: d.hrx_loom, source: d.source ?? null, wheel_sha256: d.wheel_sha256 ?? null, hrx_system_sha: d.hrx_system_sha ?? null };
  } catch {
    // no record: the dist-info below
  }
  const version = sdkVersion(venv);
  if (!version || version === "unknown") return undefined;
  let wheel: string | null = null;
  try {
    const lib = path.join(venv, "lib");
    for (const py of fs.readdirSync(lib)) {
      const p = path.join(lib, py, "site-packages", `hrx_loom-${version}.dist-info`, "direct_url.json");
      if (fs.existsSync(p)) wheel = JSON.parse(fs.readFileSync(p, "utf-8"))?.archive_info?.hashes?.sha256 ?? null;
    }
  } catch {
    // no lib dir
  }
  return { hrx_loom: version, source: null, wheel_sha256: wheel, hrx_system_sha: null };
}
