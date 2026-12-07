#!/usr/bin/env node
// Mail between agents (lib/mail.ts). usage:
//   mail.mjs send <to> [--urgent] [--from ROLE] "text"     (from: --from, else $LOOM_MAIL_ROLE)
//   mail.mjs inbox [ROLE] [--all]                           (unread by default)
//   mail.mjs status <id>
//   mail.mjs ack <id> [ROLE]
//   mail.mjs posts [ROLE] [--limit N]                      (loom_post traffic, newest last)
const { ack, formatPost, inbox, myRole, posts, send, status } = await import("../lib/mail.ts");
const args = process.argv.slice(2);
const flag = (f) => {
  const i = args.indexOf(f);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const has = (f) => {
  const i = args.indexOf(f);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
};
const [cmd, ...rest] = args;
const me = () => myRole();
try {
  if (cmd === "send") {
    const urgent = has("--urgent");
    const from = flag("--from") ?? me();
    const [to, ...text] = args.slice(1);
    if (!from || !to || !text.length) throw new Error('usage: send <to> [--urgent] [--from ROLE] "text" (set LOOM_MAIL_ROLE or pass --from)');
    const m = send({ from, to, text: text.join(" "), urgent });
    console.log(`sent ${m.id} to ${to}${urgent ? " (urgent)" : ""}`);
  } else if (cmd === "inbox") {
    const all = has("--all");
    const role = args[1] ?? me();
    if (!role) throw new Error("usage: inbox [ROLE] [--all] (set LOOM_MAIL_ROLE or name the role)");
    const ms = inbox(role, all ? {} : { unread: true });
    console.log(ms.length ? ms.map((m) => `${m.id} from ${m.from}${m.urgent ? " (urgent)" : ""}: ${m.text}`).join("\n") : "no mail");
  } else if (cmd === "status") {
    const s = status(rest[0] ?? "");
    console.log(`${rest[0]}: ${s.state}${s.to ? ` (to ${s.to})` : ""}`);
  } else if (cmd === "ack") {
    const role = rest[1] ?? me();
    if (!role || !rest[0]) throw new Error("usage: ack <id> [ROLE]");
    ack(role, rest[0]);
    console.log(`read ${rest[0]}`);
  } else if (cmd === "posts") {
    const limit = Number(flag("--limit") ?? 30);
    const ps = posts(undefined, { role: args[1], limit });
    console.log(ps.length ? ps.map(formatPost).join("\n") : "no posts");
  } else {
    throw new Error("usage: mail.mjs send|inbox|status|ack|posts ...");
  }
} catch (e) {
  console.error(e.message);
  process.exit(2);
}
