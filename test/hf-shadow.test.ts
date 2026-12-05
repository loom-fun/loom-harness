// scripts/loom/hf_shadow.py: a package whose parameter files are hard links to Hugging Face cache blobs gets a shadow
// whose parameter links reach the cache's snapshot entries (what publish_package.py prepare needs), PKG untouched.
//
//   node --test test/hf-shadow.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { tmp } from "./helpers.ts";

const require = createRequire(import.meta.url);

const SCRIPT = path.join(import.meta.dirname, "..", "scripts", "loom", "hf_shadow.py");

test("hf_shadow: parameter links to the snapshot entry with the same inode; other files linked; PKG unchanged; a file outside the cache is refused", () => {
  const d = tmp("hf-");
  const hub = path.join(d, "hub");
  const repo = path.join(hub, "models--unsloth--Inkling-2-Mini-GGUF");
  const rev = "8078d149286eec7193795413b9e0643da6d11fa1";
  fs.mkdirSync(path.join(repo, "blobs"), { recursive: true });
  fs.mkdirSync(path.join(repo, "snapshots", rev), { recursive: true });
  fs.writeFileSync(path.join(repo, "blobs", "e642"), "weights");
  fs.symlinkSync("../../blobs/e642", path.join(repo, "snapshots", rev, "model.gguf"));
  // The model directory the build used: a hard link to the blob (same inode, same bytes).
  const models = path.join(d, "models");
  fs.mkdirSync(models);
  fs.linkSync(path.join(repo, "blobs", "e642"), path.join(models, "model.gguf"));
  const pkg = path.join(d, "pkg");
  fs.mkdirSync(path.join(pkg, "parameter"), { recursive: true });
  fs.mkdirSync(path.join(pkg, "program"));
  fs.symlinkSync(path.join(models, "model.gguf"), path.join(pkg, "parameter", "model.gguf"));
  fs.writeFileSync(path.join(pkg, "model.json"), "{}");
  fs.writeFileSync(path.join(pkg, "program", "llm.loom"), "prog");
  const out = path.join(d, "shadow");
  const r = spawnSync("python3", ["-B", SCRIPT, pkg, out, "--hub", hub], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readlinkSync(path.join(out, "parameter", "model.gguf")), path.join(repo, "snapshots", rev, "model.gguf"));
  // publish_package's hf_origin follows the chain to a snapshots/<rev>/<file> entry.
  assert.match(fs.readlinkSync(path.join(out, "parameter", "model.gguf")), new RegExp(`/models--unsloth--Inkling-2-Mini-GGUF/snapshots/${rev}/model\\.gguf$`));
  assert.equal(fs.readFileSync(path.join(out, "program", "llm.loom"), "utf-8"), "prog");
  assert.equal(fs.readlinkSync(path.join(out, "model.json")), path.join(pkg, "model.json"));
  assert.equal(fs.readlinkSync(path.join(pkg, "parameter", "model.gguf")), path.join(models, "model.gguf"), "PKG unchanged");
  // A parameter file that is not a cache blob: refused, nothing guessed.
  fs.writeFileSync(path.join(models, "other.gguf"), "weights");
  fs.symlinkSync(path.join(models, "other.gguf"), path.join(pkg, "parameter", "other.gguf"));
  const bad = spawnSync("python3", ["-B", SCRIPT, pkg, out, "--hub", hub], { encoding: "utf-8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /parameter\/other\.gguf is no file of the Hugging Face cache/);
});

test("hf_shadow --pin-lock/--keep-presets: a file downloaded outside the cache is pinned by the previous lock (name, size, sha256 checked); hand-added presets kept", () => {
  const d = tmp("hf-pin-");
  const models = path.join(d, "models");
  fs.mkdirSync(models);
  fs.writeFileSync(path.join(models, "Q.gguf"), "weights");
  fs.writeFileSync(path.join(models, "D.gguf"), "draft");
  const pkg = path.join(d, "pkg");
  fs.mkdirSync(path.join(pkg, "parameter"), { recursive: true });
  for (const f of ["Q.gguf", "D.gguf"]) fs.symlinkSync(path.join(models, f), path.join(pkg, "parameter", f));
  fs.writeFileSync(path.join(pkg, "model.json"), JSON.stringify({ presets: { chat: { execution: { rows: 4 } } } }));
  const sha = (s: string) => require("node:crypto").createHash("sha256").update(s).digest("hex");
  const rev = "bc014a17be43adabd7066b7a86075ff935c6a4e2";
  const drev = "31335d2996d3fcaf269225f17693c5d9205822a4";
  const lock = path.join(d, "model.json.lock");
  const writeLock = (qsha: string) =>
    fs.writeFileSync(lock, JSON.stringify({
      origins: { checkpoint: { requested: { kind: "hf", repository: "unsloth/Qwen3.5-35B-A3B-GGUF", revision: rev } }, drafter: { requested: { kind: "hf", repository: "Anbeeld/Qwen3.5-35B-A3B-DFlash-GGUF", revision: drev } } },
      files: [{ origin: "@checkpoint/Q.gguf", size: 7, sha256: qsha }, { origin: "@drafter/D.gguf", size: 5, sha256: sha("draft") }, { origin: "tokenizer.json", size: 1, sha256: "x" }],
    }));
  writeLock(sha("weights"));
  const prev = path.join(d, "prev_model.json");
  fs.writeFileSync(prev, JSON.stringify({ presets: { chat: { execution: { rows: 1 } }, "chat-r9700": { execution: { context_capacity: 56320 } } } }));
  const out = path.join(d, "shadow");
  const r = spawnSync("python3", ["-B", SCRIPT, pkg, out, "--hub", path.join(d, "nohub"), "--pin-lock", lock, "--keep-presets", prev], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  const q = fs.readlinkSync(path.join(out, "parameter", "Q.gguf"));
  assert.equal(q, path.join(`${out}.hub`, "models--unsloth--Qwen3.5-35B-A3B-GGUF", "snapshots", rev, "Q.gguf"));
  assert.equal(fs.readlinkSync(q), path.join(models, "Q.gguf"));
  assert.match(fs.readlinkSync(path.join(out, "parameter", "D.gguf")), new RegExp(`/models--Anbeeld--Qwen3\\.5-35B-A3B-DFlash-GGUF/snapshots/${drev}/D\\.gguf$`));
  const card = JSON.parse(fs.readFileSync(path.join(out, "model.json"), "utf-8"));
  assert.deepEqual(card.presets, { chat: { execution: { rows: 4 } }, "chat-r9700": { execution: { context_capacity: 56320 } } }, "the package's chat wins; chat-r9700 kept");
  assert.ok(!fs.lstatSync(path.join(out, "model.json")).isSymbolicLink() && JSON.parse(fs.readFileSync(path.join(pkg, "model.json"), "utf-8")).presets["chat-r9700"] === undefined, "PKG unchanged");
  assert.equal(fs.readFileSync(`${out}.origins`, "utf-8").trim(), `--origin=checkpoint=${path.join(`${out}.hub`, "models--unsloth--Qwen3.5-35B-A3B-GGUF", "snapshots", rev)} --origin=drafter=${path.join(`${out}.hub`, "models--Anbeeld--Qwen3.5-35B-A3B-DFlash-GGUF", "snapshots", drev)}`);
  // Different bytes under the same name: refused.
  writeLock(sha("other"));
  const bad = spawnSync("python3", ["-B", SCRIPT, pkg, out, "--hub", path.join(d, "nohub"), "--pin-lock", lock], { encoding: "utf-8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Q\.gguf: sha256 \w+ differs from the lock's/);
});

test("hf_shadow --pin-lock: parameter files the previous lock lacks (qwen36's projector and drafter) are pinned by SOURCE.txt, checked against Hugging Face's size and sha256", () => {
  const d = tmp("hf-new-");
  const sha = (s: string) => require("node:crypto").createHash("sha256").update(s).digest("hex");
  const rev = "a483e9e6cbd595906af30beda3187c2663a1118c";
  const drev = "176b07a39a3de56f359a4a086064fe285165fed7";
  const gg = path.join(d, "models", "Qwen3.6-35B-A3B-GGUF");
  const dd = path.join(d, "models", "Qwen3.6-35B-A3B-DFlash-GGUF");
  fs.mkdirSync(gg, { recursive: true });
  fs.mkdirSync(dd, { recursive: true });
  fs.writeFileSync(path.join(gg, "Q.gguf"), "weights");
  fs.writeFileSync(path.join(gg, "mmproj-F16.gguf"), "vision");
  fs.writeFileSync(path.join(gg, "SOURCE.txt"), `unsloth/Qwen3.6-35B-A3B-GGUF@${rev}\n`);
  fs.writeFileSync(path.join(dd, "qwen36-dflash.gguf"), "draft");
  fs.writeFileSync(path.join(dd, "SOURCE.txt"), `Anbeeld/Qwen3.6-35B-A3B-DFlash-GGUF@${drev} (2026-11-28)\n`);
  const pkg = path.join(d, "pkg");
  fs.mkdirSync(path.join(pkg, "parameter"), { recursive: true });
  for (const [dir, f] of [[gg, "Q.gguf"], [gg, "mmproj-F16.gguf"], [dd, "qwen36-dflash.gguf"]]) fs.symlinkSync(path.join(dir, f), path.join(pkg, "parameter", f));
  const files = (fs_: string[]) => fs_.map((p) => ({ path: `parameter/${p}`, format: "gguf" }));
  fs.writeFileSync(path.join(pkg, "model.json"), JSON.stringify({ variants: { gguf: { services: { chat: { parameters: { model: { files: files(["Q.gguf"]) }, projector: { files: files(["mmproj-F16.gguf"]) }, drafter: { files: files(["qwen36-dflash.gguf"]) } } } } } } }));
  // The published 3.6 main's lock: the checkpoint only.
  const lock = path.join(d, "prev.lock");
  fs.writeFileSync(lock, JSON.stringify({ origins: { checkpoint: { requested: { kind: "hf", repository: "unsloth/Qwen3.6-35B-A3B-GGUF", revision: rev } } }, files: [{ origin: "@checkpoint/Q.gguf", size: 7, sha256: sha("weights") }, { origin: "tokenizer.json", size: 1, sha256: "x" }] }));
  const remote = path.join(d, "remote.json");
  const writeRemote = (vision: string) =>
    fs.writeFileSync(remote, JSON.stringify({ [`unsloth/Qwen3.6-35B-A3B-GGUF@${rev}/mmproj-F16.gguf`]: { size: 6, sha256: sha(vision) }, [`Anbeeld/Qwen3.6-35B-A3B-DFlash-GGUF@${drev}/qwen36-dflash.gguf`]: { size: 5, sha256: sha("draft") } }));
  writeRemote("vision");
  const out = path.join(d, "shadow");
  const run = () => spawnSync("python3", ["-B", SCRIPT, pkg, out, "--hub", path.join(d, "nohub"), "--pin-lock", lock], { encoding: "utf-8", env: { ...process.env, HF_SHADOW_REMOTE: remote } });
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  const snap = (o: string, rv: string, f: string) => path.join(`${out}.hub`, `models--${o.replace("/", "--")}`, "snapshots", rv, f);
  assert.equal(fs.readlinkSync(path.join(out, "parameter", "mmproj-F16.gguf")), snap("unsloth/Qwen3.6-35B-A3B-GGUF", rev, "mmproj-F16.gguf"), "the projector joins the checkpoint's origin (same repository and revision)");
  assert.equal(fs.readlinkSync(path.join(out, "parameter", "qwen36-dflash.gguf")), snap("Anbeeld/Qwen3.6-35B-A3B-DFlash-GGUF", drev, "qwen36-dflash.gguf"));
  assert.match(r.stdout, /mmproj-F16\.gguf: pinned by SOURCE\.txt \+ Hugging Face to unsloth\/Qwen3\.6-35B-A3B-GGUF@a483e9e6 as origin checkpoint/);
  assert.match(r.stdout, /qwen36-dflash\.gguf: pinned by SOURCE\.txt \+ Hugging Face to Anbeeld\/Qwen3\.6-35B-A3B-DFlash-GGUF@176b07a3 as origin drafter/);
  assert.equal(fs.readFileSync(`${out}.origins`, "utf-8").trim(), `--origin=checkpoint=${path.dirname(snap("unsloth/Qwen3.6-35B-A3B-GGUF", rev, "x"))} --origin=drafter=${path.dirname(snap("Anbeeld/Qwen3.6-35B-A3B-DFlash-GGUF", drev, "x"))}`);
  // Bytes that differ from Hugging Face's: refused.
  writeRemote("other");
  const bad = run();
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /mmproj-F16\.gguf: sha256 \w+ differs from unsloth\/Qwen3\.6-35B-A3B-GGUF@a483e9e6's/);
  // No SOURCE.txt: refused, as before.
  writeRemote("vision");
  fs.rmSync(path.join(dd, "SOURCE.txt"));
  const none = run();
  assert.equal(none.status, 1);
  assert.match(none.stderr, /qwen36-dflash\.gguf: 0 entries of that name in .*prev\.lock and no SOURCE\.txt/);
});

test("hf_shadow --skip-gate-files: spec_check's model_target.json / model_depthN.json are left out; model.json and the rest stay", () => {
  const d = tmp("hf-gate-");
  const pkg = path.join(d, "pkg");
  fs.mkdirSync(path.join(pkg, "program"), { recursive: true });
  for (const f of ["model.json", "model_target.json", "model_depth1.json", "model_depth3.json", "model_d2.json", "model_old.json", "program/model_depth1.json"]) fs.writeFileSync(path.join(pkg, f), "{}");
  const out = path.join(d, "shadow");
  const r = spawnSync("python3", ["-B", SCRIPT, pkg, out, "--hub", path.join(d, "nohub"), "--skip-gate-files"], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(out).sort(), ["model.json", "model_old.json", "program"]);
  assert.ok(fs.existsSync(path.join(out, "program", "model_depth1.json")), "only the package root's gate files");
  const plain = spawnSync("python3", ["-B", SCRIPT, pkg, path.join(d, "shadow2"), "--hub", path.join(d, "nohub")], { encoding: "utf-8" });
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(fs.existsSync(path.join(d, "shadow2", "model_depth1.json")), "without the flag: unchanged (Inkling)");
});
