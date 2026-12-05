// loom-pi init --from --package (lib/initws.ts): a second workspace's starter config from a template workspace.
//
//   node --test test/initws.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { cachedCompactionLeftOn, piProjectSettings, starterConfig } from "../lib/initws.ts";
import { compactionOwnerCheck } from "../lib/doctor.ts";
import { tmp } from "./helpers.ts";

const template = (ws: string) => ({
  model: "Inkling-2-Mini",
  venv: "~/loom/.venv03",
  skillsDir: "../../.agents/skills",
  measure: { primary: ["dec_tps"], guards: [{ name: "heldout", command: "perf {pkg} --heldout /h.json", acceptanceKnobs: "^(DSPARK_|SPEC_)", marginPct: 2, pairs: 3 }] },
  commands: { build: "build.py --slug unsloth-Inkling-2-Mini-loom {pkg}", perf: "perf_decode.py {pkg}", gate: "gate.py {pkg} {workspace}/bench/golden_dev.json", finish: { "gates-full": "x" } },
  boxes: [{ name: "rig2", host: "u@h", pathMap: { "/home/me/Projects/loom": "/r/loom" }, vars: { python: "/r/loom/venv03/bin/python3" }, env: `cd /r/loom/work/${path.basename(ws)}` }],
  trial: { runnerLingerMin: 20, focusBoxes: { long: ["rig2"] } },
  quality: { twins: [["g_ink_a", "g_ink_b"]], cleanChoices: { slug: "unsloth-Inkling-2-Mini-loom" } },
  profile: { families: "work/profile_families_inkling2.draft.json", every: 3 },
  autoRelease: { enabled: true, devtest: { inbox: "devtest/inbox", pane: "%57" } },
  hidden: ["/h.json"],
});

test("starter config: generic sections kept; boxes remapped to the new subtree; locks shared; model specifics to TODO", () => {
  const from = "/home/me/Projects/loom/work/inkling2";
  const ws = "/home/me/Projects/loom/work/qwen35";
  const { config, todo } = starterConfig({ workspace: ws, from: { workspace: from, raw: template(from), stateDir: `${from}/.loom-distro` }, pkg: { dir: `${ws}/pkg`, llmConfig: { model_id: "Qwen3.5-35B-A3B", draft: { depth: 3 } }, info: { repo: "loom-fun/unsloth-Qwen3.5-35B-A3B-loom" } } });
  assert.equal(config.model, "Qwen3.5-35B-A3B");
  assert.equal(config.locks.root, `${from}/.loom-distro`);
  assert.deepEqual(Object.keys(config.commands).sort(), ["gate", "perf"]);
  assert.match(config.TODO.commands.build, /Inkling/, "the template's build is kept aside, not used");
  assert.equal(config.boxes[0].env, "cd /r/loom/work/qwen35");
  assert.deepEqual(config.trial.focusBoxes, {});
  assert.equal(config.trial.runnerLingerMin, 20);
  assert.equal(config.quality.twins, undefined);
  assert.match(config.quality.exactKernels, /\|gdn\|delta$/);
  assert.equal(config.quality.cleanChoices.slug, "unsloth-Qwen3.5-35B-A3B-loom");
  assert.equal(config.profile.families, undefined);
  assert.equal(config.autoRelease.enabled, false);
  assert.equal(config.autoRelease.holdWhileTesting, true);
  assert.equal(config.autoRelease.devtest.pane, undefined);
  assert.equal(config.measure.guards[0].acceptanceKnobs, undefined);
  assert.equal(config.opportunity.draftDepth, 3);
  assert.deepEqual(config.hidden, ["/h.json"]);
  assert.ok(todo.some((t) => /acceptanceKnobs/.test(t)) && todo.some((t) => /commands\.build/.test(t)) && todo.some((t) => /focusBoxes/.test(t)));
});

test("loom-pi init --from --package writes the starter (beside an existing config, never over it)", () => {
  const base = tmp("init-");
  const from = path.join(base, "inkling2");
  const ws = path.join(base, "qwen35");
  fs.mkdirSync(path.join(ws, "pkg"), { recursive: true });
  fs.mkdirSync(from, { recursive: true });
  fs.writeFileSync(path.join(from, "loom-distro.json"), JSON.stringify(template(from)));
  fs.writeFileSync(path.join(ws, "pkg", "llm_config.json"), JSON.stringify({ model_id: "Qwen3.5-35B-A3B" }));
  const launch = new URL("../scripts/launch.mjs", import.meta.url).pathname;
  const agentDir = path.join(base, "agent");
  fs.mkdirSync(agentDir);
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:pi-todo-lite@0.3.0", "npm:pi-cached-compaction@0.2.0"] }));
  const run = () => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", launch, "init", ws, "--from", from, "--package", path.join(ws, "pkg")], { cwd: base, encoding: "utf-8", env: { ...process.env, PI_CODING_AGENT_DIR: agentDir } });
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  // The project pi settings: the global pi-cached-compaction off here, the mail extension on.
  const pis = JSON.parse(fs.readFileSync(path.join(ws, ".pi", "settings.json"), "utf-8"));
  assert.deepEqual(pis.packages, [{ source: "npm:pi-cached-compaction@0.2.0", extensions: ["!**"] }]);
  assert.match(pis.extensions[0], /extensions\/mail\.ts$/);
  assert.deepEqual(compactionOwnerCheck(ws, agentDir).level, "ok");
  assert.match(r.stdout, /wrote .*qwen35\/loom-distro\.json \(model Qwen3\.5-35B-A3B; locks shared with inkling2; autoRelease off\)/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ws, "loom-distro.json"), "utf-8")).model, "Qwen3.5-35B-A3B");
  assert.match(run().stdout, /loom-distro\.starter\.json/);
});

test("project pi settings: pi-cached-compaction pinned off (string or object entry), other keys and packages kept, merged idempotently; doctor flags it left on", () => {
  const global = { packages: ["npm:pi-deep-research@0.4.1", { source: "npm:pi-cached-compaction@0.2.0" }] };
  const fresh = piProjectSettings(global, undefined, "/h");
  assert.deepEqual(fresh, { packages: [{ source: "npm:pi-cached-compaction@0.2.0", extensions: ["!**"] }], extensions: ["/h/extensions/mail.ts"] });
  const merged = piProjectSettings(global, { theme: "dark", packages: ["npm:pi-cached-compaction@0.2.0", "npm:x@1"], extensions: ["/other.ts"] }, "/h");
  assert.deepEqual(merged, { theme: "dark", packages: [{ source: "npm:pi-cached-compaction@0.2.0", extensions: ["!**"] }, "npm:x@1"], extensions: ["/other.ts", "/h/extensions/mail.ts"] });
  assert.deepEqual(piProjectSettings(global, merged, "/h"), merged, "idempotent");
  assert.deepEqual(piProjectSettings({ packages: ["npm:a@1"] }, undefined, "/h"), { extensions: ["/h/extensions/mail.ts"] }, "no global pi-cached-compaction: nothing to pin");
  assert.deepEqual(cachedCompactionLeftOn(global, undefined), ["npm:pi-cached-compaction@0.2.0"]);
  assert.deepEqual(cachedCompactionLeftOn(global, fresh), []);
  // doctor: a workspace with no project settings (qwen35 before 05:50) fails the check, with the fix.
  const base = tmp("pis-");
  const agentDir = path.join(base, "agent");
  fs.mkdirSync(agentDir);
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(global));
  const c = compactionOwnerCheck(path.join(base, "ws"), agentDir);
  assert.equal(c.level, "fail");
  assert.match(c.detail, /npm:pi-cached-compaction@0\.2\.0 \(global pi package\) is on in .*: its summary replaces the harness's handoff/);
  assert.match(c.fix ?? "", /loom-pi init/);
});
