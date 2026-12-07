/**
 * loom_results: result files as a table, local or on a box, side by side with the change against the first
 * (lib/results.ts), instead of an inline script per look.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { findBox } from "../lib/box.ts";
import { loadConfig } from "../lib/config.ts";
import { withFeature } from "../lib/features.ts";
import { remoteCat, resultsTable, splitRemote } from "../lib/results.ts";
import { track as findTrack } from "../lib/tracks.ts";

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });

export default function (piBase: ExtensionAPI) {
  const pi = withFeature("bench", piBase);
  pi.registerTool({
    name: "loom_results",
    label: "Results",
    description:
      "Read benchmark or gate result files (JSON) as a table instead of writing a script: every number, flag and short string as a dotted key (e.g. summary.short_code_decode_tok_s.median), one column per file, and with several files the change of the last against the first in percent. Files are local (relative to the workspace, or to the track's lane with track) or on a box (box: NAME; paths and globs there, e.g. ~/qwen38dual/runs/x/headline_*.json). keys is a regex that picks rows.",
    promptGuidelines: ["Use loom_results to read and compare benchmark or gate result JSON (local or on a box); do not write inline Python to parse them."],
    parameters: Type.Object({
      files: Type.Array(Type.String(), { description: "Result files, in the order to compare (the first is the reference); globs allowed on a box" }),
      box: Type.Optional(Type.String({ description: "Read the files on this configured box" })),
      keys: Type.Optional(Type.String({ description: "Regex for the keys to show, e.g. 'median|greedy_exact|pass'" })),
      track: Type.Optional(Type.String({ description: "A track of this main: local paths are relative to that lane" })),
      maxRows: Type.Optional(Type.Number({ description: "At most this many rows (default 80)" })),
    }),
    async execute(_id, p: any, _s, _u, ctx: any) {
      const cfg = loadConfig(ctx?.cwd ?? process.cwd());
      let files: Array<{ name: string; text: string }>;
      if (p.box) {
        let box;
        try {
          box = findBox(cfg, p.box);
        } catch (e) {
          return text(String((e as Error).message));
        }
        const r = spawnSync(box.sshBin, [...box.sshArgs, box.host, remoteCat(p.files)], { encoding: "utf-8", timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
        if (r.status !== 0) return text(`reading on ${p.box} failed (exit ${r.status}): ${(r.stderr || "").slice(0, 300)}`);
        files = splitRemote(r.stdout);
      } else {
        let base = cfg.workspace;
        try {
          base = findTrack(cfg, p.track)?.dir ?? cfg.workspace;
        } catch (e) {
          return text(String((e as Error).message));
        }
        files = [];
        for (const f of p.files) {
          const abs = path.resolve(base, f);
          try {
            files.push({ name: f, text: fs.readFileSync(abs, "utf-8") });
          } catch {
            return text(`no such file: ${abs}`);
          }
        }
      }
      if (!files.length) return text(`no files matched ${p.files.join(" ")}${p.box ? ` on ${p.box}` : ""}`);
      const parsed: Array<{ name: string; data: unknown }> = [];
      for (const f of files) {
        try {
          parsed.push({ name: f.name, data: JSON.parse(f.text) });
        } catch (e) {
          return text(`${f.name} is not JSON: ${(e as Error).message.slice(0, 200)}`);
        }
      }
      return text(resultsTable(parsed, { keys: p.keys, maxRows: p.maxRows }));
    },
  });
}
