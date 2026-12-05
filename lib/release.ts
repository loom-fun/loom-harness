/**
 * Publishing a champion, run by the user (or their session) with `loom-pi release dev|main`, never by the agent
 * (docs/supervision.md). The supervisor's flow on the Inkling run: the agent said READY-FOR-DEV-PUSH, the user's
 * session pushed to the dev branch, a separate tester gave a verdict, and main took the user's own approval.
 *
 * Here: only a champion that passed every loom_finish stage is published, with the command configured in
 * commands.release; main also needs --approved, which only a person should type.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { type LoomConfig, fillTemplate } from "./config.ts";
import { clearCorrections, droppedTrials, finishDirOf, hfMessage, plainSummaries, releaseChanges } from "./hfmessage.ts";
import { emitEvent } from "./events.ts";
import { type Runner, defaultRunner, tailText } from "./exec.ts";
import { Ledger } from "./ledger.ts";
import { localEnv, shell } from "./platform.ts";
import { readState } from "./state.ts";
import { releaseGateError } from "./promotion.ts";
import { finishedPrograms, programsSha } from "./autorelease.ts";

/** The gates' scratch files in a package (scripts/loom/hf_shadow.py GATE_FILES). */
export const GATE_FILES = /^model_(target|depth\d+|d\d+)\.json$/;

/**
 * Locate the main-promotion evidence file and dev SHA for `commands.release.main` (`{evidence}` and `{devsha}`):
 * prefers explicit `opts.evidence`/`opts.devSha`, else newest `release-dev` ledger SHA with an existing
 * `bench/main/<sha>/evidence.json`, else the most recently modified `bench/main/<40-hex>/evidence.json`.
 */
export function resolveMainEvidence(
  cfg: LoomConfig,
  ledger: Ledger,
  opts: { devSha?: string; evidence?: string } = {},
): { devsha: string; evidence: string } | undefined {
  const mainDir = path.join(cfg.workspace, "bench", "main");
  if (opts.evidence && opts.devSha) return { devsha: opts.devSha, evidence: opts.evidence };
  if (opts.devSha) {
    const p = path.join(mainDir, opts.devSha, "evidence.json");
    if (fs.existsSync(p)) return { devsha: opts.devSha, evidence: p };
  }
  const devRows = ledger.query({ kind: "task" }).filter((r) => r.label === "release-dev" && typeof (r as any).sha === "string");
  for (let i = devRows.length - 1; i >= 0; i--) {
    const sha = String((devRows[i] as any).sha);
    const p = path.join(mainDir, sha, "evidence.json");
    if (fs.existsSync(p)) return { devsha: sha, evidence: p };
  }
  if (!fs.existsSync(mainDir)) return undefined;
  const cands = fs
    .readdirSync(mainDir)
    .filter((d) => /^[0-9a-f]{40}$/.test(d))
    .map((d) => ({ sha: d, p: path.join(mainDir, d, "evidence.json") }))
    .filter((x) => fs.existsSync(x.p))
    .sort((a, b) => fs.statSync(b.p).mtimeMs - fs.statSync(a.p).mtimeMs);
  return cands[0] ? { devsha: cands[0].sha, evidence: cands[0].p } : undefined;
}

export async function release(cfg: LoomConfig, target: string | undefined, opts: { approved?: boolean; run?: Runner; label?: string; pkg?: string; devSha?: string; evidence?: string; programsOf?: (dir: string) => string | undefined } = {}): Promise<{ ok: boolean; text: string }> {
  if (target !== "dev" && target !== "main") return { ok: false, text: "usage: loom-pi release dev|main [--approved]" };
  const tpl = cfg.commands.release?.[target];
  if (!tpl) return { ok: false, text: `commands.release.${target} is not configured in loom-distro.json` };
  // --label/--pkg (autoRelease.releaseFinished): a finished earlier champion, not the current one: its package, the
  // commit the harness made when it was kept ("champion <label>: ..."), and the programs its finish recorded.
  let champ = readState(cfg.stateDir).champion;
  let recorded: string | undefined;
  if (opts.label) {
    if (target !== "dev") return { ok: false, text: "--label releases to dev only" };
    const pkgDir = path.join(cfg.stateDir, "pkgs", opts.pkg ?? "");
    if (!opts.pkg || !fs.existsSync(pkgDir)) return { ok: false, text: `package ${opts.pkg ?? "(none)"} of ${opts.label} is not in ${path.join(cfg.stateDir, "pkgs")}` };
    const log = await defaultRunner("git", ["log", "--format=%H", "-1", `--grep=^champion ${opts.label}:`], { cwd: cfg.workspace });
    const commit = log.stdout.trim();
    if (!commit) return { ok: false, text: `no "champion ${opts.label}:" commit in ${cfg.workspace}` };
    recorded = finishedPrograms(finishDirOf(cfg, opts.label, pkgDir));
    const actual = (opts.programsOf ?? ((d) => programsSha(cfg, d)))(pkgDir);
    if (!recorded || recorded !== actual) return { ok: false, text: `${opts.label}'s package ${opts.pkg} programs ${actual?.slice(0, 12) ?? "?"} differ from its finish's record ${recorded?.slice(0, 12) ?? "(none)"}` };
    champ = { label: opts.label, pkg: pkgDir, commit, hash: "", metrics: {}, ts: "" } as any;
  }
  if (!champ) return { ok: false, text: "no champion yet" };
  const provErr = !opts.label ? releaseGateError(cfg, readState(cfg.stateDir)) : undefined;
  if (provErr) return { ok: false, text: provErr };
  const ledger = new Ledger(cfg.ledgerPath);
  const finish = ledger.query({ kind: "task" }).filter((r) => r.label === "finish" && (!opts.label || r.evidence === opts.label)).at(-1);
  if (!finish || finish.verdict !== "PASS" || finish.evidence !== champ.label) {
    return { ok: false, text: `champion ${champ.label} has not passed loom_finish${finish ? ` (last finish: ${finish.verdict} on ${finish.evidence ?? "?"})` : ""}; run loom_finish first` };
  }
  // The finish must have run on the package being published (a champion rebuilt clean is another package).
  if (finish.pkg && champ.pkg && finish.pkg !== path.basename(champ.pkg)) {
    return { ok: false, text: `champion ${champ.label}'s finish ran on package ${finish.pkg}, not on ${path.basename(champ.pkg)} (the champion's package now); run loom_finish again` };
  }
  if (target === "main" && !opts.approved) return { ok: false, text: "main needs the user's approval: run it again with --approved (after the dev build was tested)" };
  const run = opts.run ?? defaultRunner;
  // A refusal after the finish check is a result (a release-<target> FAIL row), not a release that "ended without a
  // result" (t48, 11:48: the tick retried a refusal that could only repeat).
  const refused = (text: string) => {
    ledger.append({ kind: "task", label: `release-${target}`, verdict: "FAIL (refused)", evidence: champ!.label, text: text.slice(0, 500), ...(champ!.pkg ? { pkg: path.basename(champ!.pkg) } : {}) } as any);
    return { ok: false, text };
  };
  // releaseTree: a clean worktree at the champion's commit, with the prepared release inputs copied in ({tree}).
  let tree: string | undefined;
  if (cfg.releaseTree.enabled) {
    if (!champ.commit) return { ok: false, text: `champion ${champ.label} has no commit to release from` };
    tree = path.join(cfg.stateDir, "release", `${champ.label}-${Date.now().toString(36)}`, path.basename(cfg.workspace));
    fs.mkdirSync(path.dirname(tree), { recursive: true });
    const add = await defaultRunner("git", ["worktree", "add", "--detach", tree, champ.commit], { cwd: cfg.workspace });
    if (add.code !== 0) return { ok: false, text: `could not create a clean tree at ${champ.commit.slice(0, 12)}: ${tailText(add.stderr || add.stdout, 300)}` };
    const missing = cfg.releaseTree.copy.filter((rel) => !fs.existsSync(path.join(cfg.workspace, rel)));
    if (missing.length) {
      await removeTree(cfg.workspace, tree);
      return { ok: false, text: `release inputs missing in the workspace: ${missing.join(", ")} (run loom_finish first)` };
    }
    for (const rel of cfg.releaseTree.copy) {
      fs.mkdirSync(path.dirname(path.join(tree, rel)), { recursive: true });
      fs.cpSync(path.join(cfg.workspace, rel), path.join(tree, rel), { recursive: true, verbatimSymlinks: true });
    }
    // An earlier champion's release: the card copied must be its finish's (a later finish rewrites pub/).
    if (recorded) {
      const card = (opts.programsOf ?? ((d) => programsSha(cfg, d)))(path.join(tree, "pub"));
      if (card !== recorded) {
        await removeTree(cfg.workspace, tree);
        return refused(`the card in pub/ (programs ${card?.slice(0, 12) ?? "?"}) is not ${champ.label}'s finish's (${recorded.slice(0, 12)}): a later finish rewrote it`);
      }
    }
    // A release input the repo tracks (CREDITS.md) that differs from the champion's commit would leave the tree dirty,
    // and the push refuses a dirty tree (t103, 04:50): commit those inputs there, on top of the champion's commit,
    // under refs/loom-distro/release/<label> so the pushed provenance names a commit the repo keeps.
    const changed = (await defaultRunner("git", ["status", "--porcelain", "--", ...cfg.releaseTree.copy], { cwd: tree })).stdout
      .split("\n")
      .filter((l) => /^ ?M/.test(l))
      .map((l) => l.slice(3).trim());
    if (changed.length) {
      const id = ["-c", "user.name=loom-distro", "-c", "user.email=loom-distro@localhost"];
      await defaultRunner("git", ["add", "--", ...changed], { cwd: tree });
      const c = await defaultRunner("git", [...id, "commit", "-q", "-m", `release inputs for ${champ.label}: ${changed.join(", ")}`], { cwd: tree });
      if (c.code !== 0) {
        await removeTree(cfg.workspace, tree);
        return { ok: false, text: `could not commit the release inputs ${changed.join(", ")} in the release tree: ${tailText(c.stderr || c.stdout, 300)}` };
      }
      const head = (await defaultRunner("git", ["rev-parse", "HEAD"], { cwd: tree })).stdout.trim();
      await defaultRunner("git", ["update-ref", `refs/loom-distro/release/${champ.label}`, head], { cwd: cfg.workspace });
    }
  }
  // The gates' scratch files must not be published (spec_check.py writes them into the package it tests).
  if (cfg.releaseTree.refuseGateFiles !== false) {
    const card = path.join(tree ?? cfg.workspace, "pub");
    const scratch = fs.existsSync(card) ? fs.readdirSync(card).filter((f) => GATE_FILES.test(f)) : [];
    if (scratch.length) {
      if (tree) await removeTree(cfg.workspace, tree);
      return refused(`pub/ holds the gates' scratch files ${scratch.join(", ")} (spec_check.py writes them into the package it tests): they are not part of the card. Rebuild the card with hf_shadow.py --skip-gate-files in the finish's card step; if the remote dev branch has them, pass --remove for each to the push.`);
    }
  }
  if (recorded && !tree) {
    const card = (opts.programsOf ?? ((d) => programsSha(cfg, d)))(path.join(cfg.workspace, "pub"));
    if (card !== recorded) return refused(`the card in pub/ (programs ${card?.slice(0, 12) ?? "?"}) is not ${champ.label}'s finish's (${recorded.slice(0, 12)}): a later finish rewrote it`);
  }
  // {message}: the Hugging Face commit message (lib/hfmessage.ts), for hf_push_dev.py --message-file.
  const message = path.join(tree ? path.dirname(tree) : path.join(cfg.stateDir, "release"), `hf_commit-${champ.label}.md`);
  fs.mkdirSync(path.dirname(message), { recursive: true });
  let text: string;
  try {
    const labels = releaseChanges(ledger, champ.label, target, droppedTrials(cfg.workspace, champ.label)).changes.map((r) => r.label ?? "").filter(Boolean);
    const summaries = await plainSummaries(run, cfg, ledger, labels);
    text = hfMessage({ cfg, ledger, champion: champ.label, target, pubDir: path.join(cfg.workspace, "pub"), finishdir: finishDirOf(cfg, champ.label, champ.pkg), summaries });
  } catch (e) {
    text = `Release of champion ${champ.label}\n\n(the commit description could not be built: ${String(e).slice(0, 200)})\n`;
  }
  fs.writeFileSync(message, text);
  const mainEv = target === "main" ? resolveMainEvidence(cfg, ledger, opts) : undefined;
  if (target === "main" && (/\{evidence\}/.test(tpl) || /\{devsha\}/.test(tpl)) && !mainEv) {
    if (tree) await removeTree(cfg.workspace, tree);
    return refused(`no main promotion evidence found under ${path.join(cfg.workspace, "bench", "main", "<dev_sha>", "evidence.json")}`);
  }
  const vars: Record<string, string> = {
    pkg: champ.pkg ?? "",
    workspace: cfg.workspace,
    tree: tree ?? cfg.workspace,
    python: cfg.python,
    venv: cfg.venv,
    skills: cfg.skillsDir,
    label: champ.label,
    champion: champ.label,
    message,
    ...(mainEv ? { evidence: mainEv.evidence, devsha: mainEv.devsha } : {}),
  };
  let r: Awaited<ReturnType<Runner>>;
  try {
    const [prog, args] = shell(fillTemplate(tpl, vars));
    r = await run(prog, args, { cwd: tree ?? cfg.workspace, env: localEnv(cfg), timeoutMs: 3 * 3600_000 });
  } finally {
    if (tree) await removeTree(cfg.workspace, tree);
  }
  const ok = r.code === 0;
  // The published commit, from the push tool's last JSON line ({"commit": ...}), for devtest's job file.
  let sha: string | undefined;
  for (const line of r.stdout.trim().split("\n").reverse()) {
    try {
      const j = JSON.parse(line);
      if (typeof j?.commit === "string") {
        sha = j.commit;
        break;
      }
    } catch {
      // not JSON
    }
  }
  ledger.append({ kind: "task", label: `release-${target}`, verdict: ok ? "PASS" : `FAIL (exit ${r.code})`, evidence: champ.label, text: tailText(r.stdout + r.stderr, 500), ...(champ.pkg ? { pkg: path.basename(champ.pkg) } : {}), ...(sha ? { sha } : {}) });
  if (ok) emitEvent(cfg, "released", `champion ${champ.label} published to ${target}`, { champion: champ.label, target });
  // Its description carried the pending corrections (lib/hfmessage.ts): published, so done.
  if (ok) clearCorrections(cfg, target);
  return { ok, text: ok ? `released ${champ.label} to ${target}\n${tailText(r.stdout, 600)}` : `release to ${target} failed (exit ${r.code}): ${tailText(r.stderr || r.stdout, 600)}` };
}

/** Remove a release worktree (and its directory). */
async function removeTree(workspace: string, tree: string): Promise<void> {
  await defaultRunner("git", ["worktree", "remove", "--force", tree], { cwd: workspace }).catch(() => undefined);
  fs.rmSync(path.dirname(tree), { recursive: true, force: true });
  await defaultRunner("git", ["worktree", "prune"], { cwd: workspace }).catch(() => undefined);
}
