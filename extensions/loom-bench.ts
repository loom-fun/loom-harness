/**
 * The model-facing optimization tools: loom_try, loom_status, loom_revert,
 * loom_finish, and the /budget and /targets commands. Thin: the logic is in
 * lib/trial.ts and lib/status.ts, tested with fakes.
 */

import { formatRecipe, matchingRecipes } from "../lib/recipes.ts";
import * as path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { gatherConditions } from "../lib/conditions.ts";
import { HARNESS_ROOT, type LoomConfig, loadConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { systemProbe } from "../lib/gpu.ts";
import { applyVenvToProcess } from "../lib/platform.ts";
import { Ledger } from "../lib/ledger.ts";
import { JobStore } from "../lib/jobs.ts";
import { formatLead, leadStates, recordLead } from "../lib/leads.ts";
import { readOwned } from "../lib/owned.ts";
import { acquireGpu } from "../lib/memshare.ts";
import { getLastPayload, getTrace } from "../lib/shared.ts";
import { budgetLeftMin, readState, updateState } from "../lib/state.ts";
import { FINISH_JOB, budgetReminder, formatStatus, liveActivity, loomFinish, revert, statusFingerprint } from "../lib/status.ts";
import { liveInFlight, takeResults } from "../lib/queue.ts";
import { startRunners, startSubmitRunner } from "../lib/pause.ts";
import { hasRecipes, recipesOfKind } from "../lib/recipe.ts";
import { profileRecipe, startProfileJob } from "../lib/recipeprofile.ts";
import { startReleaseJob } from "../lib/releaserecipe.ts";
import { foldedMail } from "../lib/submitmail.ts";
import { stageLines } from "../lib/stages.ts";
import { loomProfile } from "../lib/loomprofile.ts";
import { championCheckDue } from "../lib/championcheck.ts";
import { loomReport } from "../lib/loomreport.ts";
import { loomMicrobench } from "../lib/microbench.ts";
import { championLines, showTrial } from "../lib/trialshow.ts";
import { formatCandidates, formatSources, leadLocked, rankCandidates, sourceStats } from "../lib/creativity.ts";
import { closedDoorsForQueueItem } from "../lib/closeddoors.ts";
import { formatQueueDepth, queueDepthPerGpu } from "../lib/fleetrunner.ts";
import { formatSiblingLedger, siblingKeepsSince } from "../lib/siblings.ts";
import { formatQueue, items } from "../lib/workqueue.ts";
import { asyncMode, submitRecipe, submitShootout, submitTrial } from "../lib/submit.ts";
import { PRINCIPLES, checkCandidate, loomTry } from "../lib/trial.ts";
import { StringEnum } from "@earendil-works/pi-ai";
import { withFeature } from "../lib/features.ts";
import { checkEvidence } from "../lib/evidence.ts";
import { askResearch } from "../lib/researchround.ts";

const text = (t: string, details: unknown = {}) => ({ content: [{ type: "text" as const, text: t }], details });

export default function (piBase: ExtensionAPI) {
  const pi = withFeature("bench", piBase);
  let cfg: LoomConfig;
  let statusCache: { fp: string; at: number; text: string } | undefined;
  let ledger: Ledger;
  let git: Git;
  const sent = new Set<number>();
  let poll: NodeJS.Timeout | undefined;
  const owned = () => ({
    pids: new Set(readOwned(cfg.stateDir).map((o) => o.pid)),
    roots: new Set(new JobStore(path.join(cfg.stateDir, "jobs")).list().filter((j) => j.state === "running").map((j) => j.pid)),
  });

  pi.on("session_start", async (_e, ctx) => {
    cfg = loadConfig(ctx.cwd);
    ledger = new Ledger(cfg.ledgerPath);
    // The agent's own builds, microbenchmarks and profiles use the SDK its trials use (lib/platform.ts localEnv).
    applyVenvToProcess(cfg.venv);
    // Tools whose feature is off cost no context: the lead pool (leads.tool, retired by research rounds) and the
    // research question tool (researchRounds.enabled).
    const hide = [...(cfg.leads.tool ? [] : ["loom_lead"]), ...(cfg.researchRounds.enabled ? [] : ["loom_ask_research"]), ...(recipesOfKind(cfg, "bench").length ? [] : ["loom_submit"]), ...(recipesOfKind(cfg, "shootout").length ? [] : ["loom_shootout"]), ...(recipesOfKind(cfg, "release").length ? [] : ["loom_release"])];
    const active = (pi as any).getActiveTools?.() as string[] | undefined;
    if (active && hide.some((n) => active.includes(n))) (pi as any).setActiveTools(active.filter((n) => !hide.includes(n)));
    git = new Git(defaultRunner, cfg.workspace, cfg.source);
    sent.clear();
    clearInterval(poll);
    poll = setInterval(() => {
      for (const r of takeResults(cfg.stateDir)) {
        // A recipe verdict carries the mail that arrived while it ran (lib/submitmail.ts): one wake, not one per mail.
        const mail = foldedMail(cfg, r.trial);
        pi.sendMessage({ customType: "loom-trial", content: `Result of ${r.trial}:\n${r.report.summary}${mail ? `\n\n${mail}` : ""}`, display: true }, { deliverAs: cfg.trial.deliverAs, triggerTurn: true });
      }
    }, 3000);
    poll.unref();
    // The gate on the champion itself at session start, when due and nothing measures (quality.championCheck).
    const helper = !!(process.env.PI_SUBAGENT_DEPTH || process.env.PI_SUBAGENT_NAME);
    if (!helper && championCheckDue(cfg) && !liveInFlight(cfg.stateDir).length && !readState(cfg.stateDir).measuring) {
      try {
        new JobStore(path.join(cfg.stateDir, "jobs")).start({ name: "loom-champion-check", cmd: `node --disable-warning=ExperimentalWarning "${HARNESS_ROOT}/scripts/champion-check.mjs" "${cfg.workspace}"`, cwd: cfg.workspace });
      } catch {
        // one is already running
      }
    }
    try {
      if (await git.isRepo()) {
        await git.excludeLocally(".loom-distro");
        await git.excludePatterns(cfg.sourceIgnore);
      }
    } catch {
      // not a repo yet: loom_try will say so
    }
  });

  pi.registerTool({
    name: "loom_try",
    label: "Loom try",
    description:
      "Test the current working-tree change. The harness freezes the source as it is now, builds it, checks kernel resources, runs unit tests, measures it against the champion (interleaved, from a cool start, more rounds only when the result is unclear), runs the correctness gate if it could win, and keeps it as the new champion or rejects it with a one-line cause. Usually it returns at once and the result arrives later as a message: keep working on the next change meanwhile (it will not affect the trial). You never need package paths, ports, baselines or gate levels.",
    parameters: Type.Object({
      lever: Type.String({ description: "Short name of what you are trying, e.g. 'moe tile 128'" }),
      hypothesis: Type.Optional(Type.String({ description: "What you expect and why (one sentence)" })),
      principle: Type.Optional(StringEnum(PRINCIPLES, { description: "What kind of idea this is. Used to notice when the search keeps trying the same kind." })),
      mechanism: Type.Optional(Type.String({ description: "The causal reason it should be faster, in hardware terms (bytes moved, launches, occupancy, stalls)" })),
      env: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()]), { description: "Env knobs for the build, merged onto the champion's env: give only what this trial changes, e.g. {MOE_TILE: '128'}. null removes a champion knob, e.g. {DSPARK_DW_TAU: null}" })),
      kernels: Type.Optional(Type.Array(Type.String(), { description: "The kernels this change means to affect: resource-checked (VGPR/LDS/spills) before benchmarking, and any other kernel that moves in the profile is flagged as a side effect" })),
      lead: Type.Optional(Type.String({ description: "Id of the lead this tries, if any (credits its authors with the result)" })),
      idea: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())], { description: "The id of your own idea this tries (from loom_note kind idea), or a list when you stack several small exact changes in one trial; each is tracked and credited" })),
      focus: Type.Optional(Type.String({ description: "What the lever targets, so the trial measures that: decode, prefill or all (the keys of commands.perfFocus). Guards check everything else before a win is kept" })),
      box: Type.Optional(Type.String({ description: "Measure on this machine: local or a box name (config boxes). Leave it out to let the harness place it; a focus listed in trial.focusBoxes runs only on its boxes" })),
      spread: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("off"), Type.Number()], { description: "trial.spread: let this trial's guards also run on idle machines (auto, the default), keep them all on its own machine (off, e.g. to keep a box free for your microbenchmarks), or cap the machines it uses (a number)" })),
      summary: Type.Optional(Type.String({ description: "One plain sentence for the release notes: what the change does and why it is faster or more exact, for readers who are not GPU experts (no kernel or variable names)" })),
      credits: Type.Optional(Type.Array(Type.Object({ url: Type.String(), author: Type.Optional(Type.String()), ref: Type.Optional(Type.String()), license: Type.Optional(Type.String()), date: Type.Optional(Type.String()) }), { description: "Whose work the idea came from (a PR, paper, repo, engine): it is recorded, goes into the champion commit as 'Technique from ...' and into CREDITS.md. Give it whenever the change borrows an idea from someone else" })),
      fix: Type.Optional(Type.Boolean({ description: "true when this fixes a broken champion (it fails the gate or serving scenarios) rather than speeding it up: kept if the champion fails them now, this passes, and it is not slower beyond noise" })),
      perfExemptReason: Type.Optional(Type.String({ description: "Only with fix: true, and rarely: why this correctness fix may be kept even if slower than the champion. The checks and perf still run; a slower fix is never kept automatically but waits for the user's approval" })),
      predict: Type.Optional(
        Type.Array(
          Type.Object({
            probe: Type.String({ description: "A measured metric (dec_acc, code_acc, dec_tps, pf8k_tps), dispatches (per step), family:<profile family> or kernel:<kernel name> (ms per step)" }),
            expect: StringEnum(["up", "down", "same"] as const),
            pct: Type.Optional(Type.Number({ description: "Expected size of the move, percent" })),
          }),
          { description: "What your mechanism should move, and which way. The verdict opens with whether it did: did not engage, mechanism confirmed or falsified. Declare it for every trial" },
        ),
      ),
      dispatched: Type.Optional(Type.Array(Type.String(), { description: "Kernels that must run if the change engaged (new or renamed kernels): the verdict says 'did not engage' if one never dispatched" })),
      profile: Type.Optional(Type.Boolean({ description: "Profile this trial even if it is not kept (keeps are always profiled, as are trials whose predict reads the profile)" })),
      artifact: Type.Optional(Type.String({ description: "The results file that backs a quality number in hypothesis or mechanism (KL, TV, n/N identical, bit-identical, lossless): required for such a claim; its hash is recorded with the trial" })),
      exact: Type.Optional(Type.Boolean({ description: "true when the change keeps the output bit-identical. Exact changes too small to measure alone are parked on the stack and measured together once they add up, instead of being refused or thrown away as noise" })),
      minContextPos: Type.Optional(Type.Number({ description: "Minimum context position where a context-gated exact change activates (e.g. 65536): skips short guards only when every kernel the short workload dispatches is byte-identical to the champion" })),
    }),
    async execute(_id, p: any, signal) {
      if (p.lead && !leadStates(cfg.stateDir).has(p.lead)) return text(`Unknown lead ${p.lead}: see loom_lead for the ids. Nothing was started.`, { status: "refused" });
      // A quality number in the hypothesis needs its artifact (quality.evidence); a named artifact is hashed either way.
      let artifact: { path: string; sha256: string; bytes: number } | undefined;
      if (cfg.quality.evidence || p.artifact) {
        const ev = checkEvidence(cfg.workspace, `${p.hypothesis ?? ""} ${p.mechanism ?? ""}`, p.artifact);
        if (!ev.ok && cfg.quality.evidence) return text(`Not started: ${ev.why}.`, { status: "refused" });
        if (ev.ok) artifact = ev.artifact;
      }
      const trace = getTrace();
      const mode = asyncMode(cfg);
      if (mode.async) {
        const jobs = new JobStore(path.join(cfg.stateDir, "jobs"));
        const sub = await submitTrial(
          {
            cfg,
            ledger,
            git,
            probe: systemProbe(cfg, defaultRunner),
            owned,
            startRunner: () => startRunners(cfg, jobs),
          },
          { lever: p.lever, hypothesis: p.hypothesis, principle: p.principle, mechanism: p.mechanism, env: p.env, kernels: p.kernels, lead: p.lead, fix: p.fix, perfExemptReason: p.perfExemptReason, focus: p.focus, box: p.box, spread: p.spread, summary: p.summary, credits: p.credits, idea: p.idea, predict: p.predict, dispatched: p.dispatched, exact: p.exact, minContextPos: p.minContextPos, profile: p.profile, ...(artifact ? { artifact } : {}) },
        );
        trace?.emit("submit", { kind: sub.kind, trial: sub.trial, lever: p.lever });
        return text(sub.text, { status: sub.kind, trial: sub.trial });
      }
      const r = await loomTry(
        {
          cfg,
          run: defaultRunner,
          ledger,
          git,
          probe: systemProbe(cfg, defaultRunner),
          trace,
          conditions: () => gatherConditions({ venv: cfg.venv, skillsDir: cfg.skillsDir }),
          gpu: {
            acquire: (need: number | undefined) =>
              acquireGpu({ cfg, run: defaultRunner, probe: systemProbe(cfg, defaultRunner), sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)), trace, lastPayload: getLastPayload }, need),
          },
          owned,
        },
        { lever: p.lever, hypothesis: p.hypothesis, principle: p.principle, mechanism: p.mechanism, env: p.env, kernels: p.kernels, lead: p.lead, fix: p.fix, perfExemptReason: p.perfExemptReason, focus: p.focus, box: p.box, spread: p.spread, summary: p.summary, credits: p.credits, idea: p.idea, predict: p.predict, dispatched: p.dispatched, exact: p.exact, minContextPos: p.minContextPos, profile: p.profile, ...(artifact ? { artifact } : {}) },
      );
      return text(r.summary, { status: r.status, trial: r.trial });
    },
  });

  pi.registerTool({
    name: "loom_submit",
    label: "Loom submit",
    description:
      "Submit a candidate to the project's recipe (loom-distro.json submit.recipes; docs/submit.md) and keep working: the harness stages it, builds it, screens it, benches it in pairs against the champion with looks, runs the gates when the bench says keep, decides, records the lever and the closed door or the new champion. You are woken only with the verdict (kept, rejected, inconclusive with per-metric deltas and CIs), a failure of your change (compile, runtime, test, with the relevant log lines) or 'unmeasured' after the harness's own retries; busy boxes, dropped connections and the champion failing too are retried without you. Queue the next candidate while one runs (2-3 queued keeps the machine busy). Use job_start only for work no recipe covers.",
    parameters: Type.Object({
      lever: Type.String({ description: "Short name of what you are trying, as in a lever note" }),
      hypothesis: Type.String({ description: "What you expect and why (one sentence)" }),
      family: Type.String({ description: "The lever's family (the kernel, subsystem or idea class), for closed doors and the streak and family rules" }),
      commit: Type.Optional(Type.String({ description: "The commit to measure; default: the work tree as it is now (snapshotted, your tree is untouched)" })),
      recipe: Type.Optional(Type.String({ description: "A key of submit.recipes (default: default)" })),
      env: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()]), { description: "Env knobs for the candidate arm, merged onto the champion's: only what this candidate changes (null removes one)" })),
      pairs: Type.Optional(Type.Number({ description: "The most bench pairs to run (default: the recipe's looks)" })),
      primary: Type.Optional(Type.Array(Type.String(), { description: "The metrics this lever targets, judged instead of the recipe's primary ones (e.g. the prefill rows for a prefill lever); names from the recipe's bench metrics" })),
      notes: Type.Optional(Type.String({ description: "Anything to keep with the result" })),
    }),
    async execute(_id, p: any) {
      if (!hasRecipes(cfg)) return text("loom_submit needs a recipe in loom-distro.json (submit.recipes; docs/submit.md). Nothing was queued.", { status: "refused" });
      const jobs = new JobStore(path.join(cfg.stateDir, "jobs"));
      const sub = await submitRecipe(
        { cfg, ledger, git: new Git(defaultRunner, cfg.submit.repo, cfg.source), run: defaultRunner, startRunner: () => startSubmitRunner(cfg, jobs) },
        { lever: p.lever, hypothesis: p.hypothesis, family: p.family, recipe: p.recipe ?? "default", env: p.env, ...(p.pairs ? { pairs: Math.max(3, Math.round(p.pairs)) } : {}), ...(p.primary?.length ? { primary: p.primary } : {}), ...(p.notes ? { notes: p.notes } : {}) },
        p.commit,
      );
      getTrace()?.emit("submit", { kind: sub.kind, trial: sub.trial, lever: p.lever, recipe: p.recipe ?? "default" });
      return text(sub.text, { status: sub.kind, trial: sub.trial });
    },
  });

  pi.registerTool({
    name: "loom_shootout",
    label: "Loom shootout",
    description:
      "Measure several variants of one idea (commits, env knob sets, or both) against the champion in ONE locked microbench run (a shootout recipe in submit.recipes; docs/submit.md), and get them ranked: per variant the primary deltas with CIs and leads / open / flat / rejected. It never keeps anything: you pick what deserves a full measurement and loom_submit it. Variants clearly worse than the champion get a closed door. Use it instead of writing a sweep script; the ranking arrives as a message, do not poll.",
    parameters: Type.Object({
      lever: Type.String({ description: "The idea the variants explore" }),
      hypothesis: Type.String({ description: "What you expect and why (one sentence)" }),
      family: Type.String({ description: "The lever's family, for closed doors" }),
      variants: Type.Array(
        Type.Object({
          name: Type.Optional(Type.String({ description: "Short name (letters, digits, . _ -); default v1, v2, ..." })),
          commit: Type.Optional(Type.String({ description: "A commit, or \"champion\"; default: the work tree as it is now (snapshotted)" })),
          env: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()]), { description: "Env knobs for this variant, on top of the champion's" })),
        }),
        { description: "The variants (at most the recipe's maxVariants, default 6)" },
      ),
      recipe: Type.Optional(Type.String({ description: "A shootout recipe of submit.recipes (default: the first one)" })),
    }),
    async execute(_id, p: any) {
      const names = recipesOfKind(cfg, "shootout");
      if (!names.length) return text("loom_shootout needs a shootout recipe in loom-distro.json (submit.recipes, kind \"shootout\"; docs/submit.md). Nothing was queued.", { status: "refused" });
      const jobs = new JobStore(path.join(cfg.stateDir, "jobs"));
      const recipe = p.recipe ?? names[0];
      const sub = await submitShootout({ cfg, ledger, git: new Git(defaultRunner, cfg.submit.repo, cfg.source), run: defaultRunner, startRunner: () => startSubmitRunner(cfg, jobs) }, { lever: p.lever, hypothesis: p.hypothesis, family: p.family, recipe }, p.variants ?? []);
      getTrace()?.emit("submit", { kind: sub.kind, trial: sub.trial, lever: p.lever, recipe, shootout: (p.variants ?? []).length });
      return text(sub.text, { status: sub.kind, trial: sub.trial });
    },
  });

  pi.registerTool({
    name: "loom_release",
    label: "Loom release",
    description:
      "Run the project's release recipe (submit.recipes, kind \"release\"; docs/submit.md \"Release\") for a commit (default: the champion): the harness runs its steps in order (verify the candidate, build the card and artifacts, gates) as a job; the outcome arrives when it ends. Publishing to a public hub never happens without a person's approval of that exact commit: without one it stops before publishing and tells the overseer. Use it instead of release scripts of your own; do not poll.",
    parameters: Type.Object({
      recipe: Type.Optional(Type.String({ description: "A release recipe of submit.recipes (default: the first one)" })),
      commit: Type.Optional(Type.String({ description: "The commit to release (default: the champion)" })),
    }),
    async execute(_id, p: any) {
      const names = recipesOfKind(cfg, "release");
      if (!names.length) return text("loom_release needs a release recipe in loom-distro.json (submit.recipes, kind \"release\"). Nothing was started.", { status: "refused" });
      const r = startReleaseJob(cfg, new JobStore(path.join(cfg.stateDir, "jobs")), { recipe: p.recipe ?? names[0], ...(p.commit ? { commit: p.commit } : {}) });
      return text(r.text, { status: r.ok ? "started" : "refused", ...(r.job ? { job: r.job } : {}) });
    },
  });

  pi.registerTool({
    name: "loom_profile",
    label: "Loom profile",
    description:
      "Profile a build in one scenario and get the hotspot table to read (kernel, time %, calls), never raw traces. With a recipe that has a profile step (submit.recipes; docs/submit.md \"Profile\"): the champion, or `commit`, is staged and built on the recipe's machine, profiled there through the queue, its outputs fetched and parsed by the recipe's parser; it runs as a job and the table arrives when it ends (do not poll, do not write your own profile scripts or parsers). Without one: the local profile (scenarios dec, pf2k, pf8k, long32k, long64k, c4; GPU busy vs wall time, kernel families, top kernels, change since the baseline; depth 0 profiles undrafted decode). Use it to decide what to work on.",
    parameters: Type.Object({
      scenario: Type.String({ description: "The scenario: one of the recipe's profile.scenarios, or for the local profile dec, pf2k, pf8k, long32k, long64k, c4" }),
      recipe: Type.Optional(Type.String({ description: "The recipe whose profile step to run (default: default, else the first with one)" })),
      commit: Type.Optional(Type.String({ description: "Recipe profile: the commit to profile (default: the champion)" })),
      depth: Type.Optional(Type.Number({ description: "Local profile: pin the draft depth (0: undrafted)" })),
      reps: Type.Optional(Type.Number({ description: "Local profile: runs to merge (1-5); the spread shows which kernels are noisy" })),
      target: Type.Optional(StringEnum(["champion", "baseline"] as const)),
    }),
    async execute(_id, p: any) {
      // A recipe profile when asked for one, or when the workspace has no local profile command but a recipe has one.
      const viaRecipe = !!(p.recipe || p.commit) || (!cfg.commands.profile && !("error" in profileRecipe(cfg)));
      if (viaRecipe) {
        const r = startProfileJob(cfg, new JobStore(path.join(cfg.stateDir, "jobs")), { scenario: String(p.scenario), ...(p.recipe ? { recipe: p.recipe } : {}), ...(p.commit ? { commit: p.commit } : {}) });
        return text(r.text, { status: r.ok ? "started" : "refused", ...(r.job ? { job: r.job } : {}) });
      }
      if (cfg.agent.location === "local") return text("With a local agent model the GPU memory is shared: profiles run inside loom_try (they follow its focus).");
      return text(await loomProfile({ cfg, run: defaultRunner, probe: systemProbe(cfg, defaultRunner), owned, trace: getTrace() }, p));
    },
  });

  pi.registerTool({
    name: "loom_status",
    label: "Loom status",
    description: "Where things stand: the champion and its numbers, progress against targets, budget left, running work, concluded and open levers, open/active queue items (all: true for closed history), recent experiments (env diff vs champion, capped verdicts).",
    parameters: Type.Object({
      all: Type.Optional(Type.Boolean({ description: "Include closed/stopped work-queue history (default false: open/active only)" })),
    }),
    async execute(_id, p: any = {}) {
      const showAll = Boolean(p?.all);
      // Nothing changed in the last minute: the same snapshot, said to be unchanged (lib/status.ts statusFingerprint).
      const fp = `${statusFingerprint(cfg.stateDir)}|all=${showAll}`;
      if (statusCache && statusCache.fp === fp && Date.now() - statusCache.at < 60_000) {
        return text(`${statusCache.text}\n(unchanged since ${new Date(statusCache.at).toISOString().slice(11, 19)} UTC: nothing changed since)`);
      }
      let dirty: string[] = [];
      try {
        if (await git.isRepo()) dirty = (await git.changedFiles()).filter((f) => !f.startsWith(".loom-distro"));
      } catch {
        // no git
      }
      const { state: st, liveRun, concluded } = liveActivity(readState(cfg.stateDir), cfg.stateDir, ledger);
      const flight = liveInFlight(cfg.stateDir)
        .filter((i) => !concluded.has(i.frozen.trial) || liveRun.has(i.frozen.trial))
        .map((i) => `${i.frozen.trial} ${i.input.lever}`);
      const { deviceKey, floorsFrom, readCalibration } = await import("../lib/calibrate.ts");
      const { sdkVersion } = await import("../lib/conditions.ts");
      const floors = floorsFrom(readCalibration(cfg.stateDir, deviceKey(sdkVersion(cfg.venv))), cfg);
      const resolvable = Object.keys(floors).length ? `smallest resolvable change on this machine: ${Object.entries(floors).slice(0, 3).map(([k, f]) => `${k} ${f.toFixed(1)}%`).join(", ")}` : "this machine is not calibrated: run an A/A calibration to learn the smallest change it can resolve";
      const q = items(cfg.stateDir);
      const activeItem = q.find((x) => x.status === "active");
      const ranked = cfg.closedDoors.enabled
        ? rankCandidates(cfg.stateDir, ledger, cfg, st.champion?.label)
            .filter((c) => !c.masked)
            .slice(0, 5)
            .map((c) => `${c.locked ? "lead (locked)" : `${c.kind} ${c.id}`}: ${c.locked ? "" : c.title.slice(0, 60)} (${c.score.toFixed(3)})${!c.locked && c.priorTrials?.length ? ` [prior: ${c.priorTrials.join(", ")}]` : ""}`)
        : [];
      // Other projects' kept levers for the same kernel or model family (lib/recipes.ts).
      const next = [...ranked, ...matchingRecipes(cfg, ledger).map(formatRecipe)];
      const closedDoors = cfg.closedDoors.enabled ? closedDoorsForQueueItem(cfg, activeItem, 5) : undefined;
      const siblingKeeps = formatSiblingLedger(siblingKeepsSince(cfg));
      const queueDepth = formatQueueDepth(queueDepthPerGpu(cfg));
      const { optionsStatusLine } = await import("../lib/options.ts");
      const optionsLine = optionsStatusLine(cfg, sdkVersion(cfg.venv));
      const out = `${formatStatus({ state: st, workspace: `${path.basename(cfg.workspace)} (${cfg.model})`, stages: stageLines(cfg.stateDir, Date.now(), { concluded }), championExtra: championLines(cfg, ledger, st), ledger, dirtyFiles: dirty, jobs: flight.length ? [`trials in flight: ${flight.join("; ")}`] : undefined, queue: formatQueue(q, { all: showAll }), sources: formatSources(sourceStats(ledger, cfg.leads.window)), next: next.length ? next : undefined, closedDoors, siblingKeeps: siblingKeeps.length ? siblingKeeps : undefined, queueDepth })}\n${resolvable}${optionsLine ? `\n${optionsLine}` : ""}`;
      statusCache = { fp, at: Date.now(), text: out };
      return text(out);
    },
  });

  pi.registerTool({
    name: "loom_ask_research",
    label: "Ask research",
    description:
      "Ask the next research round a question. A round is an Opus model with web search that answers into the knowledge library (KNOWLEDGE.md, section Research rounds) with sourced, bounded entries (facts, closed doors, mechanisms), never recipes. Use it when an outside fact, a bound or a closed door would decide your next lever. Returns at once; keep working and read the library later.",
    parameters: Type.Object({ question: Type.String({ description: "One focused question, with the numbers that make it concrete (shares, bandwidths, what you measured)" }) }),
    async execute(_id, p: any) {
      if (!cfg.researchRounds.enabled) return text("research rounds are off (researchRounds.enabled); nothing was recorded", { status: "refused" });
      askResearch(cfg, p.question, "worker");
      return text(`Recorded for the next research round; it answers into ${cfg.researchRounds.knowledge} (section Research rounds). Keep working meanwhile.`);
    },
  });

  pi.registerTool({
    name: "loom_lead",
    label: "Loom lead",
    description:
      "Leads are ideas from other people's kernels and benchmarks, with credits. No arguments: list the open ones. With id: show it in full, or answer it (skip or park, with a reason). To try one, pass lead: <id> to loom_try. After trying one, record what you learned with action outcome (why it worked, did not engage, or what blocks it): the research planner reads it to decide what to search for next. Work from the idea; do not open or copy the source's code.",
    parameters: Type.Object({
      id: Type.Optional(Type.String()),
      action: Type.Optional(StringEnum(["show", "skip", "park", "outcome"] as const)),
      reason: Type.Optional(Type.String({ description: "Why skip or park, or what trying it taught (required for those)" })),
    }),
    async execute(_id, p: any) {
      const all = leadStates(cfg.stateDir);
      // A lead not yet shown opens only after the agent's own thinking (lib/creativity.ts); one it has seen stays open.
      const locked = (s: { lead: { hotspot?: string }; status: string }) => (s.status === "new" ? leadLocked(cfg.stateDir, ledger, cfg, s.lead) : undefined);
      // No id: your untried ideas and the open leads, by expected gain (locked leads show their title only).
      if (!p.id) return text(formatCandidates(rankCandidates(cfg.stateDir, ledger, cfg, readState(cfg.stateDir).champion?.label), 12));
      const s = all.get(p.id);
      if (!s) return text(`Unknown lead ${p.id}.`);
      if ((!p.action || p.action === "show") && locked(s)) return text(`${p.id} is not open yet: ${locked(s)}.`);
      if (!p.action || p.action === "show") {
        if (s.status === "new") recordLead(cfg.stateDir, p.id, "delivered");
        return text(`${formatLead(s.lead, true)}\n  status: ${s.status}${s.trials.length ? ` (trials ${s.trials.join(", ")})` : ""}`);
      }
      if (!p.reason) return text(`Give a reason to ${p.action} ${p.id}: it tells the lead pipeline what did not fit.`);
      recordLead(cfg.stateDir, p.id, p.action, { reason: p.reason });
      return text(`${p.id}: ${p.action === "skip" ? "skipped" : p.action === "park" ? "parked" : "outcome recorded (the research planner reads it)"}.`);
    },
  });

  pi.registerTool({
    name: "loom_microbench",
    label: "Loom microbench",
    description:
      "Time kernels against each other with loom-benchmark: p50 and min per operation, GB/s for the bytes they move, % of the machine's measured ceiling, the change against the control (the first benchmark), and each kernel's compile report against the control's. You write the bench file (the kernels and the check.case / check.benchmark that feed them); fromChampion copies kernels from the champion package (with what they reference) so a variant is timed against exactly what the champion runs. Not during a timed stage. Use it instead of hand-built loom-benchmark pipelines.",
    parameters: Type.Object({
      file: Type.String({ description: "The bench .loom file, relative to the workspace" }),
      benchmarks: Type.Array(Type.String(), { description: "check.benchmark names to time, without @; the first is the control" }),
      bytes: Type.Optional(Type.Union([Type.Number(), Type.Record(Type.String(), Type.Number())], { description: "Bytes each operation moves (one number, or per benchmark), for GB/s and % of ceiling" })),
      fromChampion: Type.Optional(Type.Array(Type.String(), { description: "Kernel names to copy from the champion package's program into the bench file" })),
      batch: Type.Optional(Type.Number({ description: "Batch size and input ring count (default 64)" })),
      integrity: Type.Optional(Type.Boolean({ description: "Also run each benchmark alone and profiled: its case's correctness (write the case from templates/integrity.loom: seeded random inputs, NaN-filled outputs, the champion's kernel as the reference within a tolerance) and host against device timing" })),
    }),
    async execute(_id, p: any) {
      return text(await loomMicrobench({ cfg, run: defaultRunner }, p));
    },
  });

  pi.registerTool({
    name: "loom_check",
    label: "Loom pre-check (CPU-only)",
    description: "Run build, no-op check, static lint, kernel compile reports, and serve-path compile check synchronously on CPU without touching the GPU, queue, or ledger. Use before loom_try to catch compile/VGPR errors immediately.",
    parameters: Type.Object({
      env: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()]), { description: "Env knob overrides on top of the champion's env" })),
      kernels: Type.Optional(Type.Array(Type.String(), { description: "Kernel names to compile-check against budgets" })),
    }),
    async execute(_id, p: any) {
      const r = await checkCandidate({ cfg, run: defaultRunner, git, ledger }, { env: p.env, kernels: p.kernels });
      return text(r.summary, { ok: r.ok, stages: r.stages });
    },
  });

  pi.registerTool({
    name: "loom_trial",
    label: "Loom trial",
    description: "One trial in full from the harness's records: verdict, mechanism, stages with their details, pairs measured and dropped, metrics, kernels and their limiters, files changed, package path, source ref. Use it instead of reading experiments.jsonl.",
    parameters: Type.Object({ trial: Type.String({ description: "Trial id, e.g. t13" }) }),
    async execute(_id, p: any) {
      return text(showTrial(cfg, ledger, p.trial));
    },
  });

  pi.registerTool({
    name: "loom_report",
    label: "Loom report",
    description: "A trial's compile report for one kernel against the champion's: VGPRs, SGPRs, LDS, occupancy and its limiter, spills, instruction mix (VALU, SALU, WMMA, dot), global and LDS memory ops, waits. Use it instead of running loom-compile by hand; trials keep a report for each kernel they declare.",
    parameters: Type.Object({ trial: Type.String({ description: "Trial id, e.g. t10" }), kernel: Type.String({ description: "Kernel name, as in loom_try kernels" }) }),
    async execute(_id, p: any) {
      return text(await loomReport({ cfg, run: defaultRunner }, p));
    },
  });

  pi.registerTool({
    name: "loom_revert",
    label: "Loom revert",
    description: "Restore the working tree to the champion (default) or to a rejected trial's snapshot (to: 't3'). Your current tree is saved first, so nothing is lost.",
    parameters: Type.Object({ to: Type.Optional(Type.String({ description: "'champion' or a trial id such as t3" })) }),
    async execute(_id, p: any) {
      return text(await revert(git, readState(cfg.stateDir), p.to));
    },
  });

  pi.registerTool({
    name: "loom_finish",
    label: "Loom finish",
    description: "Run the final stages once on the champion (full gates, audit, report, publish checks, as configured) and report pass or the first failing item. Runs in the background (the gates take 20-40 min and wait for the GPU behind trials): it returns at once and you are told the result when it ends; keep working meanwhile. Call when the work is done or the budget is spent.",
    parameters: Type.Object({}),
    async execute() {
      if (!cfg.jobs.asyncFinish) {
        const r = await loomFinish(cfg, defaultRunner, ledger);
        return text(r.summary, { ok: r.ok });
      }
      const champ = readState(cfg.stateDir).champion;
      if (!champ?.pkg) return text("No champion yet: run loom_try first.", { ok: false });
      const store = new JobStore(path.join(cfg.stateDir, "jobs"));
      const cur = store.status(FINISH_JOB)?.state === "running" ? store.status(FINISH_JOB) : store.status("autorelease-finish");
      if (cur?.state === "running") return text(`Finish is already running (job ${FINISH_JOB}, started ${cur.startedAt?.slice(11, 16) ?? "?"} UTC); you are told when it ends. Keep working.`, { ok: false, running: true });
      const cmd = `node --disable-warning=ExperimentalWarning ${JSON.stringify(path.join(HARNESS_ROOT, "scripts", "finish-run.mjs"))} ${JSON.stringify(cfg.workspace)} ${JSON.stringify(champ.label)} ${JSON.stringify(champ.pkg)}`;
      const m = store.start({ name: FINISH_JOB, cmd, cwd: cfg.workspace });
      return text(`Finish started on champion ${champ.label} as background job ${FINISH_JOB} (pid ${m.pid}): ${Object.keys(cfg.commands.finish ?? {}).join(", ") || "no stages configured"}. The full gates take 20-40 min and wait for the GPU behind trials; you are told the result when it ends (job_tail ${FINISH_JOB} for progress). Keep working meanwhile.`, { ok: true, started: true, champion: champ.label });
    },
  });

  pi.registerCommand("budget", {
    description: "Set the optimization time budget: /budget 3h | 90m",
    handler: async (args, ctx) => {
      const m = /^(\d+(?:\.\d+)?)\s*(h|m)?/.exec((args ?? "").trim());
      if (!m) return ctx.ui.notify("usage: /budget 3h | 90m", "warning");
      const totalMin = Number(m[1]) * (m[2] === "h" ? 60 : 1);
      updateState(cfg.stateDir, (s) => {
        s.budget = { startedAt: new Date().toISOString(), totalMin };
      });
      sent.clear();
      ctx.ui.notify(`Budget set: ${totalMin} min. Reminders at 50%, 80% and 100%.`, "info");
    },
  });

  pi.registerCommand("targets", {
    description: "Set targets: /targets dec_tps=56 pf8k_tps=2000",
    handler: async (args, ctx) => {
      const targets: Record<string, number> = {};
      for (const kv of (args ?? "").trim().split(/\s+/)) {
        const [k, v] = kv.split("=");
        if (k && Number.isFinite(Number(v))) targets[k] = Number(v);
      }
      if (!Object.keys(targets).length) return ctx.ui.notify("usage: /targets dec_tps=56 pf8k_tps=2000", "warning");
      updateState(cfg.stateDir, (s) => {
        s.targets = targets;
      });
      ctx.ui.notify(`Targets: ${JSON.stringify(targets)}`, "info");
    },
  });

  pi.on("session_shutdown", () => clearInterval(poll));

  pi.on("turn_end", () => {
    const msg = budgetReminder(readState(cfg.stateDir), sent);
    if (msg) pi.sendMessage({ customType: "loom-budget", content: msg, display: true }, { deliverAs: "steer" });
  });
}
