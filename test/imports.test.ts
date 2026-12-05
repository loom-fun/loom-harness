// Every named import between the package's own modules exists in the module it names. pi loads extensions through a
// transpiler that resolves named imports only when they are called, so a renamed export failed at run time instead
// of at load time: "(0, _creativity.floorBreached) is not a function" suppressed lead attribution for hours in the
// Inkling run. This test fails at the rename instead.
//
//   node --test test/imports.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

const ROOT = new URL("..", import.meta.url).pathname;
const files = ["lib", "extensions", "scripts"].flatMap((d) =>
  fs
    .readdirSync(path.join(ROOT, d))
    .filter((f) => /\.(ts|mjs)$/.test(f))
    .map((f) => path.join(ROOT, d, f)),
);

/** Names a module exports: declarations, export lists, and re-exports. */
function exportsOf(file: string): Set<string> {
  const src = fs.readFileSync(file, "utf-8");
  const out = new Set<string>();
  for (const m of src.matchAll(/^export\s+(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/gm)) out.add(m[1]);
  for (const m of src.matchAll(/^export\s+(?:type\s+)?\{([^}]*)\}/gm)) for (const part of m[1].split(",")) {
    const name = part.trim().split(/\s+as\s+/).pop()!.replace(/^type\s+/, "").trim();
    if (name) out.add(name);
  }
  return out;
}

test("every named import of a local module exists in it (static and dynamic imports)", () => {
  const missing: string[] = [];
  let checked = 0;
  for (const file of files) {
    const src = fs.readFileSync(file, "utf-8");
    const imports = [
      ...[...src.matchAll(/import\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*["'](\.{1,2}\/[^"']+)["']/g)].map((m) => [m[1], m[2]] as const),
      // const { a, b } = await import("../lib/x.ts")
      ...[...src.matchAll(/const\s*\{([^}]*)\}\s*=\s*await\s+import\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g)].map((m) => [m[1], m[2]] as const),
    ];
    for (const [names, spec] of imports) {
      const target = path.resolve(path.dirname(file), spec);
      if (!fs.existsSync(target)) {
        missing.push(`${path.relative(ROOT, file)}: ${spec} does not exist`);
        continue;
      }
      const have = exportsOf(target);
      for (const part of names.split(",")) {
        const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+|\s*:\s*/)[0].trim();
        if (name) checked++;
        if (name && !have.has(name)) missing.push(`${path.relative(ROOT, file)}: ${name} is not exported by ${spec}`);
      }
    }
  }
  assert.deepEqual(missing, []);
  assert.ok(checked > 300, `only ${checked} imported names were checked: the parser missed the imports`);
});
