// The strict quality gate on one dev release, by hand (quality.numericGate; lib/numericgate.ts): against the exact build
// of its own tree and the current main, with its cost. Report only: it holds nothing and opens nothing (the automatic
// run before a main promotion is scripts/main-promote.mjs's). Each GPU block holds the GPU lock on its own.
//
//   node numeric-gate.mjs WORKSPACE [LABEL]     (default: the last dev release)
//   node numeric-gate.mjs WORKSPACE --trial tN  a trial held for the gate (quality.needsUser until "numericGate"): against
//                                               the exact build of its own tree and the champion; decides it (pass keeps,
//                                               fail rejects with this report, cannot keeps it held; lib/approval.ts)
const args = process.argv.slice(2);
const ti = args.indexOf("--trial");
const heldTrial = ti >= 0 ? args.splice(ti, 2)[1] : undefined;
const [ws, label] = args;
if (!ws || (ti >= 0 && !heldTrial)) {
  console.error("usage: numeric-gate.mjs WORKSPACE [LABEL | --trial tN]");
  process.exit(2);
}
const { loadConfig } = await import("../lib/config.ts");
const { Ledger } = await import("../lib/ledger.ts");
const { Git } = await import("../lib/git.ts");
const { defaultRunner } = await import("../lib/exec.ts");
const NG = await import("../lib/numericgate.ts");
const { acquire } = await import("../lib/gpulock.ts");
const cfg = loadConfig(ws);
const conf = cfg.quality.numericGate;
if (!conf?.enabled) {
  console.error("quality.numericGate is off");
  process.exit(2);
}
const ledger = new Ledger(cfg.ledgerPath);
const git = new Git(defaultRunner, cfg.workspace, cfg.source);
const lockFor = (who) =>
  cfg.gpuLocks.enabled
    ? async (purpose) => {
        const held = await acquire(cfg.stateDir, conf.gpu, { who, purpose, priority: "quality", timing: true, pid: process.pid }, { share: cfg.gpuLocks.share, maxWaitMin: cfg.gpuLocks.maxWaitMin, pollMs: 5000, onWait: (why) => console.log(`waiting for ${conf.gpu}: ${why}`) });
        return () => held.release();
      }
    : undefined;
const reportOf = (name, ref, r) => [`strict gate ${name}${ref ? ` (vs ${ref})` : ""}: ${r.status}`, ...r.tiers.map((t) => `  ${t.vs ? `${t.tier}/${t.vs}` : t.tier}: ${t.status}: ${t.detail}${(t.lines ?? []).map((l) => `\n    ${l}`).join("")}`), `cost: ${NG.costLine(r.cost)}`].join("\n");
if (heldTrial) {
  const { readState } = await import("../lib/state.ts");
  const { decideHeldByGate } = await import("../lib/approval.ts");
  const st = readState(cfg.stateDir);
  const p = st.pendingApproval?.[heldTrial];
  if (p?.kind !== "numeric-gate") {
    console.error(`${heldTrial} is not held for the strict numeric gate`);
    process.exit(2);
  }
  const env = ledger.query({ kind: "variant", label: heldTrial }).filter((x) => x.env).at(-1)?.env;
  const champ = st.champion?.label ? await NG.releaseOf(cfg, git, ledger, { label: st.champion.label, pkg: st.champion.pkg }, defaultRunner) : undefined;
  let report;
  let status;
  if (!env || !champ) {
    status = "cannot";
    report = `strict gate ${heldTrial}: cannot: ${!env ? "no env recorded for the trial" : "no champion commit or env to compare with"}`;
  } else {
    const cand = { label: heldTrial, commit: p.commit, env, ...(p.pkg ? { pkg: p.pkg } : {}) };
    const r = await NG.strictGate({ cfg, git, run: defaultRunner, gpu: lockFor(`strict gate ${heldTrial}`), log: (l) => console.log(`${new Date().toISOString().slice(11, 19)} ${l}`) }, cand, champ);
    status = r.status;
    report = reportOf(heldTrial, `champion ${champ.label}`, r);
  }
  console.log(report);
  const out = await decideHeldByGate({ cfg, git, ledger }, heldTrial, { status, report });
  console.log(out.text);
  process.exit(status === "pass" ? 0 : status === "cannot" ? 2 : 1);
}
const since = NG.devReleasesSinceMain(ledger);
const want = label ?? since.pending.at(-1)?.label ?? ledger.query({ kind: "task" }).filter((r) => r.label === "release-dev" && r.verdict === "PASS").at(-1)?.evidence;
if (!want) {
  console.error("no dev release to check");
  process.exit(2);
}
const row = ledger.query({ kind: "task" }).filter((r) => r.label === "release-dev" && r.verdict === "PASS" && r.evidence === want).at(-1);
const rel = await NG.releaseOf(cfg, git, ledger, { label: want, sha: row?.sha, pkg: row?.pkg }, defaultRunner);
if (!rel) {
  console.error(`no commit or env for ${want}`);
  process.exit(2);
}
const main = since.lastMain ? await NG.releaseOf(cfg, git, ledger, since.lastMain, defaultRunner) : undefined;
const gpu = lockFor(`strict gate ${want}`);
const r = await NG.strictGate({ cfg, git, run: defaultRunner, gpu, log: (l) => console.log(`${new Date().toISOString().slice(11, 19)} ${l}`) }, rel, main, undefined, undefined, { allTiers: true });
console.log(`strict gate ${want}${main ? ` (main ${main.label})` : ""}: ${r.status}`);
for (const t of r.tiers) console.log(`  ${t.vs ? `${t.tier}/${t.vs}` : t.tier}: ${t.status}: ${t.detail}${(t.lines ?? []).map((l) => `\n    ${l}`).join("")}`);
console.log(`cost: ${NG.costLine(r.cost)}`);
process.exit(r.status === "pass" ? 0 : 1);
