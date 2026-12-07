// Runs one prepared companion request to completion. Used as a background job so the answer is written to
// disk whether or not the session that asked is still alive.
//
//   node companion-run.mjs REQUEST.json      (REQUEST.json: {workspace, name, id})
//
// It re-prepares nothing: the brief was saved next to the request by the extension.

import * as fs from "node:fs";
import * as path from "node:path";

const reqFile = process.argv[2];
if (!reqFile) {
  console.error("usage: companion-run.mjs REQUEST.json");
  process.exit(2);
}
const req = JSON.parse(fs.readFileSync(reqFile, "utf-8"));
const { loadConfig } = await import("../lib/config.ts");
const { defaultRunner } = await import("../lib/exec.ts");
const { execute, resolveCompanions, formatDone } = await import("../lib/companion.ts");
const cfg = loadConfig(req.workspace);
const overridesFile = path.join(cfg.stateDir, "companions.json");
const overrides = fs.existsSync(overridesFile) ? JSON.parse(fs.readFileSync(overridesFile, "utf-8")) : {};
// A main's implementer on a track runs with the main's settings (its model), carried in the request.
const companion = req.companion ?? resolveCompanions(cfg, overrides)[req.name];
if (!companion) {
  console.error(`unknown companion ${req.name}`);
  process.exit(2);
}
const file = path.join(cfg.stateDir, "companion", `${req.id}.md`);
const brief = fs.readFileSync(file.replace(/\.md$/, ".brief.md"), "utf-8");
try {
  const r = await execute(defaultRunner, cfg, { id: req.id, file, companion, brief });
  console.log(formatDone(companion.name, companion.model, companion.effort, r));
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
