/**
 * Package GC protection for in-flight release / card / finish / worker jobs.
 *
 * Two complementary layers prevent `gcPackages()` from deleting a package while a release or card job is still
 * using it after a newer champion lands (the t240/t241 failure on 2026-12-02):
 *  1. Explicit pin files in `<stateDir>/pkg-pins/<owner>.json` (`pinPackage` / `unpinPackage`), auto-expiring when
 *     their recorded `pid` is no longer alive (or `expiresAt` passes).
 *  2. Automatic reference scan (`referencedPackageNames`) of running jobs in `<stateDir>/jobs/*.meta` and active GPU
 *     lock holders in `<stateDir>/gpu/<box>/holders/*.json` for any `pkgs/<name>` path or basename match.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface PackagePin {
  pkg: string;
  owner: string;
  pid?: number;
  since: string;
  expiresAt?: string;
}

const pinsDir = (stateDir: string) => path.join(stateDir, "pkg-pins");
const safe = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80);

function defaultAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

/** Pin a package directory (or basename) against GC until `unpinPackage` is called or `pid` exits. */
export function pinPackage(
  stateDir: string,
  pkgDirOrName: string,
  owner: string,
  opts: { pid?: number; ttlMs?: number; now?: () => number } = {},
): PackagePin {
  const dir = pinsDir(stateDir);
  fs.mkdirSync(dir, { recursive: true });
  const nowMs = (opts.now ?? Date.now)();
  const pin: PackagePin = {
    pkg: path.basename(pkgDirOrName),
    owner,
    ...(opts.pid !== undefined ? { pid: opts.pid } : { pid: process.pid }),
    since: new Date(nowMs).toISOString(),
    ...(opts.ttlMs !== undefined ? { expiresAt: new Date(nowMs + opts.ttlMs).toISOString() } : {}),
  };
  const file = path.join(dir, `${safe(owner)}.json`);
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(pin, null, 2) + "\n");
  fs.renameSync(tmp, file);
  return pin;
}

/** Remove an explicit package pin created by `pinPackage`. */
export function unpinPackage(stateDir: string, owner: string): void {
  fs.rmSync(path.join(pinsDir(stateDir), `${safe(owner)}.json`), { force: true });
}

/** Package basenames currently protected by live explicit pin files (auto-prunes dead-PID / expired pins). */
export function pinnedPackageNames(
  stateDir: string,
  opts: { alive?: (pid: number) => boolean; now?: () => number } = {},
): string[] {
  const dir = pinsDir(stateDir);
  if (!fs.existsSync(dir)) return [];
  const alive = opts.alive ?? defaultAlive;
  const nowMs = (opts.now ?? Date.now)();
  const out = new Set<string>();
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const p = path.join(dir, name);
    try {
      const pin = JSON.parse(fs.readFileSync(p, "utf-8")) as PackagePin;
      const deadPid = typeof pin.pid === "number" && !alive(pin.pid);
      const expired = typeof pin.expiresAt === "string" && Date.parse(pin.expiresAt) <= nowMs;
      if (deadPid || expired) {
        fs.rmSync(p, { force: true });
        continue;
      }
      if (pin.pkg) out.add(path.basename(pin.pkg));
    } catch {
      // ignore malformed pin
    }
  }
  return [...out];
}

const PKG_REF_RE = /\bpkgs\/([A-Za-z0-9_.-]+)\b/g;

/**
 * Scan active jobs (`<stateDir>/jobs/*.meta` without a corresponding `.exit` and with live PID) and active GPU lock
 * holders (`<stateDir>/gpu/<box>/holders/*.json` with live PID) for `pkgs/<name>` references so even unpinned
 * card/release jobs never lose their package to GC.
 */
export function referencedPackageNames(
  stateDir: string,
  opts: { alive?: (pid: number) => boolean } = {},
): string[] {
  const alive = opts.alive ?? defaultAlive;
  const out = new Set<string>();
  const scanText = (txt: string) => {
    for (const m of txt.matchAll(PKG_REF_RE)) {
      if (m[1]) out.add(m[1]);
    }
  };

  // 1. Running background jobs
  const jobsDir = path.join(stateDir, "jobs");
  if (fs.existsSync(jobsDir)) {
    for (const f of fs.readdirSync(jobsDir)) {
      if (!f.endsWith(".meta")) continue;
      const base = f.slice(0, -".meta".length);
      if (fs.existsSync(path.join(jobsDir, `${base}.exit`))) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(jobsDir, f), "utf-8")) as { pid?: number; cmd?: string };
        if (typeof meta.pid === "number" && !alive(meta.pid)) continue;
        if (typeof meta.cmd === "string") scanText(meta.cmd);
      } catch {
        // ignore
      }
    }
  }

  // 2. Active GPU lock holders
  const gpuDir = path.join(stateDir, "gpu");
  if (fs.existsSync(gpuDir)) {
    for (const gpu of fs.readdirSync(gpuDir)) {
      const holders = path.join(gpuDir, gpu, "holders");
      if (!fs.existsSync(holders)) continue;
      for (const f of fs.readdirSync(holders)) {
        if (!f.endsWith(".json")) continue;
        try {
          const h = JSON.parse(fs.readFileSync(path.join(holders, f), "utf-8")) as { pid?: number; purpose?: string };
          if (typeof h.pid === "number" && !alive(h.pid)) continue;
          if (typeof h.purpose === "string") scanText(h.purpose);
        } catch {
          // ignore
        }
      }
    }
  }

  return [...out];
}

/** Combined GC-protected package basenames from explicit pins and live job/holder references. */
export function protectedPackageNames(
  stateDir: string,
  opts: { alive?: (pid: number) => boolean; now?: () => number } = {},
): string[] {
  return [...new Set([...pinnedPackageNames(stateDir, opts), ...referencedPackageNames(stateDir, opts)])];
}
