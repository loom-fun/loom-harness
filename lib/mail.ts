// Mail between agents (proposal ~/.cache/loom-harness/proposal-messaging-20261126.md, phase 1 approved 2026-11-26):
// one mailbox per role under a shared root (default ~/.cache/loom-mail). A message is one immutable file written by its
// sender (<role>/mail/<id>.json); its recipient writes the receipts (<role>/receipts/<id>.json: delivered, read).
// Nobody edits another role's files. Mail carries no authority: approvals still come from the supervisor or the user.
// Mail to the Inkling agent goes through its workspace inbox (lib/inbox.ts), the path loom-pi tell already uses.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { post as postToInbox } from "./inbox.ts";

export interface Mail {
  id: string;
  from: string;
  to: string;
  urgent: boolean;
  text: string;
  refs?: string[];
  sentAt: string;
}

export interface Receipt {
  delivered?: string;
  read?: string;
}

/**
 * The mail root: $LOOM_MAIL_ROOT, else ~/.cache/loom-mail, one level down per project when $LOOM_MAIL_PROJECT is set
 * (projects/<name>; loom-pi pane new sets it to the herdr workspace). A project's lanes only see each other: a post to
 * "all" in qwen4 woke every ds41dual lane too (2026-12-10, ~1,400 deliveries in a day, each one a turn). Messages
 * between projects go overseer to overseer.
 */
export function mailRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.LOOM_MAIL_ROOT) return env.LOOM_MAIL_ROOT;
  const base = path.join(os.homedir(), ".cache", "loom-mail");
  return env.LOOM_MAIL_PROJECT ? path.join(base, "projects", env.LOOM_MAIL_PROJECT.replace(/[^\w.-]/g, "_")) : base;
}
const dirOf = (root: string, role: string, kind: "mail" | "receipts") => path.join(root, role.replace(/[^\w.-]/g, "_"), kind);
const writeAtomic = (file: string, data: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  fs.renameSync(tmp, file);
};
const read = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
  } catch {
    return undefined;
  }
};

/**
 * Roles whose mail goes to a workspace inbox instead (the agent's supervise extension delivers it at a turn boundary):
 * {neon: {workspace}} in <root>/roles.json.
 */
export function inboxRoles(root = mailRoot()): Record<string, { workspace: string }> {
  const all = read<Record<string, unknown>>(path.join(root, "roles.json")) ?? {};
  return Object.fromEntries(Object.entries(all).filter(([k, v]) => k !== "panes" && !!(v as { workspace?: string })?.workspace)) as Record<string, { workspace: string }>;
}

let seq = 0;

/** This session's role: $LOOM_MAIL_ROLE, else its tmux or herdr pane's entry in <root>/roles.json {"panes": {"%59": "harness", "w1:p2": "devtest"}}. */
export function myRole(root = mailRoot(), env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.LOOM_MAIL_ROLE) return env.LOOM_MAIL_ROLE;
  const panes = read<{ panes?: Record<string, string> }>(path.join(root, "roles.json"))?.panes ?? {};
  const pane = env.TMUX_PANE ?? env.HERDR_PANE_ID;
  return pane ? panes[pane] : undefined;
}

export function send(m: { from: string; to: string; text: string; urgent?: boolean; refs?: string[] }, root = mailRoot(), now = new Date()): Mail {
  if (!m.text.trim()) throw new Error("empty message");
  // Ids sort in send order: the time to the millisecond, then a sequence number for sends within one millisecond.
  seq = (seq + 1) % 10000;
  const mail: Mail = { id: `${now.toISOString().replace(/[-:.TZ]/g, "").slice(0, 17)}-${String(seq).padStart(4, "0")}-${m.from}-${crypto.randomBytes(3).toString("hex")}`, from: m.from, to: m.to, urgent: !!m.urgent, text: m.text, ...(m.refs?.length ? { refs: m.refs } : {}), sentAt: now.toISOString() };
  const inbox = inboxRoles(root)[m.to];
  if (inbox) {
    // The agent's own inbox: urgent mail is delivered at its next turn boundary; other mail rides on its next wake-up
    // (lib/inbox.ts "wake"), so a note does not wake an agent that is waiting on a trial or job.
    postToInbox(path.join(inbox.workspace, ".loom-distro"), mail.text, { when: mail.urgent ? "now" : "wake", from: mail.from });
    writeAtomic(path.join(dirOf(root, m.to, "receipts"), `${mail.id}.json`), { delivered: now.toISOString(), via: "workspace inbox" });
  }
  writeAtomic(path.join(dirOf(root, m.to, "mail"), `${mail.id}.json`), mail);
  return mail;
}

export function receipt(role: string, id: string, root = mailRoot()): Receipt {
  return read<Receipt>(path.join(dirOf(root, role, "receipts"), `${id}.json`)) ?? {};
}

function mark(role: string, id: string, field: "delivered" | "read", root: string, now: Date): void {
  const r = receipt(role, id, root);
  if (r[field]) return;
  writeAtomic(path.join(dirOf(root, role, "receipts"), `${id}.json`), { ...r, [field]: now.toISOString(), ...(field === "read" && !r.delivered ? { delivered: now.toISOString() } : {}) });
}

export const markDelivered = (role: string, id: string, root = mailRoot(), now = new Date()) => mark(role, id, "delivered", root, now);
export const ack = (role: string, id: string, root = mailRoot(), now = new Date()) => mark(role, id, "read", root, now);

/** A role's mail, oldest first; undelivered only when asked. */
export function inbox(role: string, o: { undelivered?: boolean; unread?: boolean } = {}, root = mailRoot()): Mail[] {
  const d = dirOf(root, role, "mail");
  let files: string[] = [];
  try {
    files = fs.readdirSync(d).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }
  return files
    .map((f) => read<Mail>(path.join(d, f)))
    .filter((m): m is Mail => !!m)
    .filter((m) => (!o.undelivered || !receipt(role, m.id, root).delivered) && (!o.unread || !receipt(role, m.id, root).read));
}

/** Where a message stands: posted, delivered (injected into the recipient's session) or read (acknowledged). */
export function status(id: string, root = mailRoot()): { to?: string; state: "unknown" | "posted" | "delivered" | "read" } {
  let roles: string[] = [];
  try {
    roles = fs.readdirSync(root).filter((r) => fs.existsSync(path.join(root, r, "mail", `${id}.json`)));
  } catch {
    return { state: "unknown" };
  }
  const to = roles[0];
  if (!to) return { state: "unknown" };
  const r = receipt(to, id, root);
  return { to, state: r.read ? "read" : r.delivered ? "delivered" : "posted" };
}

/**
 * How a message reads in the recipient's session. Delivery marks it read: asking the agent to acknowledge each one
 * cost a turn per mail (1,931 `loom-pi mail ack` calls, 2026-12-06..10; docs/cost-analysis-2026-12.md, round 2).
 */
export const formatMail = (m: Mail) => `Mail from ${m.from}${m.urgent ? " (urgent)" : ""} [${m.id}]: ${m.text}${m.refs?.length ? `\nRefs: ${m.refs.join(", ")}` : ""}\n(Reply: loom-pi mail send ${m.from} "...")`;

/** Several messages as one injection (one turn, not one per mail). */
export const formatMailBatch = (ms: Mail[]) => (ms.length === 1 ? formatMail(ms[0]) : `${ms.length} messages:\n\n${ms.map(formatMail).join("\n\n")}`);

/* ------------------------------------------------------------------------------------------ */
/* posts: short coordination messages between lanes and mains (loom_post)                      */

export type PostKind = "request" | "result" | "blocker" | "fact";
export const POST_MAX_CHARS = 1500;

export interface Post {
  ts: string;
  from: string;
  to: string[];
  kind: PostKind;
  text: string;
  ids: string[];
}

/** Give a role its mailbox, so it is known (a post to it or to "all" reaches it) before anyone has written to it. */
export const register = (role: string, root = mailRoot()) => fs.mkdirSync(dirOf(root, role, "mail"), { recursive: true });

/** Every role with a mailbox or a workspace inbox under the root. */
export function knownRoles(root = mailRoot()): string[] {
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(root).filter((d) => fs.existsSync(path.join(root, d, "mail")) || fs.existsSync(path.join(root, d, "receipts")));
  } catch {
    // no mail yet
  }
  return [...new Set([...dirs, ...Object.keys(inboxRoles(root))])].sort();
}

/**
 * A post: one short message to some roles ("all": every known role but the sender), delivered as mail (non-urgent
 * mail rides on the addressee's next wake-up), and logged in <root>/posts.jsonl, the one place to read the traffic.
 * Instead of qwen38dual's HANDOFF.md: 2.3 MB, 915 entries of 2.1 KB median, 8-23% of each lane's generation spent on
 * coordination (/tmp/costan/perf-review.md item 6). Over POST_MAX_CHARS is refused: put the detail in a file and
 * name it.
 */
export function post(p: { from: string; to: string[]; kind: PostKind; text: string; urgent?: boolean }, root = mailRoot(), now = new Date()): Post {
  const text = p.text.trim();
  if (!text) throw new Error("empty post");
  if (text.length > POST_MAX_CHARS) throw new Error(`a post is at most ${POST_MAX_CHARS} characters (this one is ${text.length}): put the detail in a file and name it in the post`);
  const known = knownRoles(root);
  const to = p.to.includes("all") ? known.filter((r) => r !== p.from) : [...new Set(p.to)];
  if (!to.length) throw new Error("nobody to post to: name roles (e.g. kernels, system) or all");
  const strangers = to.filter((r) => r !== "overseer" && !known.includes(r));
  if (strangers.length) throw new Error(`no role ${strangers.join(", ")} here (roles: ${known.join(", ") || "none"}): a post reaches your own project only; messages to another project go through your overseer`);
  const ids = to.map((r) => send({ from: p.from, to: r, text: `[${p.kind}] ${text}`, urgent: p.urgent }, root, now).id);
  const entry: Post = { ts: now.toISOString(), from: p.from, to, kind: p.kind, text, ids };
  fs.mkdirSync(root, { recursive: true });
  fs.appendFileSync(path.join(root, "posts.jsonl"), `${JSON.stringify(entry)}\n`);
  return entry;
}

/** Recent posts, newest last; with `role`, only those from or to it. */
export function posts(root = mailRoot(), o: { role?: string; limit?: number } = {}): Post[] {
  let lines: string[] = [];
  try {
    lines = fs.readFileSync(path.join(root, "posts.jsonl"), "utf-8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
  const all = lines.flatMap((l) => {
    try {
      return [JSON.parse(l) as Post];
    } catch {
      return [];
    }
  });
  return all.filter((p) => !o.role || p.from === o.role || p.to.includes(o.role)).slice(-(o.limit ?? 30));
}

export const formatPost = (p: Post) => `${p.ts.slice(5, 16).replace("T", " ")} [${p.kind}] ${p.from} -> ${p.to.join(",")}: ${p.text}`;

/* ------------------------------------------------------------------------------------------ */
/* mail folded into a submit verdict (docs/submit.md "Mail and locks while a submission runs")  */

/** Whether this process knows its mail project (extensions/mail.ts sets $LOOM_MAIL_PROJECT once herdr names it). */
export const mailReady = (env: NodeJS.ProcessEnv = process.env) => !!(env.LOOM_MAIL_PROJECT || env.LOOM_MAIL_ROOT || env.HERDR_ENV !== "1");

/**
 * The mail that arrived while a submission ran, as a few lines for its verdict (pure): the count and senders, urgent
 * mail in full, the rest cut to `cut` characters each (the whole message: loom-pi mail inbox --all).
 */
export function foldMailSummary(ms: Mail[], cut = 240): string {
  if (!ms.length) return "";
  const by = new Map<string, number>();
  for (const m of ms) by.set(m.from, (by.get(m.from) ?? 0) + 1);
  const one = (m: Mail) => {
    const t = m.text.replace(/\s+/g, " ").trim();
    return `- ${m.from}${m.urgent ? " (urgent)" : ""} [${m.id}]: ${m.urgent || t.length <= cut ? t : `${t.slice(0, cut)}...`}`;
  };
  return [`Mail while it ran (${ms.length}: ${[...by].map(([f, n]) => `${f} ${n}`).join(", ")}):`, ...ms.map(one), "(Whole messages: loom-pi mail inbox --all. Reply: loom-pi mail send ROLE \"...\")"].join("\n");
}

/** Take this role's undelivered mail for a verdict: marked delivered and read, as extensions/mail.ts would. */
export function takeMailForVerdict(role: string, root = mailRoot(), now = new Date()): Mail[] {
  const ms = inbox(role, { undelivered: true }, root);
  for (const m of ms) {
    markDelivered(role, m.id, root, now);
    ack(role, m.id, root, now);
  }
  return ms;
}
