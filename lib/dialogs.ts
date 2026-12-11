/**
 * Auto-answer a known foreign dialog in a harness lane (dismissDialogs; extensions/dialogs.ts).
 *
 * A lane runs in a pane nobody watches. A global extension's ctx.ui.select or ctx.ui.confirm there waits for a key
 * press: pi-distro's memory capture ("Remember this (shared with Claude Code)?", a select of "Yes, save it" / "No" /
 * "Chat about it") froze lanes until an overseer sent Down Enter. Every extension reads the same ctx.ui object (pi
 * core/extensions/runner.js: the getter returns runner.uiContext), so the harness wraps its select and confirm: a dialog
 * whose title matches a rule is answered with the rule's safe answer after afterS seconds, and closed through the
 * AbortSignal pi's dialogs honour. Only the listed dialogs; anything else (and the harness's own questions, which go
 * through loom_ask_user, not a dialog) is left to a person.
 */

export interface DismissRule {
  /** Regular expression on the dialog's title (its first line is enough). */
  match: string;
  /** For a select: the option to pick (must be one of the dialog's options). For a confirm: true or false. */
  answer: string | boolean;
}

export interface DismissCfg {
  enabled: boolean;
  afterS: number;
  rules: DismissRule[];
}

/** pi-distro's memory capture question (extensions/memory-capture.ts questionFor; DISCARD is "No"). */
export const DEFAULT_DISMISS_RULES: DismissRule[] = [{ match: "^Remember this \\((shared with Claude Code|pi only)\\)\\?", answer: "No" }];

/** The rules that may run: a pattern that matches every title (empty, ".*") is refused, it would answer anything. */
export function usableRules(rules: DismissRule[]): Array<DismissRule & { re: RegExp }> {
  const out: Array<DismissRule & { re: RegExp }> = [];
  for (const r of rules) {
    let re: RegExp;
    try {
      re = new RegExp(String(r.match));
    } catch {
      continue;
    }
    if (re.test("")) continue;
    out.push({ ...r, re });
  }
  return out;
}

export interface Dismissed {
  kind: "select" | "confirm";
  title: string;
  answer: string | boolean;
}

interface Ui {
  select?: (title: string, options: string[], opts?: any) => Promise<string | undefined>;
  confirm?: (title: string, message: string, opts?: any) => Promise<boolean>;
}

export interface WrapDeps {
  setTimer?: (f: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  onDismiss: (d: Dismissed) => void;
}

const WRAPPED = Symbol.for("loom-harness.dismissDialogs");

/**
 * Wrap `ui.select` and `ui.confirm` in place (once per ui object; pi may replace the object, so callers re-apply).
 * Returns true when it wrapped now.
 */
export function wrapUi(ui: Ui | undefined, cfg: DismissCfg, deps: WrapDeps): boolean {
  if (!ui || !cfg.enabled || (ui as any)[WRAPPED]) return false;
  const rules = usableRules(cfg.rules);
  if (!rules.length) return false;
  const setTimer = deps.setTimer ?? ((f, ms) => setTimeout(f, ms));
  const clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as any));
  const ruleFor = (title: string) => rules.find((r) => r.re.test(title));

  /** Run the dialog with a deadline: when it passes, close the dialog and answer for the user. */
  const guarded = async <T>(kind: Dismissed["kind"], title: string, answer: T, opts: any, run: (opts: any) => Promise<T>): Promise<T> => {
    const ac = new AbortController();
    let fired = false;
    const signal = opts?.signal ? AbortSignal.any([opts.signal, ac.signal]) : ac.signal;
    const t = setTimer(() => {
      fired = true;
      ac.abort();
    }, cfg.afterS * 1000);
    try {
      const r = await run({ ...(opts ?? {}), signal });
      if (!fired) return r;
      deps.onDismiss({ kind, title, answer: answer as any });
      return answer;
    } finally {
      clearTimer(t);
    }
  };

  const select = ui.select;
  if (select) {
    ui.select = (title, options, opts) => {
      const rule = ruleFor(title);
      if (!rule || typeof rule.answer !== "string" || !options.includes(rule.answer)) return select.call(ui, title, options, opts);
      return guarded("select", title, rule.answer as string | undefined, opts, (o) => select.call(ui, title, options, o));
    };
  }
  const confirm = ui.confirm;
  if (confirm) {
    ui.confirm = (title, message, opts) => {
      const rule = ruleFor(title);
      if (!rule || typeof rule.answer !== "boolean") return confirm.call(ui, title, message, opts);
      return guarded("confirm", title, rule.answer, opts, (o) => confirm.call(ui, title, message, o));
    };
  }
  (ui as any)[WRAPPED] = true;
  return true;
}
