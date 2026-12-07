/**
 * Result files as tables (loom_results; /tmp/costan/perf-review.md item 3). The qwen38dual lanes parsed their
 * benchmark JSON with 5,681 inline Python snippets, 25% of which failed (mostly a missing key or shell quoting), about
 * 31 h of generation. Here a result file is flattened to dotted keys (numbers, booleans and short strings), selected
 * with a regex, and several files are set side by side with the change against the first.
 */

export type Flat = Map<string, number | boolean | string>;

/** Leaves of a JSON value as dotted keys. Lists keep their first `maxItems` items; long strings are left out. */
export function flatten(v: unknown, maxItems = 4, maxStr = 40, prefix = "", out: Flat = new Map()): Flat {
  if (v === null || v === undefined) return out;
  if (Array.isArray(v)) {
    // A list of plain numbers is a sample: its length says enough next to the summary that usually goes with it.
    if (v.length && v.every((x) => typeof x === "number")) out.set(`${prefix}.length`, v.length);
    else v.slice(0, maxItems).forEach((x, i) => flatten(x, maxItems, maxStr, `${prefix}[${i}]`, out));
    return out;
  }
  if (typeof v === "object") {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) flatten(x, maxItems, maxStr, prefix ? `${prefix}.${k}` : k, out);
    return out;
  }
  if (typeof v === "number" || typeof v === "boolean") out.set(prefix, v);
  else if (typeof v === "string" && v.length <= maxStr) out.set(prefix, v);
  return out;
}

/** Keys dropped unless asked for: the machine snapshot, which is long and never the answer. */
const NOISE = /^meta\.(gpus_before|gpus_after|hostname|kernel|server_cmd)/;

const fmt = (x: number | boolean | string | undefined) => (x === undefined ? "-" : typeof x === "number" ? (Number.isInteger(x) ? String(x) : x.toFixed(Math.abs(x) >= 100 ? 1 : 3)) : String(x));

/**
 * The table: one row per key (matching `keys`, a regex, when given), one column per file, and with two or more files
 * the change of the last against the first in percent. At most `maxRows` rows; how many more there were is said.
 */
export function resultsTable(files: Array<{ name: string; data: unknown }>, o: { keys?: string; maxRows?: number } = {}): string {
  const flats = files.map((f) => flatten(f.data));
  const re = o.keys ? new RegExp(o.keys) : undefined;
  const keys = [...new Set(flats.flatMap((f) => [...f.keys()]))].filter((k) => (re ? re.test(k) : !NOISE.test(k)));
  const max = o.maxRows ?? 80;
  const head = ["key", ...files.map((f, i) => (files.length > 1 ? `[${i + 1}]` : f.name)), ...(files.length > 1 ? ["Δ% last vs [1]"] : [])];
  const rows = keys.slice(0, max).map((k) => {
    const vals = flats.map((f) => f.get(k));
    const a = vals[0];
    const b = vals.at(-1);
    const delta = files.length > 1 && typeof a === "number" && typeof b === "number" && a !== 0 ? `${(((b - a) / Math.abs(a)) * 100).toFixed(2)}%` : files.length > 1 ? "" : undefined;
    return [k, ...vals.map(fmt), ...(delta !== undefined ? [delta] : [])];
  });
  const legend = files.length > 1 ? files.map((f, i) => `[${i + 1}] ${f.name}`).join("\n") + "\n" : "";
  const more = keys.length > max ? `\n(${keys.length - max} more keys; narrow with keys, a regex)` : "";
  if (!keys.length) return `${legend}no keys${re ? ` match ${o.keys}` : ""}`;
  return `${legend}${[head, ...rows].map((r) => r.join(" | ")).join("\n")}${more}`;
}

/** The remote shell line that prints each file matching the globs, framed, capped at 2 MB each. */
export const remoteCat = (globs: string[]) =>
  `for f in ${globs.map((g) => g.replace(/[^\w./*?~[\]{},=+-]/g, "")).join(" ")}; do [ -f "$f" ] || continue; echo "@@FILE $f"; head -c 2000000 "$f"; echo; done`;

/** The files out of remoteCat's output. */
export function splitRemote(out: string): Array<{ name: string; text: string }> {
  return out
    .split(/^@@FILE /m)
    .filter((p) => p.trim())
    .map((p) => {
      const nl = p.indexOf("\n");
      return { name: p.slice(0, nl).trim(), text: p.slice(nl + 1) };
    });
}
