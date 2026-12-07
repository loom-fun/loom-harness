// loom_results (lib/results.ts, extensions/results.ts): result JSON as a table, side by side, local or on a box.
//
//   node --test test/results.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import resultsExt from "../extensions/results.ts";
import { flatten, resultsTable, splitRemote } from "../lib/results.ts";
import { tmp } from "./helpers.ts";

const headline = (median: number, exact: boolean) => ({
  meta: { model: "qwen38-A", benchmark: "headline", gpus_before: [{ temp: 41 }], sampling: { temperature: 0, seed: 42 } },
  summary: { short_code_decode_tok_s: { n: 4, median, stdev: 3.1, values: [median, median + 1, median - 1, median] } },
  results: [{ id: "q48_doc32k", greedy_exact: exact, greedy_text: "a long completion that is not worth a column in any table at all" }],
});

test("a result file flattens to dotted keys: numbers, flags and short strings; samples by their length", () => {
  const f = flatten(headline(215.77, true));
  assert.equal(f.get("summary.short_code_decode_tok_s.median"), 215.77);
  assert.equal(f.get("summary.short_code_decode_tok_s.values.length"), 4);
  assert.equal(f.get("results[0].greedy_exact"), true);
  assert.equal(f.get("results[0].greedy_text"), undefined, "long text is left out");
});

test("two files side by side with the change against the first; keys pick rows; the machine snapshot is left out", () => {
  const t = resultsTable([{ name: "A2.json", data: headline(200, true) }, { name: "B2.json", data: headline(215.77, false) }], { keys: "median|greedy_exact" });
  assert.equal(t, "[1] A2.json\n[2] B2.json\nkey | [1] | [2] | Δ% last vs [1]\nsummary.short_code_decode_tok_s.median | 200 | 215.8 | 7.89%\nresults[0].greedy_exact | true | false | ");
  assert.doesNotMatch(resultsTable([{ name: "a", data: headline(1, true) }]), /gpus_before/);
  assert.match(resultsTable([{ name: "a", data: headline(1, true) }], { keys: "nope" }), /no keys match nope/);
});

test("loom_results reads local files, and files on a box through one ssh call", async () => {
  const ws = tmp("res-");
  const remote = tmp("resbox-");
  fs.writeFileSync(path.join(ws, "a.json"), JSON.stringify(headline(100, true)));
  fs.writeFileSync(path.join(remote, "h1.json"), JSON.stringify(headline(100, true)));
  fs.writeFileSync(path.join(remote, "h2.json"), JSON.stringify(headline(110, true)));
  fs.writeFileSync(path.join(remote, "ssh"), `for last; do :; done\nexec bash -c "$last"\n`);
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", boxes: [{ name: "dualrig", host: "x", sshBin: "bash", sshArgs: [path.join(remote, "ssh")] }] }));
  const tools: Record<string, any> = {};
  resultsExt({ on() {}, registerTool: (t: any) => (tools[t.name] = t), registerCommand() {} } as any);
  const local = await tools.loom_results.execute("1", { files: ["a.json"], keys: "median" }, undefined, undefined, { cwd: ws });
  assert.match(local.content[0].text, /summary\.short_code_decode_tok_s\.median \| 100/);
  const onBox = await tools.loom_results.execute("2", { box: "dualrig", files: [`${remote}/h*.json`], keys: "median" }, undefined, undefined, { cwd: ws });
  assert.match(onBox.content[0].text, /\[1\] .*h1\.json\n\[2\] .*h2\.json\n.*\nsummary\.short_code_decode_tok_s\.median \| 100 \| 110 \| 10\.00%/);
  assert.deepEqual(splitRemote("@@FILE a\n{}\n@@FILE b\n[1]\n").map((f) => f.name), ["a", "b"]);
});
