// Foreign dialogs a lane answers itself (lib/dialogs.ts): a fake ui shaped like pi's (select/confirm honour an
// AbortSignal) and a manual timer, no real time.
//
//   node --test test/dialogs.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_DISMISS_RULES, type Dismissed, usableRules, wrapUi } from "../lib/dialogs.ts";
import { resolveConfig } from "../lib/config.ts";

/** A dialog that waits for a key press or its signal, like pi's showExtensionSelector. */
function fakeUi() {
  const open: Array<{ title: string; answer: (v: any) => void }> = [];
  const wait = (title: string, opts: any, onAbort: any) =>
    new Promise<any>((resolve) => {
      if (opts?.signal?.aborted) return resolve(onAbort);
      opts?.signal?.addEventListener("abort", () => resolve(onAbort), { once: true });
      open.push({ title, answer: resolve });
    });
  const ui: any = {
    select: (title: string, _options: string[], opts?: any) => wait(title, opts, undefined),
    confirm: (title: string, _message: string, opts?: any) => wait(title, opts, false),
  };
  return { ui, open };
}

function timers() {
  const pending: Array<{ f: () => void; cleared: boolean }> = [];
  return {
    setTimer: (f: () => void) => {
      const t = { f, cleared: false };
      pending.push(t);
      return t;
    },
    clearTimer: (t: any) => {
      t.cleared = true;
    },
    fire: () => pending.filter((t) => !t.cleared).forEach((t) => t.f()),
    live: () => pending.filter((t) => !t.cleared).length,
  };
}

const flush = () => new Promise((r) => setImmediate(r));
const MEMORY_TITLE = "Remember this (shared with Claude Code)?\n\nThe lane uses gfx1151\n\nbody";

test("the memory capture's select is answered No after the timeout, once, with the dialog closed", async () => {
  const { ui, open } = fakeUi();
  const t = timers();
  const seen: Dismissed[] = [];
  assert.equal(wrapUi(ui, { enabled: true, afterS: 20, rules: DEFAULT_DISMISS_RULES }, { ...t, onDismiss: (d) => seen.push(d) }), true);
  assert.equal(wrapUi(ui, { enabled: true, afterS: 20, rules: DEFAULT_DISMISS_RULES }, { ...t, onDismiss: (d) => seen.push(d) }), false, "wrapped once");
  const r = ui.select(MEMORY_TITLE, ["Yes, save it", "No", "Chat about it"], { timeout: 120_000 });
  await flush();
  assert.equal(open.length, 1);
  t.fire();
  assert.equal(await r, "No");
  assert.deepEqual(seen, [{ kind: "select", title: MEMORY_TITLE, answer: "No" }]);
});

test("a person's answer before the timeout stands and nothing is logged; other dialogs are never touched", async () => {
  const { ui, open } = fakeUi();
  const t = timers();
  const seen: Dismissed[] = [];
  wrapUi(ui, { enabled: true, afterS: 20, rules: DEFAULT_DISMISS_RULES }, { ...t, onDismiss: (d) => seen.push(d) });
  const r = ui.select(MEMORY_TITLE, ["Yes, save it", "No", "Chat about it"]);
  await flush();
  open[0].answer("Yes, save it");
  assert.equal(await r, "Yes, save it");
  assert.equal(t.live(), 0, "its timer is cleared");
  // A dialog no rule names: no timer, the person decides.
  const other = ui.select("Approve this perf exemption?", ["Yes", "No"]);
  const c = ui.confirm("Delete the champion?", "really");
  await flush();
  assert.equal(t.live(), 0);
  t.fire();
  open[1].answer("Yes");
  open[2].answer(true);
  assert.equal(await other, "Yes");
  assert.equal(await c, true);
  assert.deepEqual(seen, []);
});

test("confirm rules answer a boolean; a rule whose answer is not an option is left alone; catch-all patterns are refused; off does nothing", async () => {
  const { ui } = fakeUi();
  const t = timers();
  const seen: Dismissed[] = [];
  wrapUi(ui, { enabled: true, afterS: 5, rules: [{ match: "^Update pi\\?", answer: false }, { match: "^Pick", answer: "Maybe" }] }, { ...t, onDismiss: (d) => seen.push(d) });
  const c = ui.confirm("Update pi?", "1.6 is out");
  await flush();
  t.fire();
  assert.equal(await c, false);
  assert.deepEqual(seen.map((d) => d.kind), ["confirm"]);
  ui.select("Pick one", ["a", "b"]);
  assert.equal(t.live(), 0, "Maybe is not an option: no timer");
  assert.deepEqual(usableRules([{ match: "", answer: "No" }, { match: ".*", answer: "No" }, { match: "(", answer: "No" }, { match: "^Remember", answer: "No" }]).map((r) => r.match), ["^Remember"]);
  const off = fakeUi();
  assert.equal(wrapUi(off.ui, { enabled: false, afterS: 5, rules: DEFAULT_DISMISS_RULES }, { onDismiss: () => {} }), false);
});

test("config: on by default, 20 s (under supervise.dialogAfterS), the memory capture rule; loom-distro.json overrides", () => {
  const d = resolveConfig({}, { cwd: "/w" });
  assert.equal(d.dismissDialogs.enabled, true);
  assert.ok(d.dismissDialogs.afterS < d.supervise.dialogAfterS);
  assert.ok(usableRules(d.dismissDialogs.rules)[0].re.test("Remember this (pi only)?\n\nx"));
  assert.equal(resolveConfig({ dismissDialogs: { enabled: false } }, { cwd: "/w" }).dismissDialogs.enabled, false);
});
