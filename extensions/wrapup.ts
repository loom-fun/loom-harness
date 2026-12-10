// A deadline for a one-shot session (the implementer, lib/companion.ts): with $LOOM_WRAPUP_AT (epoch ms) set, the
// first turn that ends past it is told to stop and report. Implementer runs that hit their time limit were killed with
// no report (33 runs, p90 58.8 of 60 min, 2026-12-06..10), and the main had to find out what was done. Without the
// variable it does nothing.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI, now: () => number = Date.now) {
  let told = false;
  pi.on("turn_end", () => {
    const at = Number(process.env.LOOM_WRAPUP_AT);
    if (told || !at || now() < at) return;
    told = true;
    pi.sendMessage(
      { customType: "loom-wrapup", content: "Your time is nearly up. Stop starting new work: leave the tree buildable, then end with your report now (STATUS: partial if the task is not finished: what is done, what is left, what you would do next).", display: true },
      { deliverAs: "steer" },
    );
  });
}
