/**
 * The conditions a number was measured under, recorded with every session and
 * every trial so results are never compared across different SDKs, skills,
 * kernels or thermal states without saying so. Reads files only; touches no GPU.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Conditions } from "./ledger.ts";

// hrx-loom version, from the hrx_loom-X.Y.Z.dist-info directory in the venv's site-packages.
export function sdkVersion(venv: string): string | undefined {
  try {
    const lib = path.join(venv, "lib");
    // Linux: lib/pythonX.Y/site-packages; Windows: Lib/site-packages.
    const sites = [path.join(venv, "Lib", "site-packages"), ...(fs.existsSync(lib) ? fs.readdirSync(lib).map((py) => path.join(lib, py, "site-packages")) : [])];
    for (const sp of sites) {
      if (!fs.existsSync(sp)) continue;
      for (const d of fs.readdirSync(sp)) {
        const m = /^hrx[_-]loom-([\d.]+[\w.+-]*)\.dist-info$/i.exec(d);
        if (m) return m[1];
      }
    }
  } catch {
    // no venv
  }
  return undefined;
}

/** Content hash of a skills tree (paths and bytes of text files), so a changed skill shows up. */
export function treeHash(dir: string, maxFiles = 2000): string | undefined {
  const h = createHash("sha256");
  let n = 0;
  const walk = (d: string) => {
    let names: string[];
    try {
      names = fs.readdirSync(d).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (n >= maxFiles || name === "__pycache__" || name.startsWith(".")) continue;
      const p = path.join(d, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.size < 2_000_000) {
        h.update(path.relative(dir, p) + "\0");
        h.update(fs.readFileSync(p));
        n++;
      }
    }
  };
  walk(dir);
  return n ? h.digest("hex").slice(0, 12) : undefined;
}

export interface ConditionsInput {
  venv: string;
  skillsDir: string;
  rev?: string;
  tempC?: number;
}

export function gatherConditions(i: ConditionsInput): Conditions {
  return {
    sdk: sdkVersion(i.venv),
    skills: treeHash(i.skillsDir),
    rev: i.rev,
    tempC: i.tempC,
    host: os.hostname(),
    kernel: os.release(),
  };
}
