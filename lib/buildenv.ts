/**
 * Build-environment hrx-loom version consistency check (Fix 3 — root cause of t185/t186).
 * Zero internal runtime dependencies so both loom-distro and loom-lite precheck stay lightweight.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";

/** Extract the Python interpreter executable invoked by a `commands.build` template, if any. */
export function buildPythonFromCommand(buildCmd: string | undefined, vars: { python?: string; venv?: string }): string | undefined {
  if (!buildCmd) return undefined;
  let filled = buildCmd;
  if (vars.python) filled = filled.replaceAll("{python}", vars.python);
  if (vars.venv) filled = filled.replaceAll("{venv}", vars.venv);
  const expandHome = (p: string) => (p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p);
  const firstSegment = filled.split(/&&|;/)[0].trim();
  const tokens = firstSegment.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  for (const raw of tokens) {
    const t = raw.replace(/^['"]|['"]$/g, "");
    if (!t || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || t === "env") continue;
    if (/(^|\/)python(\d+(?:\.\d+)?)?$/.test(t)) return expandHome(t);
    return undefined;
  }
  return undefined;
}

export type HrxLoomProbeResult = { ok: true; version: string } | { ok: false; error: string };

/** Query `importlib.metadata.version("hrx-loom")` inside a Python interpreter. */
export function pythonHrxLoomVersion(pythonBin: string): HrxLoomProbeResult {
  const r = spawnSync(pythonBin, ["-c", "import importlib.metadata as m; print(m.version('hrx-loom'))"], {
    encoding: "utf-8",
    timeout: 10_000,
  });
  if (r.error) return { ok: false, error: r.error.message };
  if (r.status === 0) {
    const v = (r.stdout ?? "").trim().split("\n").pop()?.trim();
    if (v) return { ok: true, version: v };
  }
  const err = (r.stderr || r.stdout || `exit ${r.status}`).trim();
  const short = err.includes("PackageNotFoundError") ? "PackageNotFoundError: hrx-loom not installed" : err.split("\n").slice(-2).join(" ");
  return { ok: false, error: short };
}

/**
 * Verify that the build Python sees the same `hrx-loom` version as the serving venv (`cfg.venv`).
 * Returns an error string on `PackageNotFoundError` or version mismatch (root cause of t185/t186), or `undefined` if ok/N/A.
 */
export function buildEnvSdkMismatch(
  cfg: Pick<LoomConfig, "venv" | "python" | "commands">,
  probe: (pythonBin: string) => HrxLoomProbeResult = pythonHrxLoomVersion,
  platform = process.platform,
): string | undefined {
  if (platform === "win32" || !cfg.venv || !cfg.commands.build) return undefined;
  const venvDir = cfg.venv.startsWith("~/") ? path.join(os.homedir(), cfg.venv.slice(2)) : cfg.venv;
  if (!fs.existsSync(venvDir)) return undefined;
  const buildPy = buildPythonFromCommand(cfg.commands.build, { python: cfg.python, venv: venvDir });
  if (!buildPy) return undefined;
  const venvPy = fs.existsSync(path.join(venvDir, "bin", "python"))
    ? path.join(venvDir, "bin", "python")
    : fs.existsSync(path.join(venvDir, "bin", "python3"))
      ? path.join(venvDir, "bin", "python3")
      : undefined;
  if (!venvPy) return undefined;
  const want = probe(venvPy);
  if (!want.ok) return `build-env check failed: serving venv python ${venvPy} cannot see hrx-loom (${want.error})`;
  const resolvedBuild = (() => { try { return fs.realpathSync(buildPy); } catch { return buildPy; } })();
  const resolvedVenv = (() => { try { return fs.realpathSync(venvPy); } catch { return venvPy; } })();
  if (resolvedBuild === resolvedVenv) return undefined;
  const got = probe(buildPy);
  if (!got.ok) {
    return `build-env check failed: build python ${buildPy} cannot see hrx-loom (${got.error}), while serving venv ${venvDir} has hrx-loom ${want.version} — install the matching hrx-loom ${want.version} wheel into ${buildPy} (e.g. pip install --no-deps <matching hrx-loom wheel>) so build scripts keep their own deps (numpy/gguf) while seeing the exact serving SDK version`;
  }
  if (got.version !== want.version) {
    return `build-env check failed: build python ${buildPy} has hrx-loom ${got.version}, but serving venv ${venvDir} has hrx-loom ${want.version}`;
  }
  return undefined;
}
