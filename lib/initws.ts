// loom-pi init for a second workspace (model-agnostic, multi-workspace; 2026-11-26): a starter loom-distro.json from a
// template workspace's config (--from) and the new model's package (--package). Generic sections are copied; boxes are
// remapped to the new workspace's subtree; locks are shared with the template's (locks.root); model-specific commands
// go under "TODO" for the supervisor; autoRelease is off and focusBoxes empty. Nothing is copied that names the
// template model in a way the harness would act on (twins, profile families, build/finish commands, knob regexes).
import * as path from "node:path";
import { DEFAULT_EXACT_KERNELS } from "./lint.ts";

export interface InitInput {
  /** The new workspace (absolute). */
  workspace: string;
  /** The template workspace (absolute) and its raw loom-distro.json. */
  from?: { workspace: string; raw: Record<string, any>; stateDir: string };
  /** The new model's package: its llm_config.json (and info.json if any). */
  pkg?: { dir: string; llmConfig: Record<string, any>; info?: Record<string, any> };
}

/** Replace every occurrence of the template workspace path (local and remote forms) with the new one. */
function remap(v: unknown, pairs: Array<[string, string]>): unknown {
  if (typeof v === "string") return pairs.reduce((s, [a, b]) => s.split(a).join(b), v);
  if (Array.isArray(v)) return v.map((x) => remap(x, pairs));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [remap(k, pairs) as string, remap(x, pairs)]));
  return v;
}

export function starterConfig(i: InitInput): { config: Record<string, any>; todo: string[] } {
  const todo: string[] = [];
  const t = i.from?.raw ?? {};
  const fromName = i.from ? path.basename(i.from.workspace) : undefined;
  const name = path.basename(i.workspace);
  const lc = i.pkg?.llmConfig ?? {};
  const model = String(lc.name ?? lc.model_id ?? name);
  const pick = (...keys: string[]) => Object.fromEntries(keys.filter((k) => t[k] !== undefined).map((k) => [k, structuredClone(t[k])]));
  const cfg: Record<string, any> = {
    workspace: ".",
    model,
    source: ["kit"],
    ...pick("venv", "python", "noiseFloorPct", "thermal", "supervise", "compaction", "leads", "gpuLocks", "keepWarm", "jobs", "cost", "researchRounds", "fastTrack", "hfMessage", "sourceIgnore"),
    skillsDir: t.skillsDir ?? "../../.agents/skills",
    protect: ["bench/golden*.json", "bench/agent_golden*.json", "cfg.json"],
  };
  if (i.from) cfg.locks = { root: i.from.stateDir };
  // Measurement: generic metrics, focus and guards (perf_decode is model-agnostic); model-specific acceptance knobs out.
  if (t.measure) {
    const m = structuredClone(t.measure);
    m.guards = (m.guards ?? []).map((g: any) => {
      if (g.acceptanceKnobs) {
        delete g.acceptanceKnobs;
        todo.push(`measure.guards[${g.name}].acceptanceKnobs: the drafter/sampler knob regex of this kit (the template's was for its drafter)`);
      }
      return g;
    });
    cfg.measure = m;
  }
  if (t.budgets) cfg.budgets = structuredClone(t.budgets);
  todo.push("budgets.vgpr / memory.testNeedGiB: this model's register budget and resident size (the package is ~49 GB here)");
  // Commands: the generic harness ones stay; the model's build/finish/preflight/release go to TODO with the template's.
  const c = structuredClone(t.commands ?? {});
  const generic = ["perf", "perfFocus", "gate", "scenarios", "profile", "unit", "lint", "kernels"];
  cfg.commands = Object.fromEntries(Object.entries(c).filter(([k]) => generic.includes(k)));
  const specific = Object.fromEntries(Object.entries(c).filter(([k]) => !generic.includes(k)));
  if (Object.keys(specific).length) {
    cfg.TODO = { commands: specific };
    todo.push(`commands.${Object.keys(specific).join(", commands.")}: adapt from TODO.commands (the template's, for ${fromName ?? "another model"}: build args, GGUF paths, card output name, gates paths), then move them into commands`);
  }
  if (cfg.commands.gate && /golden_dev\.json/.test(cfg.commands.gate)) todo.push("commands.gate reads bench/golden_dev.json: make sure this workspace has its own (the setup agent's goldens)");
  // Boxes: same machines, the new workspace's subtree there; the model files the pathMap names must exist on the box.
  if (Array.isArray(t.boxes) && i.from) {
    const remote = (b: any) => Object.entries(b.pathMap ?? {}).map(([l, r]) => [l, r as string]);
    cfg.boxes = t.boxes.map((b: any) => {
      const pairs: Array<[string, string]> = [[i.from!.workspace, i.workspace]];
      for (const [l, r] of remote(b)) if (i.from!.workspace.startsWith(l)) pairs.push([path.join(r, path.relative(l, i.from!.workspace)), path.join(r, path.relative(l, i.workspace))]);
      const nb = remap(structuredClone(b), pairs) as any;
      return nb;
    });
    todo.push("boxes[*].pathMap: add the new model's GGUF/HF-cache paths -> the box's models dir, and get those files onto the boxes box-side, never through this machine (loom-pi box-setup prints how: box to box, or a download on the box)");
  }
  cfg.trial = { ...(structuredClone(t.trial ?? {})), focusBoxes: {} };
  todo.push("trial.focusBoxes: which boxes this workspace's focus trials use (coordinate with the other workspace)");
  // Quality: generic rules; the template's kernel twins and exact-kernel lists named its kernels.
  if (t.quality) {
    const q = structuredClone(t.quality);
    delete q.twins;
    // Exact math also in the gated delta net (Qwen3.5's recurrent layers): a starter default the supervisor can narrow.
    q.exactKernels = `${q.exactKernels ?? DEFAULT_EXACT_KERNELS}|gdn|delta`;
    if (q.cleanChoices) q.cleanChoices.slug = String(i.pkg?.info?.repo ?? q.cleanChoices.slug ?? "").split("/").pop()?.replace(/^loom-fun\//, "") || q.cleanChoices.slug;
    cfg.quality = q;
    todo.push("quality.exactKernels / quality.twins: this kit's kernels that must stay exact, and its twin kernels");
  }
  if (t.profile) {
    const p = structuredClone(t.profile);
    delete p.families;
    cfg.profile = p;
    todo.push("profile.families: this model's kernel families file (MoE + gated delta net)");
  }
  if (t.hidden) cfg.hidden = structuredClone(t.hidden);
  if (t.releaseTree) cfg.releaseTree = structuredClone(t.releaseTree);
  if (t.autoRelease) {
    cfg.autoRelease = { ...structuredClone(t.autoRelease), enabled: false, holdWhileTesting: true };
    if (cfg.autoRelease.devtest) delete cfg.autoRelease.devtest.pane;
    todo.push("autoRelease: enable (holdWhileTesting) once the release command works; autoRelease.devtest.pane: this workspace's devtest pane");
  }
  if (t.orchestrator) cfg.orchestrator = structuredClone(t.orchestrator);
  if (lc.draft?.depth !== undefined || lc.draft_depth !== undefined) cfg.opportunity = { ...(structuredClone(t.opportunity ?? {})), draftDepth: Number(lc.draft?.depth ?? lc.draft_depth) };
  return { config: cfg, todo };
}

/** The global pi package entries (strings or {source}) that are pi-cached-compaction. */
function cachedCompactionSources(globalSettings: Record<string, any> | undefined): string[] {
  return ((globalSettings?.packages ?? []) as unknown[])
    .map((p) => (typeof p === "string" ? p : (p as any)?.source))
    .filter((s): s is string => typeof s === "string" && /pi-cached-compaction/.test(s));
}

/**
 * A workspace's project pi settings (.pi/settings.json) for the harness: every global pi-cached-compaction package with
 * its extensions off ("!**": its session_before_compact handler would replace the harness's handoff summary, which
 * left Neon-Qwen with no resume on 2026-11-26), and the mail extension (lib/mail.ts). Other keys of an existing file stay.
 */
export function piProjectSettings(globalSettings: Record<string, any> | undefined, existing: Record<string, any> | undefined, harnessRoot: string): Record<string, any> {
  const out = structuredClone(existing ?? {});
  const pkgs: any[] = Array.isArray(out.packages) ? out.packages : [];
  for (const src of cachedCompactionSources(globalSettings)) {
    const cur = pkgs.find((p) => (typeof p === "string" ? p : p?.source) === src);
    if (cur && typeof cur === "object") cur.extensions = ["!**"];
    else if (typeof cur === "string") pkgs[pkgs.indexOf(cur)] = { source: src, extensions: ["!**"] };
    else pkgs.push({ source: src, extensions: ["!**"] });
  }
  if (pkgs.length) out.packages = pkgs;
  const mail = path.join(harnessRoot, "extensions", "mail.ts");
  const exts: string[] = Array.isArray(out.extensions) ? out.extensions : [];
  if (!exts.includes(mail)) exts.push(mail);
  out.extensions = exts;
  return out;
}

/** The global pi-cached-compaction packages a workspace's project settings leave enabled (empty: none). */
export function cachedCompactionLeftOn(globalSettings: Record<string, any> | undefined, project: Record<string, any> | undefined): string[] {
  const off = new Set(((project?.packages ?? []) as any[]).filter((p) => p && typeof p === "object" && Array.isArray(p.extensions) && p.extensions.includes("!**")).map((p) => p.source));
  return cachedCompactionSources(globalSettings).filter((s) => !off.has(s));
}
