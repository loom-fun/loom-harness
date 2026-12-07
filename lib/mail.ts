// Mail between agents (proposal ~/.cache/loom-harness/proposal-messaging-20261126.md, phase 1 approved 2026-11-26):
// one mailbox per role under a shared root (default ~/.cache/loom-mail). A message is one immutable file written by its
// sender (<role>/mail/<id>.json); its recipient writes the receipts (<role>/receipts/<id>.json: delivered, read).
// Nobody edits another role's files. Mail carries no authority: approvals still come from the supervisor or the user.
// Mail to the Inkling agent goes through its workspace inbox (lib/inbox.ts), the path loom-pi tell already uses.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { post } from "./inbox.ts";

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

export const mailRoot = (): string => process.env.LOOM_MAIL_ROOT ?? path.join(os.homedir(), ".cache", "loom-mail");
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
    post(path.join(inbox.workspace, ".loom-distro"), mail.text, { when: mail.urgent ? "now" : "wake", from: mail.from });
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

/** How a message reads in the recipient's session. */
export const formatMail = (m: Mail) => `Mail from ${m.from}${m.urgent ? " (urgent)" : ""} [${m.id}]: ${m.text}${m.refs?.length ? `\nRefs: ${m.refs.join(", ")}` : ""}\n(Reply: loom-pi mail send ${m.from} "..."; acknowledge: loom-pi mail ack ${m.id})`;
