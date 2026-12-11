/**
 * Foreign dialogs a lane answers itself (dismissDialogs; lib/dialogs.ts): a known global extension's select or confirm
 * (pi-distro's "Remember this?") gets its safe answer after dismissDialogs.afterS instead of freezing the lane until
 * someone sends keys to the pane, with one incident event per answer.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type LoomConfig, loadConfig } from "../lib/config.ts";
import { wrapUi } from "../lib/dialogs.ts";
import { emitEvent } from "../lib/events.ts";
import { traceEmit } from "../lib/shared.ts";

export default function (pi: ExtensionAPI) {
  let cfg: LoomConfig | undefined;
  // pi may hand out a new ui object (a reload, a mode switch): wrap again at every point a dialog could follow.
  const ensure = (ctx: any) => {
    if (!cfg || !ctx?.hasUI) return;
    wrapUi(ctx.ui, cfg.dismissDialogs, {
      onDismiss: (d) => {
        const title = d.title.split("\n")[0].slice(0, 160);
        traceEmit("dialog_dismissed", { kind: d.kind, title, answer: d.answer });
        emitEvent(cfg!, "incident", `answered "${d.answer}" to a ${d.kind} dialog nobody answered for ${cfg!.dismissDialogs.afterS} s: "${title}" (dismissDialogs; turn the extension off for lanes with lane.globalExtensions)`, { dialog: title, answer: d.answer });
      },
    });
  };
  pi.on("session_start", (_e: any, ctx: any) => {
    cfg = loadConfig(ctx.cwd);
    ensure(ctx);
  });
  pi.on("before_agent_start", (_e: any, ctx: any) => ensure(ctx));
  pi.on("agent_end", (_e: any, ctx: any) => ensure(ctx));
  pi.on("turn_end", (_e: any, ctx: any) => ensure(ctx));
}
