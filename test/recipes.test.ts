// Cross-project recipe memory (lib/recipes.ts): a kept lever note appends a recipe to the shared file, and loom_status
// lists other workspaces' recipes for the same kernel or model family. Temp dirs only.
//
//   LOOM_DISTRO_TEST=1 node --test test/recipes.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import compaction from "../extensions/compaction.ts";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Ledger } from "../lib/ledger.ts";
import { formatRecipe, matchingRecipes, modelFamily, readRecipes, recipesFile, recordRecipe } from "../lib/recipes.ts";
import { tmp } from "./helpers.ts";

function lane(dir: string, raw: Record<string, unknown>) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "loom-distro.json"), JSON.stringify({ workspace: ".", ...raw }));
  const tools: Record<string, any> = {};
  compaction({ on() {}, registerTool: (t: any) => (tools[t.name] = t), registerCommand() {}, sendMessage() {} } as any);
  return {
    note: async (p: Record<string, unknown>) => (await tools.loom_note.execute("1", p, undefined, undefined, { cwd: dir })).content[0].text as string,
    cfg: () => resolveConfig({ workspace: ".", ...raw }, { cwd: dir }),
    ledger: () => new Ledger(path.join(dir, ".loom-distro", "experiments.jsonl")),
  };
}

test("model family and the shared file: default path off under tests, an explicit file, off when disabled", () => {
  assert.equal(modelFamily("Qwen4-35B-A3B-UD-Q6_K_XL"), "qwen4");
  assert.equal(modelFamily("Qwen3.8-Flash-Next-dual"), "qwen3.8");
  const ws = tmp("r-");
  const base = { workspace: ws, model: "m" };
  assert.equal(recipesFile({ ...base, recipes: { enabled: true } }, { LOOM_DISTRO_TEST: "1" }), undefined, "never the user's file in tests");
  assert.match(recipesFile({ ...base, recipes: { enabled: true } }, {})!, /\.cache\/loom-kb\/recipes\.jsonl$/);
  assert.equal(recipesFile({ ...base, recipes: { enabled: true, file: "kb.jsonl" } }), path.join(ws, "kb.jsonl"));
  assert.equal(recipesFile({ ...base, recipes: { enabled: false, file: "kb.jsonl" } }), undefined);
});

test("a kept lever note appends one recipe line: what, where, gain, conditions, project", async () => {
  const root = tmp("kb-");
  const kb = path.join(root, "recipes.jsonl");
  const a = lane(path.join(root, "q6-hc"), { model: "Qwen4-35B-A3B-UD-Q6_K_XL", recipes: { file: kb } });
  const proj = process.env.LOOM_MAIL_PROJECT;
  process.env.LOOM_MAIL_PROJECT = "qwen4";
  try {
    await a.note({ kind: "lever", lever: "D6 hc fused", outcome: "kept", text: "Split-role 80-WG @q6_hc_fused_cdu_le4 cut HC decode 31%. E2E dec +2.4% 3/3.\nHELD-FIXED: rig3 123W, SDK 0.3.0", gainPct: 2.4 });
    await a.note({ kind: "lever", lever: "rej", outcome: "rejected", text: "regressed -2% in ABBA" });
  } finally {
    if (proj === undefined) delete process.env.LOOM_MAIL_PROJECT;
    else process.env.LOOM_MAIL_PROJECT = proj;
  }
  const rs = readRecipes(kb);
  assert.equal(rs.length, 1, "only keeps");
  assert.deepEqual(
    { ...rs[0], ts: "" },
    { ts: "", project: "qwen4", workspace: "q6-hc", model: "Qwen4-35B-A3B-UD-Q6_K_XL", modelFamily: "qwen4", lever: "D6 hc fused", what: "Split-role 80-WG @q6_hc_fused_cdu_le4 cut HC decode 31%.", where: ["hc_fused_cdu"], gainPct: 2.4, conditions: "rig3 123W, SDK 0.3.0" },
  );
});

test("matching: other workspaces only; same kernel family first, then same model family; newest first", () => {
  const root = tmp("kb-");
  const kb = path.join(root, "recipes.jsonl");
  const ws = path.join(root, "qwen4-dmtp");
  fs.mkdirSync(ws);
  const cfg = resolveConfig({ workspace: ".", model: "Qwen4-35B-A3B", recipes: { file: kb } }, { cwd: ws });
  const at = (ts: string, o: Record<string, unknown>) => recordRecipe({ workspace: path.join(root, String(o.ws)), model: String(o.model), recipes: { enabled: true, file: kb } }, { lever: String(o.lever), text: String(o.text), ts });
  at("2026-12-08T00:00:00Z", { ws: "q6-hc", model: "Qwen4-35B-A3B-UD-Q6_K_XL", lever: "hc", text: "@q6_hc_fused_cdu_le4 split-role +2%." });
  at("2026-12-09T00:00:00Z", { ws: "dual-design", model: "Qwen3.8-Flash-Next-dual", lever: "c4mb", text: "2+2 microbatching +10.6%." });
  at("2026-12-09T01:00:00Z", { ws: "qwen4-pfx", model: "Qwen4-35B-A3B", lever: "mtpwarm", text: "MTP warm +3%." });
  at("2026-12-09T02:00:00Z", { ws: "qwen4-dmtp", model: "Qwen4-35B-A3B", lever: "own", text: "own lane +1%." });
  const ledger = new Ledger(cfg.ledgerPath);
  ledger.append({ kind: "lever", lever: "x", outcome: "open", family: ["@hc_fused_cdu", "lever:x"] });
  const m = matchingRecipes(cfg, ledger);
  assert.deepEqual(m.map((x) => `${x.recipe.workspace}:${x.why}`), ["q6-hc:same kernel family @hc_fused_cdu", "qwen4-pfx:same model family qwen4"]);
  assert.equal(formatRecipe(m[0]), "recipe from q6-hc (same kernel family @hc_fused_cdu +2%): hc: @q6_hc_fused_cdu_le4 split-role +2%. [@hc_fused_cdu]");
});

test("loom_status lists matching recipes among the next ideas, with closed doors off", async () => {
  const root = tmp("kb-");
  const kb = path.join(root, "recipes.jsonl");
  const ws = path.join(root, "qwen4-dmtp");
  fs.mkdirSync(ws);
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ model: "Qwen4-35B-A3B", recipes: { file: kb } }));
  recordRecipe({ workspace: path.join(root, "qwen4-pfx"), model: "Qwen4-35B-A3B", recipes: { enabled: true, file: kb } }, { lever: "mtpwarm", text: "MTP warm +3%.", ts: "2026-12-09T00:00:00Z" });
  const tools: Record<string, any> = {};
  const handlers: Record<string, Function[]> = {};
  const pi: any = { on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool: (t: any) => (tools[t.name] = t), registerCommand() {}, registerShortcut() {}, sendMessage() {}, sendUserMessage() {}, appendEntry() {} };
  (await import("../extensions/loom-bench.ts")).default(pi);
  for (const f of handlers.session_start ?? []) await f({}, { cwd: ws, hasUI: false });
  try {
    const out = (await tools.loom_status.execute("id", {})).content[0].text;
    assert.match(out, /next by expected gain:\n {2}recipe from qwen4-pfx \(same model family qwen4 \+3%\): mtpwarm: MTP warm \+3%\./);
  } finally {
    for (const f of handlers.session_shutdown ?? []) await f({}, {});
  }
});
