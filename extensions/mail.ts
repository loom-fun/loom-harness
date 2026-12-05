// Mail delivery for a pi session with a role (lib/mail.ts; messaging phase 1): with LOOM_MAIL_ROLE set, this session's
// undelivered mail is injected as a message (urgent: steer, at the next turn boundary; else followUp, after the
// current run), starting a turn when the session is idle. It never touches the editor, so a draft is never mixed or
// erased. Without a role, or in a one-shot (print) session, it does nothing.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatMail, inbox, mailRoot, markDelivered, myRole } from "../lib/mail.ts";

export default function (pi: ExtensionAPI) {
  let role: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  const deliver = () => {
    if (!role) return;
    for (const m of inbox(role, { undelivered: true }, mailRoot())) {
      pi.sendMessage({ customType: "loom-mail", content: formatMail(m), display: true }, { deliverAs: m.urgent ? "steer" : "followUp", triggerTurn: true });
      markDelivered(role, m.id, mailRoot());
    }
  };
  pi.on("session_start", (_e: unknown, ctx: any) => {
    // A helper (a subagent inherits its parent's tmux pane) or a one-shot session is never the role's session.
    role = ctx?.mode === "print" || process.env.PI_SUBAGENT_DEPTH || process.env.PI_SUBAGENT_NAME ? undefined : myRole();
    if (!role) return;
    clearInterval(timer);
    timer = setInterval(deliver, 10_000);
    timer.unref();
    deliver();
  });
  pi.on("turn_end", () => deliver());
  pi.on("session_shutdown", () => {
    clearInterval(timer);
    timer = undefined;
  });
}
