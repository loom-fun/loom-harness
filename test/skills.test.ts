// Every skill's frontmatter must parse as strict YAML: pi refuses to load a skill whose description has an
// unquoted ": " (it happened to the loom-distro skill in a live session). yaml is the parser pi itself uses.
//
//   node --test test/skills.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

const dir = new URL("../skills/", import.meta.url).pathname;

test("every SKILL.md has frontmatter that parses, with a name and a description", () => {
  const skills = fs.readdirSync(dir).filter((d) => fs.existsSync(path.join(dir, d, "SKILL.md")));
  assert.ok(skills.length > 0);
  for (const s of skills) {
    const text = fs.readFileSync(path.join(dir, s, "SKILL.md"), "utf-8");
    const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
    assert.ok(m, `${s}: no frontmatter`);
    const fm = parse(m[1], { strict: true });
    assert.equal(typeof fm.name, "string", `${s}: name`);
    assert.equal(typeof fm.description, "string", `${s}: description`);
  }
});
