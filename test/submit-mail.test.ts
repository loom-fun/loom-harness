// Routine work folded into loom_submit's verdict wakes (lib/submitmail.ts, docs/submit.md "Mail and locks while a
// submission runs"): mail held while a recipe item runs and summarised in its verdict; lock and queue waits said in the
// verdict; the lock's holder named when a candidate is queued. Temp dirs and a fake transport; no network, no herdr.
//
//   node --test test/submit-mail.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { loadConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { release, tryAcquire } from "../lib/gpulock.ts";
import { Ledger } from "../lib/ledger.ts";
import { type Mail, foldMailSummary, inbox, receipt, send } from "../lib/mail.ts";
import { enqueue, finish, takeNext } from "../lib/queue.ts";
import { submitRecipe } from "../lib/submit.ts";
import { foldedMail, mailHoldMin, recipeBusy } from "../lib/submitmail.ts";
import { processItem } from "../lib/submitrun.ts";
import { type StepRequest, type Transport, getTransport, loadTransports } from "../lib/transport.ts";
import { tmp } from "./helpers.ts";

const sh = (cwd: string, cmd: string) => {
  const r = spawnSync("bash", ["-c", cmd], { cwd, encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

const RECIPE = { transport: "boxjob", box: "box-a", candDir: "/box/{commit}", bench: { cmd: "bench {candDir} {pairs} {offset}", looks: [3], metrics: ["m"] } };

function workspace(submit: Record<string, unknown> = {}) {
  const ws = tmp("smail-ws-");
  sh(ws, "git init -q && mkdir src && echo v1 > src/k.txt && git add -A && git -c user.name=t -c user.email=t@t commit -qm base");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ws, source: ["src"], boxes: [{ name: "box-a", host: "u@box-a" }], submit: { recipes: { default: RECIPE }, ...submit } }));
  const cfg = loadConfig(ws);
  return { ws, cfg, ledger: new Ledger(cfg.ledgerPath), git: new Git(defaultRunner, ws, cfg.source) };
}

const mail = (from: string, text: string, urgent = false): Mail => ({ id: `id-${from}-${text.length}`, from, to: "lane", urgent, text, sentAt: "2026-12-10T00:00:00.000Z" });

test("the summary: count and senders, urgent mail whole, the rest cut", () => {
  assert.equal(foldMailSummary([]), "");
  const s = foldMailSummary([mail("overseer", "x".repeat(300), true), mail("kernels", "y".repeat(300)), mail("kernels", "short\n note")]);
  const lines = s.split("\n");
  assert.equal(lines[0], "Mail while it ran (3: overseer 1, kernels 2):");
  assert.equal(lines[1], `- overseer (urgent) [id-overseer-300]: ${"x".repeat(300)}`);
  assert.equal(lines[2], `- kernels [id-kernels-300]: ${"y".repeat(240)}...`);
  assert.equal(lines[3], "- kernels [id-kernels-11]: short note");
  assert.match(lines[4], /loom-pi mail inbox --all/);
});

test("mail waits longer only while a recipe item is in flight or its verdict waits for delivery", () => {
  const w = workspace();
  assert.equal(mailHoldMin(w.cfg), 120, "supervise.wakeMaxHoldMin by default");
  const item = { frozen: { trial: "t1", hash: "h", commit: "c", env: {}, submittedAt: new Date().toISOString() }, input: { lever: "l", recipe: "default" } } as any;
  enqueue(w.cfg.stateDir, item);
  assert.equal(recipeBusy(w.cfg), true);
  assert.equal(mailHoldMin(w.cfg), 240);
  assert.equal(mailHoldMin({ ...w.cfg, submit: { ...w.cfg.submit, foldMail: false } }), 120, "submit.foldMail off: as before");
  takeNext(w.cfg.stateDir);
  finish(w.cfg.stateDir, "t1", { trial: "t1", status: "kept", summary: "s" });
  assert.equal(recipeBusy(w.cfg), false, "a result without verdict.json is not a recipe verdict");
  fs.mkdirSync(path.join(w.cfg.stateDir, "submit", "t1"), { recursive: true });
  fs.writeFileSync(path.join(w.cfg.stateDir, "submit", "t1", "verdict.json"), "{}");
  assert.equal(recipeBusy(w.cfg), true, "its verdict is about to be delivered: the mail rides on it");
  const plain = workspace();
  enqueue(plain.cfg.stateDir, { ...item, input: { lever: "l" } });
  assert.equal(mailHoldMin(plain.cfg), 120, "a loom_try trial keeps the old hold");
});

test("a recipe verdict takes the role's undelivered mail (marked delivered and read); other results, helpers and foldMail off do not", () => {
  const w = workspace();
  const root = tmp("smail-root-");
  const env = { LOOM_MAIL_ROOT: root, LOOM_MAIL_ROLE: "lane" } as NodeJS.ProcessEnv;
  const a = send({ from: "kernels", to: "lane", text: "pinned the new kernel ABI" }, root);
  send({ from: "overseer", to: "lane", text: "after this one, try the tile idea", urgent: true }, root);
  assert.equal(foldedMail(w.cfg, "t9", env), "", "no verdict.json: a loom_try result");
  fs.mkdirSync(path.join(w.cfg.stateDir, "submit", "t9"), { recursive: true });
  fs.writeFileSync(path.join(w.cfg.stateDir, "submit", "t9", "verdict.json"), "{}");
  assert.equal(foldedMail({ ...w.cfg, submit: { ...w.cfg.submit, foldMail: false } }, "t9", env), "");
  assert.equal(foldedMail(w.cfg, "t9", { ...env, PI_SUBAGENT_DEPTH: "1" }), "", "a helper session never takes the role's mail");
  assert.equal(foldedMail(w.cfg, "t9", { LOOM_MAIL_ROLE: "lane", HERDR_ENV: "1" }), "", "the mail project is not known yet");
  const s = foldedMail(w.cfg, "t9", env);
  assert.match(s, /^Mail while it ran \(2: kernels 1, overseer 1\):\n- kernels \[.*\]: pinned the new kernel ABI\n- overseer \(urgent\) \[.*\]: after this one/);
  assert.ok(receipt("lane", a.id, root).delivered && receipt("lane", a.id, root).read);
  assert.equal(inbox("lane", { undelivered: true }, root).length, 0);
  assert.equal(foldedMail(w.cfg, "t9", env), "", "taken once");
});

test("the verdict says how long the run waited for the lock and in the queue; a queued reply names the lock's holder", async () => {
  const w = workspace();
  await loadTransports();
  const h = tryAcquire(w.cfg.stateDir, "box-a", { who: "other-lane", purpose: "long sweep", priority: "trial", timing: true });
  assert.ok(h.ok);
  fs.writeFileSync(path.join(w.ws, "src", "k.txt"), "v2\n");
  sh(w.ws, "git -c user.name=t -c user.email=t@t commit -qam cand");
  const t0 = Date.parse("2026-12-10T10:00:00Z");
  const sub = await submitRecipe({ cfg: w.cfg, ledger: w.ledger, git: w.git, run: defaultRunner, startRunner: () => {}, now: () => t0 }, { lever: "l", hypothesis: "h", family: "f", recipe: "default" }, sh(w.ws, "git rev-parse HEAD"));
  assert.match(sub.text, /The lock on box-a is held now \(other-lane: long sweep\): it queues; the result says how long it waited\. No need to poll gpu status\./);
  release(w.cfg.stateDir, "box-a", h.id);
  const sub2 = await submitRecipe({ cfg: w.cfg, ledger: w.ledger, git: w.git, run: defaultRunner, startRunner: () => {} }, { lever: "l2", hypothesis: "h", family: "f", recipe: "default", env: { K: "1" } }, sh(w.ws, "git rev-parse HEAD"));
  assert.doesNotMatch(sub2.text, /lock on box-a is held/);
  const pairs = (n: number) => Array.from({ length: n }, (_, k) => `LOOM_PAIR ${JSON.stringify({ order: k % 2 ? "BA" : "AB", champion: { m: 100 + k }, candidate: { m: (100 + k) * 1.04 } })}`).join("\n");
  const t: Transport = { name: "boxjob", async run(_c, req: StepRequest) { return { rc: 0, tail: req.stage === "bench" ? pairs(3) : "", files: {}, phases: {}, waitS: req.stage === "bench" ? 1800 : 0, holdS: 1 }; } };
  const item = takeNext(w.cfg.stateDir, process.pid, (it) => !!it.input.recipe)!;
  const r = await processItem({ cfg: w.cfg, ledger: w.ledger, git: w.git, transport: (n) => (n === "boxjob" ? t : getTransport(n)), sleep: async () => {}, now: () => t0 + 45 * 60_000 }, item);
  assert.match(r.summary, /note: waited 45 min in the queue before it started; waited 30 min for the lock on box-a \(1 step\(s\)\); the queue handled it, nothing to poll/);
  const v = JSON.parse(fs.readFileSync(path.join(w.cfg.stateDir, "submit", item.frozen.trial, "verdict.json"), "utf-8"));
  assert.match(v.waited, /30 min for the lock/);
});
