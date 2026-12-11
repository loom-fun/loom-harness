// loom-distro.json "extends" (lib/config.ts readConfigRaw): a lane inherits its project's file, merged deep, the
// child winning; chains allowed, cycles and missing parents refused. Temp dirs only.
//
//   node --test test/config-extends.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { deepMerge, loadConfig, readConfigRaw } from "../lib/config.ts";
import { parseArgs, plan } from "../scripts/launch.mjs";
import { tmp } from "./helpers.ts";

const write = (f: string, v: unknown) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(v));
};

function project() {
  const root = tmp("ext-");
  write(path.join(root, "loom-distro.json"), {
    piModel: "gw/main-model",
    thinking: "xhigh",
    compaction: { softTokens: 400_000, hardTokens: 600_000 },
    locks: { root: "~/locks/qwen4" },
    boxes: [{ name: "rig2", host: "u@h2" }, { name: "rig3", host: "u@h3" }],
    supervise: { longToolMin: 30 },
  });
  write(path.join(root, "lanes", "loom-distro.json"), { extends: "../loom-distro.json", compaction: { softTokens: 500_000 }, venv: "~/v" });
  write(path.join(root, "lanes", "dflash2", "loom-distro.json"), { extends: "../loom-distro.json", workspace: ".", boxes: [{ name: "rig3", host: "u@h3" }], supervise: { stallFactor: 3 } });
  return root;
}

test("a chain merges deep, the nearest file wins, arrays are replaced whole", () => {
  const root = project();
  const raw = readConfigRaw(path.join(root, "lanes", "dflash2", "loom-distro.json"));
  assert.equal(raw.extends, undefined);
  assert.equal(raw.piModel, "gw/main-model");
  assert.deepEqual(raw.compaction, { softTokens: 500_000, hardTokens: 600_000 });
  assert.deepEqual(raw.boxes, [{ name: "rig3", host: "u@h3" }]);
  assert.deepEqual(raw.supervise, { longToolMin: 30, stallFactor: 3 });
  assert.equal(raw.venv, "~/v");
  assert.deepEqual(deepMerge({ a: { b: 1, c: [1] }, d: 1 }, { a: { c: [2] }, d: null }), { a: { b: 1, c: [2] }, d: null });
});

test("loadConfig: a new lane inherits piModel, compaction, locks and boxes; relative paths resolve from the lane", () => {
  const root = project();
  const lane = path.join(root, "lanes", "dflash2");
  const cfg = loadConfig(lane);
  assert.equal(cfg.piModel, "gw/main-model");
  assert.equal(cfg.compaction.softTokens, 500_000);
  assert.equal(cfg.compaction.hardTokens, 600_000);
  assert.equal(cfg.supervise.longToolMin, 30);
  assert.deepEqual(cfg.boxes.map((b) => b.name), ["rig3"]);
  assert.equal(cfg.workspace, lane);
  assert.equal(cfg.stateDir, path.join(lane, ".loom-distro"));
});

test("cycles, missing parents and a bad extends are refused with the chain named", () => {
  const root = tmp("cyc-");
  write(path.join(root, "a", "loom-distro.json"), { extends: "../b/loom-distro.json" });
  write(path.join(root, "b", "loom-distro.json"), { extends: "../a/loom-distro.json" });
  assert.throws(() => readConfigRaw(path.join(root, "a", "loom-distro.json")), /extends cycle .*a\/loom-distro\.json -> .*b\/loom-distro\.json -> .*a\/loom-distro\.json/);
  assert.throws(() => loadConfig(path.join(root, "a")), /extends cycle/);
  write(path.join(root, "c", "loom-distro.json"), { extends: "./loom-distro.json" });
  assert.throws(() => readConfigRaw(path.join(root, "c", "loom-distro.json")), /extends cycle/);
  write(path.join(root, "d", "loom-distro.json"), { extends: "../nope/loom-distro.json" });
  assert.throws(() => loadConfig(path.join(root, "d")), /d\/loom-distro\.json extends .*nope\/loom-distro\.json, which cannot be read/);
  write(path.join(root, "e", "loom-distro.json"), { extends: 7 });
  assert.throws(() => readConfigRaw(path.join(root, "e", "loom-distro.json")), /"extends" must be a path/);
});

test("the launcher's plan sees inherited keys (venv, prompt, lane) and refuses a broken chain", () => {
  const files: Record<string, string> = {
    "/p/loom-distro.json": JSON.stringify({ venv: "~/loom/.venv03", lane: { globalExtensions: "none" } }),
    "/p/l/loom-distro.json": JSON.stringify({ extends: "../loom-distro.json" }),
  };
  const exists = (x: string) => x === "/usr/bin/pi" || x in files || x === "/h/loom/.venv03";
  const p = plan(parseArgs([]), { PATH: "/usr/bin" }, "/p/l", { exists, home: "/h", read: (f: string) => files[f] });
  assert.equal(p.env.LOOM_VENV, "/h/loom/.venv03");
  assert.equal(p.args[0], "-ne");
  files["/p/l/loom-distro.json"] = JSON.stringify({ extends: "./loom-distro.json" });
  assert.throws(() => plan(parseArgs([]), { PATH: "/usr/bin" }, "/p/l", { exists, home: "/h", read: (f: string) => files[f] }), /extends cycle/);
});
