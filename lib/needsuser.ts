/**
 * Changes that need the user (quality.needsUser): a design brief's "needs the user" items (a numerics or semantics
 * change: qwen35's WY-chunked GDN prefill breaks the g_gdn_recurrence ~ g_gdn_recurrence_pf twin) as rules. A trial that
 * matches one and measures better is not kept: it waits for the user (status "awaiting", pendingApproval; loom-pi approve
 * or decline), with its measurements. t68 was kept and nearly released at 13:59 because the lint's twin check compares
 * the twin kernels' own math, and t68 routed long prefills to new kernels (g_gdn_fa/fb) instead.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export interface NeedsUserRule {
  name: string;
  reason: string;
  /** Matched against the kernels the candidate launches and the champion does not. */
  kernels?: string;
  /** Matched against the env knobs the trial sets differently from the champion, to an enabled value (not ""/0/off/no/false). */
  env?: string;
  /** Matched against the trial's lever, hypothesis, mechanism and summary. */
  text?: string;
  /**
   * "numericGate" (user decision 2026-11-28, qwen36 WY GDN): the rule does not wait for the user. A matching win is held
   * until the strict numeric gate (quality.numericGate) has run on it (scripts/numeric-gate.mjs --trial), then kept; a
   * failure rejects it with the gate report; a check that cannot run keeps it held. Without quality.numericGate it waits
   * for the user as before.
   */
  until?: "numericGate";
}

/** Kernel names launched by a package's programs (kernel.launch @name). */
export function launchedKernels(pkg: string | undefined): Set<string> {
  const out = new Set<string>();
  if (!pkg) return out;
  const dir = path.join(pkg, "program");
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".loom"));
  } catch {
    return out;
  }
  for (const f of files) for (const m of fs.readFileSync(path.join(dir, f), "utf-8").matchAll(/kernel\.launch @([A-Za-z0-9_.]+)/g)) out.add(m[1]);
  return out;
}

const OFF = new Set(["", "0", "off", "no", "false"]);

export function needsUserMatch(
  rules: NeedsUserRule[] | undefined,
  t: { candPkg?: string; champPkg?: string; env?: Record<string, string>; champEnv?: Record<string, string>; text: string },
): { rule: NeedsUserRule; why: string } | undefined {
  if (!rules?.length) return undefined;
  let fresh: string[] | undefined;
  const newKernels = () => {
    if (!fresh) {
      const champ = launchedKernels(t.champPkg);
      fresh = [...launchedKernels(t.candPkg)].filter((k) => !champ.has(k)).sort();
    }
    return fresh;
  };
  // qwen35 t86 carried GDN_FUSED2=0 (off, so inert) from t68's freeze and was held for it.
  const knobs = Object.keys(t.env ?? {}).filter((k) => (t.env ?? {})[k] !== (t.champEnv ?? {})[k] && !OFF.has(String((t.env ?? {})[k]).trim().toLowerCase()));
  for (const rule of rules) {
    if (rule.kernels) {
      const re = new RegExp(rule.kernels);
      const hit = newKernels().filter((k) => re.test(k));
      if (hit.length) return { rule, why: `new kernels ${hit.slice(0, 4).join(", ")}` };
    }
    if (rule.env) {
      const re = new RegExp(rule.env);
      const hit = knobs.filter((k) => re.test(k));
      if (hit.length) return { rule, why: `knobs ${hit.slice(0, 4).join(", ")}` };
    }
    if (rule.text && new RegExp(rule.text, "i").test(t.text)) return { rule, why: "its description" };
  }
  return undefined;
}
