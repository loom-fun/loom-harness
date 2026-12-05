import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

// scripts/loom/card_inputs.py (the card step of commands.finish.card-evidence) on fixture card directories: the
// newest bench of the package's programs, pub_candidate only when it is the package's, the carried path without a
// bench, --check on an unlabelled mismatch, the llama.cpp rows untouched. Needs the loom-benchmark skill's card
// scripts (card_lib.programs_sha256, the info.json schema): $LOOM_SKILLS, else ~/Projects/loom/.agents/skills.
const skills = process.env.LOOM_SKILLS ?? path.join(os.homedir(), "Projects", "loom", ".agents", "skills");
const missing = !fs.existsSync(path.join(skills, "loom-benchmark", "scripts", "card", "card_lib.py"));

test("card_inputs: picks the inputs measured on the package's programs; no perf row of other programs reads as current", { skip: missing && `no loom-benchmark card scripts under ${skills} (set LOOM_SKILLS)` }, () => {
  const r = spawnSync("python3", ["-B", path.join(import.meta.dirname, "fixtures", "card_inputs_cases.py"), skills], {
    encoding: "utf-8",
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /^FAIL/m);
  assert.match(r.stdout, /^OK/m);
});
