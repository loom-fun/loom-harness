// Read cached HAL profiles and named compile reports; never run a profile, compile, or server.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../lib/config.ts";
import { diffResources, findKey, parseCompileReport } from "../lib/kernels.ts";
import { Ledger } from "../lib/ledger.ts";
import { SCENARIOS } from "../lib/loomprofile.ts";
import { analyzeProfile, formatAnalysis, loadFamilies, mergeProfiles, parseHalStats, parseProfileMeta, readRoofline } from "../lib/profile.ts";

export const HELP = `usage: node scripts/profile-report.mjs WORKSPACE --trial tNN --scenario SCENARIO
       --depth default|N --box local|NAME [--kernel NAME]... [--json]

Reads only cached profile and compile-report files. All provenance selectors are required.
"default" means package-default depth; the effective depth is not recorded.
Legacy artifacts do not record their box or trial: ledger/cache linkage is not proof of either.
No implicit compile, profile, launch, SSH, or state change. Missing artifacts stay missing.
`;

const kernelName = (s) => typeof s === "string" && /^[A-Za-z_][\w.$-]*$/.test(s);

export function parseArgs(argv) {
  if (argv.includes("--help")) return { help: true };
  const [workspace, ...args] = argv;
  if (!workspace || workspace.startsWith("--")) throw new Error(HELP);
  const out = { workspace: path.resolve(workspace), kernels: [], json: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") {
      out.json = true;
      continue;
    }
    if (!["--trial", "--scenario", "--depth", "--box", "--kernel"].includes(a)) throw new Error(`unknown option ${a}`);
    const value = args[++i];
    if (value === undefined || value.startsWith("--")) throw new Error(`${a} needs a value`);
    const key = a.slice(2);
    if (key === "kernel") out.kernels.push(value);
    else {
      if (out[key] !== undefined) throw new Error(`${a} was specified twice`);
      out[key] = value;
    }
  }
  if (!/^t\d+$/.test(out.trial ?? "")) throw new Error("--trial must be a trial id such as t35");
  if (!SCENARIOS.includes(out.scenario)) throw new Error(`--scenario must be one of ${SCENARIOS.join(", ")}`);
  if (out.depth !== "default" && (!/^\d+$/.test(out.depth ?? "") || !Number.isSafeInteger(Number(out.depth)))) throw new Error("--depth must be default or a non-negative integer");
  if (!/^[\w-]{1,32}$/.test(out.box ?? "")) throw new Error("--box must be local or a box name");
  if (out.kernels.length > 8 || out.kernels.some((k) => !kernelName(k))) throw new Error("--kernel must be a kernel name (at most eight)");
  return { ...out, depth: out.depth === "default" ? null : Number(out.depth), kernels: [...new Set(out.kernels)] };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (e) {
    if (e.code === "ENOENT") return undefined;
    throw new Error(`cannot read cached JSON ${file}: ${e.message}`);
  }
}

export function profileReport(opts) {
  const cfg = loadConfig(opts.workspace);
  const rows = new Ledger(cfg.ledgerPath).query({ kind: "variant", label: opts.trial });
  const row = rows.filter((r) => (r.conditions?.box ?? "local") === opts.box).at(-1);
  if (!row) throw new Error(`No ledger record for ${opts.trial} on ${opts.box}${rows.length ? ` (recorded on ${[...new Set(rows.map((r) => r.conditions?.box ?? "local"))].join(", ")})` : ""}.`);
  const hash = row.conditions?.hash;
  if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) throw new Error(`${opts.trial} has no recorded package cache hash`);
  const key = `${hash.slice(0, 10)}.${opts.scenario}${opts.depth === null ? "" : `-d${opts.depth}`}`;
  const file = path.join(cfg.stateDir, "profiles", `${key}.json`);
  const cache = readJson(file);
  const warnings = ["Profile and compile-report artifacts do not record box/trial identity; ledger/package linkage does not verify their origin."];
  let profile = { file, status: "missing", box: null, trial: null };
  if (cache !== undefined) {
    if (!Array.isArray(cache.texts) || !cache.texts.length || cache.texts.some((s) => typeof s !== "string")) throw new Error(`invalid cached profile texts: ${file}`);
    const parsed = cache.texts.map((text, i) => {
      const p = parseHalStats(text);
      const meta = parseProfileMeta(text);
      if (!p || !Number.isFinite(p.totalMs) || p.kernels.some((k) => !Number.isFinite(k.totalMs) || !Number.isSafeInteger(k.count))) throw new Error(`invalid HAL statistics in cached run ${i + 1}`);
      if (!meta || !Object.hasOwn(meta, "depth")) throw new Error(`cached run ${i + 1} has no scenario/depth provenance`);
      if (meta.scenario !== opts.scenario || meta.depth !== opts.depth) throw new Error(`cached run ${i + 1} scenario/depth does not match ${opts.scenario}/${opts.depth ?? "default"}`);
      for (const k of ["requests", "prompt_tokens", "completion_tokens", "steps", "wall_ms"]) {
        if (!Number.isFinite(meta[k]) || meta[k] < 0) throw new Error(`invalid ${k} in cached run ${i + 1}`);
      }
      return { p, meta };
    });
    const meta = { scenario: opts.scenario, depth: opts.depth };
    for (const k of ["requests", "prompt_tokens", "completion_tokens", "steps", "wall_ms"]) meta[k] = parsed.reduce((sum, r) => sum + r.meta[k], 0) / parsed.length;
    const merged = mergeProfiles(parsed.map((r) => r.p));
    const analysis = analyzeProfile(merged, meta, { families: loadFamilies(cfg.profile.families, cfg.workspace), roofline: cfg.profile.roofline ? readRoofline(cfg.profile.roofline) : undefined, familyKinds: cfg.profile.familyKinds });
    const omittedFamilies = Math.max(0, analysis.families.length - 8);
    profile = { ...profile, status: "available", scenario: meta.scenario, depth: meta.depth, runs: parsed.length, analysis: { ...analysis, families: analysis.families.slice(0, 8) }, omittedFamilies };
    if (analysis.dropped) warnings.push(`${analysis.dropped} dispatch records dropped; timing totals undercount.`);
    if (opts.depth === null) warnings.push("Package-default depth selected; effective draft depth is unrecorded.");
  } else warnings.push(`No cached profile: ${file}`);

  const names = opts.kernels.length ? opts.kernels : (row.kernels ?? []).slice(0, 8);
  if (names.some((k) => !kernelName(k))) throw new Error("ledger contains an invalid kernel name");
  if (!opts.kernels.length && row.kernels?.length > 8) warnings.push(`${row.kernels.length - 8} more declared kernels omitted; select them with --kernel.`);
  const kernels = names.map((name) => {
    const file = path.join(cfg.stateDir, `report-${opts.trial}-${name}.json`);
    const report = readJson(file);
    if (report === undefined) return { name, file, status: "missing", box: null };
    const rows = report?.entries?.rows ?? findKey(report, "rows");
    const row = Array.isArray(rows) ? rows.find((r) => [r?.function, r?.source_function].some((n) => n === name || n === `@${name}`)) : undefined;
    if (!row) return { name, file, status: "unmatched", box: null };
    return { name, file, status: "available", box: null, resources: parseCompileReport(row) };
  });
  return {
    trial: { id: opts.trial, ledgerId: row.id, at: row.ts, box: opts.box, boxSource: row.conditions?.box === undefined ? "trial-runner local default" : "ledger", packageHash: hash },
    requested: { scenario: opts.scenario, depth: opts.depth, box: opts.box },
    profile,
    kernels,
    warnings,
  };
}

export function formatReport(r) {
  const out = [`${r.trial.id} (ledger ${r.trial.ledgerId}, trial box ${r.trial.box}); scenario ${r.requested.scenario}, depth ${r.requested.depth ?? "package-default"}`, `cached profile: ${r.profile.file}`];
  if (r.profile.status === "available") {
    out.push(formatAnalysis(r.profile.analysis));
    if (r.profile.omittedFamilies) out.push(`  ... ${r.profile.omittedFamilies} more families`);
  }
  if (r.kernels.length) out.push("compile reports (static; artifact box unrecorded):");
  for (const k of r.kernels) out.push(`  ${k.name}: ${k.status === "available" ? `${k.resources.sgpr === undefined ? "" : `SGPR ${k.resources.sgpr} `}${diffResources(undefined, k.resources) || "resource fields unrecorded"}` : `${k.status} (${k.file})`}`);
  out.push(...r.warnings.map((w) => `WARNING: ${w}`));
  return out.join("\n");
}

export function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(HELP);
    return 0;
  }
  const report = profileReport(opts);
  console.log(opts.json ? JSON.stringify(report) : formatReport(report));
  return report.profile.status === "available" && report.kernels.every((k) => k.status === "available") ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`profile-report: ${e.message}`);
    process.exitCode = 2;
  }
}
