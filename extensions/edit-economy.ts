/**
 * Edit economy: tools whose arguments stay small however large the code is
 * (clone_block, replace_range, loom_symbol, loom_map), a nearest-match hint on
 * failed `edit` calls, and a nudge when any call's arguments were large.
 */

import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../lib/config.ts";
import { applyClone, applyReplace, editFailureHint, mapFile, symbolBody } from "../lib/edit-tools.ts";
import { multiEditDenial, sizeNudge } from "../lib/edits.ts";
import { defaultRunner } from "../lib/exec.ts";
import { traceEmit } from "../lib/shared.ts";
import { withFeature } from "../lib/features.ts";

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });

export default function (piBase: ExtensionAPI) {
  const pi = withFeature("editTools", piBase);
  pi.registerTool({
    name: "loom_map",
    label: "Loom map",
    description: "List the functions and classes of a Python file with their line ranges. Use it instead of grep or reading a large generator.",
    parameters: Type.Object({ path: Type.String() }),
    async execute(_id, p: any, _s, _u, ctx: any) {
      return text(await mapFile(defaultRunner, ctx.cwd, p.path));
    },
  });

  pi.registerTool({
    name: "loom_symbol",
    label: "Loom symbol",
    description: "Read one function or class (numbered lines) from a Python file by name. Use it instead of reading a whole large file.",
    parameters: Type.Object({ path: Type.String(), name: Type.String({ description: "Function or class name; dotted for nested, e.g. Outer.inner" }) }),
    async execute(_id, p: any, _s, _u, ctx: any) {
      return text(await symbolBody(defaultRunner, ctx.cwd, p.path, p.name));
    },
  });

  pi.registerTool({
    name: "clone_block",
    label: "Clone block",
    description:
      "Copy an existing function or line range (from.symbol, or from.start/end) into a file (to.afterSymbol, to.afterLine, or to.append) applying literal substitutions. Use this to make a variant of existing code instead of retyping it: the cost is only the substitutions. A substitution that matches nothing is an error. The result is syntax-checked and rolled back if invalid.",
    parameters: Type.Object({
      from: Type.Object({ path: Type.String(), symbol: Type.Optional(Type.String()), start: Type.Optional(Type.Number()), end: Type.Optional(Type.Number()) }),
      to: Type.Object({ path: Type.String(), afterSymbol: Type.Optional(Type.String()), afterLine: Type.Optional(Type.Number()), append: Type.Optional(Type.Boolean()) }),
      replace: Type.Optional(Type.Array(Type.Object({ from: Type.String(), to: Type.String(), count: Type.Optional(Type.Number()) }))),
    }),
    async execute(_id, p: any, _s, _u, ctx: any) {
      return text(await applyClone(defaultRunner, ctx.cwd, p));
    },
  });

  pi.registerTool({
    name: "replace_range",
    label: "Replace range",
    description:
      "Replace lines start..end of a file with newText, without retyping the old text. expectFirstLine must equal the current first line (guards against stale line numbers). Get line numbers from loom_symbol. Syntax-checked for Python and rolled back if invalid.",
    parameters: Type.Object({ path: Type.String(), start: Type.Number(), end: Type.Number(), expectFirstLine: Type.String(), newText: Type.String() }),
    async execute(_id, p: any, _s, _u, ctx: any) {
      return text(await applyReplace(defaultRunner, ctx.cwd, p));
    },
  });

  pi.on("tool_call", (event: any) => {
    if (event.toolName !== "edit") return undefined;
    const reason = multiEditDenial(event.input);
    if (!reason) return undefined;
    traceEmit("guard", { tool: "edit", rule: "one-edit", edits: event.input.edits.length });
    return { block: true, reason };
  });

  pi.on("tool_result", (event: any, ctx: any) => {
    const cfg = loadConfig(ctx.cwd);
    const notes: string[] = [];
    const msg = (event.content ?? []).map((c: any) => c?.text ?? "").join("\n");
    if (event.toolName === "edit" && event.isError) {
      const hint = editFailureHint(ctx.cwd, event.input, msg);
      if (hint) notes.push(hint);
    }
    const argChars = JSON.stringify(event.input ?? {}).length;
    const nudge = sizeNudge(event.toolName, argChars, cfg.rules.editBudgetBytes);
    if (nudge) {
      notes.push(nudge);
      traceEmit("nudge", { tool: event.toolName, argChars });
    }
    if (!notes.length) return undefined;
    return { content: [...(event.content ?? []), { type: "text", text: `\n${notes.join("\n")}` }] };
  });
}
