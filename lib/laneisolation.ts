/**
 * Lane extension isolation: a harness lane loads the harness's extensions and only those of the user's global pi
 * packages that cannot stall or override it (lane.globalExtensions).
 *
 * The user's global pi setup (~/.pi/agent/settings.json "packages") is made for a person at the keyboard. Two of its
 * extensions sabotaged headless lanes: pi-distro's memory capture asks "Remember this (shared with Claude Code)?" in a
 * select dialog after a settled turn (23 freezes in 16 workspaces, 2026-12-01..10, each waiting for an overseer to
 * send keys), and pi-cached-compaction replaces the harness's compaction summary (120 incident events).
 *
 * pi's own mechanism does the filtering: a project package entry with `autoload: false` is a delta over the user's entry
 * for the same package (pi core/package-manager.js dedupePackages, applyPackageDeltaFilter; pi >= 1.5.0), so
 * `{"source": S, "autoload": false, "extensions": ["-extensions/memory.ts"]}` in the workspace's .pi/settings.json turns
 * off that one file and leaves the user's own filters for S as they are. The launcher merges only these entries into
 * the file and records which it wrote (ownedFile), so it never touches an entry it did not write.
 * "none" passes `-ne` instead (no discovered, configured or built-in extension; the harness is loaded with -e anyway).
 */

import * as os from "node:os";
import * as path from "node:path";

export type GlobalExtensions = "deny-interactive" | "all" | "none";

export interface LaneCfg {
  /** deny-interactive: the user's global extensions minus `deny` (plus `allow` taken back out of it); all: every one; none: -ne. */
  globalExtensions: GlobalExtensions;
  /** "PKG" (a whole package) or "PKG:path/in/package.ts"; PKG is the npm name or the local package's folder name. */
  deny: string[];
  /** Entries taken back out of `deny`; with "none", extension paths loaded with -e. */
  allow: string[];
}

/** Interactive or compaction-overriding global extensions a lane must not load (see the header). */
export const DEFAULT_LANE_DENY = ["pi-cached-compaction", "pi-distro:extensions/memory.ts"];

/** The lane section of loom-distro.json with its defaults; `deny` given replaces the default list (`allow` takes entries back). */
export function laneCfg(raw: Record<string, any> | undefined): LaneCfg {
  return {
    globalExtensions: ["deny-interactive", "all", "none"].includes(raw?.globalExtensions) ? raw!.globalExtensions : "deny-interactive",
    deny: Array.isArray(raw?.deny) ? raw!.deny.map(String) : [...DEFAULT_LANE_DENY],
    allow: Array.isArray(raw?.allow) ? raw!.allow.map(String) : [],
  };
}

const expandHome = (p: string, home: string) => (p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p);

/** A package entry's source string (settings entries are a string or {source, ...}). */
export const sourceOf = (p: unknown): string | undefined => (typeof p === "string" ? p : typeof (p as any)?.source === "string" ? (p as any).source : undefined);

/** The name a deny entry matches: an npm package's name, a git repository's or a local folder's last path part. */
export function packageName(source: string): string {
  if (source.startsWith("npm:")) {
    const spec = source.slice(4);
    const m = spec.match(/^(@?[^@]+(?:\/[^@]+)?)(?:@.*)?$/);
    return m ? m[1] : spec;
  }
  const s = source.replace(/^git:/, "").replace(/[#@][^/]*$/, "").replace(/\.git$/, "").replace(/\/+$/, "");
  return path.basename(s);
}

const isLocal = (source: string) => !/^(npm:|git:|https?:|ssh:|git@)/.test(source);

/**
 * The identity pi gives a package (npm name, git path, local absolute path), so a project entry is matched with the
 * user's entry the way pi matches them. A local source in the user's settings resolves from the agent directory.
 */
export function packageIdentity(source: string, baseDir: string, home = os.homedir()): string {
  if (source.startsWith("npm:")) return `npm:${packageName(source)}`;
  if (!isLocal(source)) return `git:${source.replace(/^git:/, "").replace(/^(https?:\/\/|ssh:\/\/|git@)/, "").replace(/[#@][^/]*$/, "").replace(/\.git$/, "")}`;
  return `local:${path.resolve(baseDir, expandHome(source, home))}`;
}

/** The deny entries in effect: `deny` minus `allow`. */
export function effectiveDeny(lane: LaneCfg): string[] {
  if (lane.globalExtensions !== "deny-interactive") return [];
  const allow = new Set(lane.allow);
  return [...new Set(lane.deny)].filter((d) => !allow.has(d));
}

/** "PKG" or "PKG:path/in/package.ts". */
const splitDeny = (d: string): { pkg: string; file?: string } => (d.includes(":") ? { pkg: d.slice(0, d.indexOf(":")), file: d.slice(d.indexOf(":") + 1) } : { pkg: d });

export interface DeltaEntry {
  source: string;
  autoload: false;
  extensions: string[];
}

/**
 * The project entries that switch off the denied extensions of the user's global packages: one autoload:false entry
 * per matching package, a whole package as "!**", single files as "-path". The source is written so pi resolves it
 * to the same package from the project's .pi directory (a local path absolute).
 */
export function denyEntries(globalSettings: Record<string, any> | undefined, lane: LaneCfg, agentDir: string, home = os.homedir()): DeltaEntry[] {
  const deny = effectiveDeny(lane);
  if (!deny.length) return [];
  const out: DeltaEntry[] = [];
  for (const p of (globalSettings?.packages ?? []) as unknown[]) {
    const src = sourceOf(p);
    if (!src) continue;
    const name = packageName(src);
    const hits = deny.map(splitDeny).filter((d) => d.pkg === name);
    if (!hits.length) continue;
    const whole = hits.some((d) => !d.file);
    const files = hits.filter((d) => d.file).map((d) => `-${d.file}`);
    out.push({ source: isLocal(src) ? path.resolve(agentDir, expandHome(src, home)) : src, autoload: false, extensions: whole ? ["!**"] : files });
  }
  return out;
}

export interface LaneSettingsResult {
  /** The project settings to write (unchanged when `changed` is false). */
  settings: Record<string, any>;
  /** The sources of the entries the harness owns in it now (record them for the next launch). */
  owned: string[];
  changed: boolean;
  /** Denied packages the project settings already name in an entry the harness did not write: left as they are. */
  skipped: string[];
}

/**
 * Merge the lane's deny entries into a workspace's project pi settings: entries written by an earlier launch (`owned`
 * sources, still autoload:false) are replaced or removed, entries anyone else wrote are never touched (a denied
 * package that already has one is reported in `skipped`), and every other key stays.
 */
export function laneSettings(globalSettings: Record<string, any> | undefined, existing: Record<string, any> | undefined, lane: LaneCfg, o: { agentDir: string; projectPiDir: string; owned?: string[]; home?: string }): LaneSettingsResult {
  const home = o.home ?? os.homedir();
  const out = structuredClone(existing ?? {});
  const before = JSON.stringify(out);
  const pkgs: unknown[] = Array.isArray(out.packages) ? out.packages : [];
  const id = (src: string) => packageIdentity(src, o.projectPiDir, home);
  const ownedIds = new Set((o.owned ?? []).map(id));
  const mine = (p: unknown) => {
    const s = sourceOf(p);
    return !!s && typeof p === "object" && (p as any).autoload === false && ownedIds.has(id(s));
  };
  const kept = pkgs.filter((p) => !mine(p));
  const taken = new Set(kept.map(sourceOf).filter((s): s is string => !!s).map(id));
  const skipped: string[] = [];
  const owned: string[] = [];
  for (const e of denyEntries(globalSettings, lane, o.agentDir, home)) {
    if (taken.has(id(e.source))) {
      skipped.push(e.source);
      continue;
    }
    kept.push(e);
    owned.push(e.source);
  }
  if (kept.length) out.packages = kept;
  else delete out.packages;
  return { settings: out, owned, changed: JSON.stringify(out) !== before, skipped };
}

/** Extra pi arguments for the lane: "none" disables every extension pi would discover, then loads the allowed paths. */
export function laneArgs(lane: LaneCfg, workspace: string, home = os.homedir()): string[] {
  if (lane.globalExtensions !== "none") return [];
  return ["-ne", ...lane.allow.flatMap((a) => ["-e", path.resolve(workspace, expandHome(a, home))])];
}

/** Global extensions known to break a lane, and why (the doctor's lane check). */
export const KNOWN_CONFLICTS: Array<{ entry: string; why: string }> = [
  { entry: "pi-cached-compaction", why: "a compaction extension: its summary replaces the harness's handoff" },
  { entry: "pi-distro:extensions/memory.ts", why: "an interactive dialog (\"Remember this?\") that waits for a key press in an unwatched pane" },
];

/** Whether a project entry's extension filter switches off `file` (undefined: the whole package). */
function filtersOff(entry: Record<string, any>, file: string | undefined): boolean {
  const ex: unknown = entry.extensions;
  if (!Array.isArray(ex)) return false;
  if (entry.autoload !== false && ex.length === 0) return true;
  if (ex.includes("!**") || ex.includes("!*")) return true;
  return !!file && (ex.includes(`-${file}`) || ex.includes(`!${file}`));
}

/**
 * The known conflicting global extensions a lane of this workspace would load after the launcher applied `lane`
 * (KNOWN_CONFLICTS): "all" or an `allow` entry, or a project entry someone else wrote that leaves it on.
 */
export function laneConflicts(globalSettings: Record<string, any> | undefined, project: Record<string, any> | undefined, lane: LaneCfg, o: { agentDir: string; projectPiDir: string; owned?: string[]; home?: string }): string[] {
  if (lane.globalExtensions === "none") return [];
  const home = o.home ?? os.homedir();
  const after = laneSettings(globalSettings, project, lane, o).settings;
  const projectPkgs = (Array.isArray(after.packages) ? after.packages : []) as unknown[];
  const out: string[] = [];
  for (const k of KNOWN_CONFLICTS) {
    const { pkg, file } = splitDeny(k.entry);
    const src = ((globalSettings?.packages ?? []) as unknown[]).map(sourceOf).find((s) => s && packageName(s) === pkg);
    if (!src) continue;
    const gid = packageIdentity(src, o.agentDir, home);
    const entry = projectPkgs.find((p) => {
      const s = sourceOf(p);
      return s && packageIdentity(s, o.projectPiDir, home) === gid;
    });
    if (entry && typeof entry === "object" && filtersOff(entry as Record<string, any>, file)) continue;
    out.push(`${k.entry} (${k.why})`);
  }
  return out;
}
