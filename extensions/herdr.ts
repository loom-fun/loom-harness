// pi's own state (OSC 7501, which pi writes to its terminal) reported to herdr when pi runs in a herdr pane
// (lib/herdrstate.ts): working, blocked on a dialog, idle. herdr 0.9.5 cannot read it and guessed wrong from the
// screen. Outside herdr, in a one-shot (print) session, or in a subagent, it does nothing. Needs PI_PROGRAM_STATUS=1
// (loom-pi sets it inside herdr), else pi writes no OSC 7501 to a terminal that did not advertise it.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { HerdrReporter, herdrSend, parseProgramStatus } from "../lib/herdrstate.ts";
import { herdrSocket } from "../lib/mux.ts";

export default function (pi: ExtensionAPI) {
  let reporter: HerdrReporter | undefined;
  let restore: (() => void) | undefined;
  pi.on("session_start", (_e: unknown, ctx: any) => {
    const env = process.env;
    if (reporter || env.HERDR_ENV !== "1" || !env.HERDR_PANE_ID || ctx?.mode === "print" || env.PI_SUBAGENT_DEPTH || env.PI_SUBAGENT_NAME) return;
    const r = new HerdrReporter(env.HERDR_PANE_ID, herdrSend(herdrSocket(env)));
    reporter = r;
    // Read pi's own writes: the reports are whole sequences in one write (pi-tui setProgramStatus).
    const write = process.stdout.write;
    process.stdout.write = function (chunk: any, ...rest: any[]) {
      if (typeof chunk === "string" ? chunk.includes("\x1b]7501;") : Buffer.isBuffer(chunk) && chunk.includes("\x1b]7501;")) {
        for (const s of parseProgramStatus(chunk.toString())) r.report(s);
      }
      return write.call(this, chunk, ...rest);
    } as typeof process.stdout.write;
    restore = () => {
      process.stdout.write = write;
    };
  });
  pi.on("session_shutdown", async () => {
    if (!reporter) return;
    restore?.();
    reporter.report({ state: "clear" });
    await reporter.idle();
    reporter = undefined;
  });
}
