/**
 * Which kernels a change touches, from the two packages' Loom source, so a guard whose workload runs none of them
 * can be skipped (it cannot move). Conservative by construction: any difference outside kernel bodies (host code,
 * configs, templates, weights, the model or tokenizer files) means "everything may have changed".
 *
 * A package's program/*.loom files are sequences of top-level definitions, each starting at column 0
 * (`kernel.def export("name") @name(...) {`, `func.def inline @helper(...)`, `config.decl ...`) and ending with a
 * column-0 `}`. A changed inline helper changes every kernel that calls it, directly or through other helpers.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

interface Block {
  kind: string;
  name: string;
  text: string;
}

export function loomBlocks(text: string): Map<string, Block> {
  const out = new Map<string, Block>();
  const lines = text.split("\n");
  const braces = (l: string) => {
    const code = l.replace(/\/\/.*$/, "").replace(/"(?:[^"\\]|\\.)*"/g, "");
    return (code.match(/\{/g)?.length ?? 0) - (code.match(/\}/g)?.length ?? 0);
  };
  let i = 0;
  let anon = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim() || /^\s/.test(l) || l.startsWith("//")) {
      i++;
      continue;
    }
    // A definition runs from its column-0 line until its braces balance (a signature may span several lines).
    const start = i;
    let depth = braces(l);
    let opened = depth > 0;
    // The signature: up to the line that opens the body (or the whole definition when it has none).
    let sigEnd = opened ? i : -1;
    while (i + 1 < lines.length && (depth > 0 || (!opened && /^\s/.test(lines[i + 1]) && lines[i + 1].trim()))) {
      i++;
      depth += braces(lines[i]);
      if (depth > 0 && !opened) {
        opened = true;
        sigEnd = i;
      }
    }
    const head = lines.slice(start, (sigEnd < 0 ? i : sigEnd) + 1).join(" ");
    const kind = l.split(/\s/)[0];
    // The definition's own name: the last @name followed by "(" (not target(@device)), else the first @name.
    const named = [...head.matchAll(/@([A-Za-z0-9_.]+)\s*\(/g)].map((m) => m[1]);
    const name = named.at(-1) ?? /@([A-Za-z0-9_.]+)/.exec(l)?.[1] ?? `#${anon++}`;
    // Two definitions with the same kind and name (overloads, per-target variants) are kept apart, in order.
    let key = `${kind} ${name}`;
    for (let n = 2; out.has(key); n++) key = `${kind} ${name} #${n}`;
    out.set(key, { kind, name, text: lines.slice(start, i + 1).join("\n") });
    i++;
  }
  return out;
}

/** Code kernels call (inline functions, target-low fragments): a change reaches every kernel that calls it. */
const isHelper = (b: Block) => (b.kind === "func.def" && /^func\.def inline /.test(b.text)) || b.kind === "low.func.def";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

function files(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...files(p, base));
    else if (e.isFile() && !e.name.endsWith(".log")) out.push(path.relative(base, p));
  }
  return out.sort();
}

/** The kernels that differ between two packages, or why the change is not local to kernels. */
export function changedKernels(champPkg: string, candPkg: string): { kernels: string[] } | { notLocal: string } {
  let a: string[];
  let b: string[];
  try {
    a = files(champPkg);
    b = files(candPkg);
  } catch (e) {
    return { notLocal: `cannot read the packages (${(e as Error).message})` };
  }
  if (a.join("\n") !== b.join("\n")) return { notLocal: "the packages have different files" };
  const kernels = new Set<string>();
  const helpers = new Set<string>();
  const kernelText = new Map<string, string>();
  const helperText = new Map<string, string>();
  const hostText: string[] = [];
  for (const f of a) {
    const x = fs.readFileSync(path.join(champPkg, f));
    const y = fs.readFileSync(path.join(candPkg, f));
    const isProgram = f.startsWith(`program${path.sep}`) && f.endsWith(".loom");
    const same = sha(x) === sha(y);
    if (!same && !isProgram) return { notLocal: `${f} differs` };
    if (!isProgram) continue;
    const by = loomBlocks(y.toString("utf-8"));
    for (const blk of by.values()) {
      if (blk.kind === "kernel.def") kernelText.set(blk.name, blk.text);
      else if (isHelper(blk)) helperText.set(blk.name, blk.text);
      else if (blk.kind === "command.def" || blk.kind === "func.def") hostText.push(blk.text);
    }
    if (same) continue;
    const bx = loomBlocks(x.toString("utf-8"));
    if ([...bx.keys()].join("\n") !== [...by.keys()].join("\n")) return { notLocal: `${f}: definitions were added, removed or reordered` };
    for (const [key, blk] of by) {
      if (bx.get(key)!.text === blk.text) continue;
      if (blk.kind === "kernel.def") kernels.add(blk.name);
      else if (isHelper(blk)) helpers.add(blk.name);
      else return { notLocal: `${f}: ${key} changed (not a kernel body)` };
    }
  }
  // A changed inline helper changes its callers: helpers that call it, and the kernels that call any of those.
  const calls = (text: string, name: string) => new RegExp(`@${name.replace(/[.]/g, "\\.")}\\b`).test(text);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [h, text] of helperText) {
      if (!helpers.has(h) && [...helpers].some((c) => c !== h && calls(text, c))) {
        helpers.add(h);
        grew = true;
      }
    }
  }
  for (const [k, text] of kernelText) if ([...helpers].some((h) => calls(text, h))) kernels.add(k);
  // A changed helper that host code calls reaches beyond kernels.
  if (helpers.size && hostText.some((t) => [...helpers].some((h) => calls(t, h)))) return { notLocal: `a changed helper (${[...helpers].slice(0, 3).join(", ")}) is also called by host code` };
  return { kernels: [...kernels].sort() };
}

/**
 * Read per-kernel compiled code object hashes from any `*.compile-report.json` or `program/*.{hsaco,co}` files
 * in a package directory. Returns `undefined` when the package carries no compiled code-object metadata.
 */
function readCodeObjectHashes(pkgDir: string, relFiles: string[]): Map<string, string> | undefined {
  const out = new Map<string, string>();
  let foundAny = false;
  for (const f of relFiles) {
    const full = path.join(pkgDir, f);
    if (f.endsWith(".compile-report.json")) {
      foundAny = true;
      try {
        const j = JSON.parse(fs.readFileSync(full, "utf-8")) as Record<string, any>;
        const entries = Array.isArray(j.kernels) ? j.kernels : Array.isArray(j.codeObjects) ? j.codeObjects : [];
        for (const e of entries) {
          const name = typeof e?.name === "string" ? e.name.replace(/^@/, "") : undefined;
          const h = e?.code_object_sha256 ?? e?.elf_sha256 ?? e?.isa_sha256 ?? e?.binary_sha256 ?? e?.hash ?? e?.sha256;
          if (name && typeof h === "string" && h.length > 0) out.set(name, h);
        }
      } catch {
        // Unparseable compile report -> caller treats missing entries conservatively as non-identical.
      }
    } else if (f.startsWith(`program${path.sep}`) && (f.endsWith(".hsaco") || f.endsWith(".co"))) {
      foundAny = true;
      const name = path.basename(f).replace(/\.(hsaco|co)$/, "");
      out.set(name, sha(fs.readFileSync(full)));
    }
  }
  return foundAny ? out : undefined;
}

/**
 * Tightened Fix 3 verifier: prove that EVERY kernel in `dispatchedKernels` has byte-identical compiled code objects
 * (when compile-report / HSACO hashes are present) AND byte-identical Loom IR + transitive inline helpers between
 * `champPkg` and `candPkg`, and that all non-program package files (weights, configs, tokenizer) are byte-identical.
 *
 * Used for context-gated changes implemented as a *separate* kernel selected by position (so `changedKernels` returns
 * `notLocal` due to the added kernel + host dispatch branch). A `pos >= N` branch added *inside* a shared kernel that
 * the short workload also dispatches fails this check and MUST run the short guard as normal.
 */
export function verifyDispatchedKernelsIdentical(
  champPkg: string,
  candPkg: string,
  dispatchedKernels: ReadonlySet<string>,
): { identical: true; checked: number; codeObjVerified: boolean } | { identical: false; reason: string } {
  if (!dispatchedKernels.size) return { identical: false, reason: "no dispatched kernels known for workload" };
  let a: string[];
  let b: string[];
  try {
    a = files(champPkg);
    b = files(candPkg);
  } catch (e) {
    return { identical: false, reason: `cannot read packages (${(e as Error).message})` };
  }
  const isCodeArtifact = (f: string) =>
    (f.startsWith(`program${path.sep}`) && (f.endsWith(".loom") || f.endsWith(".hsaco") || f.endsWith(".co"))) ||
    f.endsWith(".compile-report.json");

  // 1. All non-program/non-code-artifact files (weights, model.json, tokenizer, etc.) must be byte-identical.
  const nonCodeA = a.filter((f) => !isCodeArtifact(f));
  const nonCodeB = b.filter((f) => !isCodeArtifact(f));
  if (nonCodeA.join("\n") !== nonCodeB.join("\n")) return { identical: false, reason: "non-program package files differ" };
  for (const f of nonCodeA) {
    if (sha(fs.readFileSync(path.join(champPkg, f))) !== sha(fs.readFileSync(path.join(candPkg, f)))) {
      return { identical: false, reason: `non-program file ${f} differs` };
    }
  }

  // 2. If compiled code-object metadata exists in either package, require byte-identical hashes for EVERY dispatched kernel.
  const coA = readCodeObjectHashes(champPkg, a);
  const coB = readCodeObjectHashes(candPkg, b);
  let codeObjVerified = false;
  if (coA || coB) {
    if (!coA || !coB) return { identical: false, reason: "compile-report / code-object metadata missing on one package" };
    for (const k of dispatchedKernels) {
      const ha = coA.get(k);
      const hb = coB.get(k);
      if (!ha || !hb) return { identical: false, reason: `missing compiled code-object hash for dispatched kernel ${k}` };
      if (ha !== hb) return { identical: false, reason: `compiled code object for dispatched kernel ${k} changed` };
    }
    codeObjVerified = true;
  }

  // 3. Parse all program/*.loom definitions in both packages and verify every dispatched kernel + transitive helpers.
  const collect = (pkgDir: string, relFiles: string[]) => {
    const kernels = new Map<string, string[]>();
    const helpers = new Map<string, string[]>();
    for (const f of relFiles) {
      if (!f.startsWith(`program${path.sep}`) || !f.endsWith(".loom")) continue;
      for (const blk of loomBlocks(fs.readFileSync(path.join(pkgDir, f), "utf-8")).values()) {
        if (blk.kind === "kernel.def") {
          const arr = kernels.get(blk.name) ?? [];
          arr.push(blk.text);
          kernels.set(blk.name, arr);
        } else if (isHelper(blk)) {
          const arr = helpers.get(blk.name) ?? [];
          arr.push(blk.text);
          helpers.set(blk.name, arr);
        }
      }
    }
    return { kernels, helpers };
  };
  const pa = collect(champPkg, a);
  const pb = collect(candPkg, b);

  const calls = (text: string, name: string) => new RegExp(`@${name.replace(/[.]/g, "\\.")}\\b`).test(text);
  const checkedHelpers = new Set<string>();
  const helperQueue: string[] = [];

  for (const k of dispatchedKernels) {
    const ka = pa.kernels.get(k);
    const kb = pb.kernels.get(k);
    if (!ka?.length || !kb?.length) return { identical: false, reason: `dispatched kernel ${k} missing from program/*.loom` };
    if (ka.length !== kb.length || ka.some((t, i) => sha(t) !== sha(kb[i]))) {
      return { identical: false, reason: `dispatched kernel ${k} IR body changed` };
    }
    for (const h of new Set([...pa.helpers.keys(), ...pb.helpers.keys()])) {
      if (!checkedHelpers.has(h) && ka.some((t) => calls(t, h))) {
        checkedHelpers.add(h);
        helperQueue.push(h);
      }
    }
  }
  while (helperQueue.length) {
    const h = helperQueue.shift()!;
    const ha = pa.helpers.get(h);
    const hb = pb.helpers.get(h);
    if (!ha?.length || !hb?.length || ha.length !== hb.length || ha.some((t, i) => sha(t) !== sha(hb[i]))) {
      return { identical: false, reason: `transitive helper ${h} called by a dispatched kernel changed` };
    }
    for (const next of new Set([...pa.helpers.keys(), ...pb.helpers.keys()])) {
      if (!checkedHelpers.has(next) && ha.some((t) => calls(t, next))) {
        checkedHelpers.add(next);
        helperQueue.push(next);
      }
    }
  }

  return { identical: true, checked: dispatchedKernels.size, codeObjVerified };
}

const DRAFTER_OR_SAMPLER_RE = /(?:^|_)(dsp|dflash|draft|mtp|sample|sampler)(?:_|$)/i;

const TARGET_FORWARD_CMDS = new Set(["llm_advance", "llm_verify"]);
const DRAFTER_OR_CAPTURE_LINE_RE = /(?:^|[^a-z0-9])(dsp|dfl|dspark|dflash|draft|sample|propose|accept|reject|verify|warm|carry|logits|capture)(?:[^a-z0-9]|$)/i;

function extractDrafterRelevantLines(text: string): string {
  return text
    .split("\n")
    .filter((ln) => DRAFTER_OR_CAPTURE_LINE_RE.test(ln))
    .join("\n");
}

/**
 * Content-based check for `when: "acceptance"` guards (e.g. `heldout`): returns `changed: false` ONLY when
 * every drafter/sampler kernel's compiled code object + Loom IR + transitive inline helpers, every host/control
 * definition (`control.loom`, `prepare.loom`, `storage.loom`, drafter `command.def`s, configs, rodata), every
 * drafter/capture/sampler line inside target `command.def`s (`llm_advance`, `llm_verify`), and every non-program
 * file (`draft_weights.loom`, `model.json`, parameters) are byte-identical between `champPkg` and `candPkg`.
 */
export function drafterProgramChanged(
  champPkg: string,
  candPkg: string,
): { changed: true; reason: string } | { changed: false; checkedKernels: number; codeObjVerified: boolean } {
  let a: string[];
  let b: string[];
  try {
    a = files(champPkg);
    b = files(candPkg);
  } catch (e) {
    return { changed: true, reason: `cannot read packages (${(e as Error).message})` };
  }
  const collectDrafterAndHost = (pkgDir: string, relFiles: string[]) => {
    const drafterKernels = new Set<string>();
    const hostSig = new Map<string, string>();
    for (const f of relFiles) {
      if (!f.startsWith(`program${path.sep}`) || !f.endsWith(".loom")) continue;
      const raw = fs.readFileSync(path.join(pkgDir, f), "utf-8");
      if (path.basename(f) !== "llm.loom") {
        // Any change in control.loom, prepare.loom, storage.loom, service.loom, etc. may change drafting/sampling.
        hostSig.set(f, sha(raw));
        continue;
      }
      for (const [key, blk] of loomBlocks(raw)) {
        if (blk.kind === "kernel.def") {
          if (DRAFTER_OR_SAMPLER_RE.test(blk.name)) drafterKernels.add(blk.name);
        } else if (!isHelper(blk)) {
          if (blk.kind === "command.def" && TARGET_FORWARD_CMDS.has(blk.name)) {
            // Pure target-model kernel dispatches inside llm_advance/llm_verify (e.g. t253 flash2_far_sfirst/scont)
            // do not alter drafting/sampling; hash only drafter/capture/sampler lines inside these target commands.
            hostSig.set(`${f}:${key}:drafter_lines`, sha(extractDrafterRelevantLines(blk.text)));
          } else {
            // Drafter commands (llm_dflash_warm*, llm_dflash_propose*), configs, rodata, etc. hashed in full.
            hostSig.set(`${f}:${key}`, sha(blk.text));
          }
        }
      }
    }
    return { drafterKernels, hostSig };
  };

  const ca = collectDrafterAndHost(champPkg, a);
  const cb = collectDrafterAndHost(candPkg, b);

  // 1. Any host/control/prepare/config program change -> conservative: run acceptance guard.
  const hostKeysA = [...ca.hostSig.keys()].sort();
  const hostKeysB = [...cb.hostSig.keys()].sort();
  if (hostKeysA.join("\n") !== hostKeysB.join("\n")) {
    return { changed: true, reason: "host/control definitions added, removed, or reordered" };
  }
  for (const k of hostKeysA) {
    if (ca.hostSig.get(k) !== cb.hostSig.get(k)) {
      return { changed: true, reason: `host/control definition ${k} changed` };
    }
  }

  // 2. Drafter/sampler kernel set must be non-empty and identical.
  const dkA = [...ca.drafterKernels].sort();
  const dkB = [...cb.drafterKernels].sort();
  if (!dkA.length && !dkB.length) {
    return { changed: true, reason: "no drafter/sampler kernels identified in program/*.loom (conservative)" };
  }
  if (dkA.join("\n") !== dkB.join("\n")) {
    return { changed: true, reason: "drafter/sampler kernel set changed" };
  }

  // 3. Reuse verifyDispatchedKernelsIdentical to verify compiled code objects + IR + transitive helpers + non-program files.
  const v = verifyDispatchedKernelsIdentical(champPkg, candPkg, ca.drafterKernels);
  if (!v.identical) return { changed: true, reason: v.reason };
  return { changed: false, checkedKernels: v.checked, codeObjVerified: v.codeObjVerified };
}

/** Which profile scenario a guard's workload corresponds to (perf_decode.py's options), or undefined if unknown. */
export function guardScenario(command: string, explicit?: string): string | undefined {
  if (explicit) return explicit;
  if (!/perf_decode\.py/.test(command)) return undefined;
  const ctx = /--context\s+([\d,]+)/.exec(command);
  const depth0 = /--depth\s+0\b/.test(command);
  // Several contexts are several workloads: no single profile stands for them.
  if (ctx) return ctx[1].includes(",") ? undefined : Number(ctx[1]) > 40_000 ? "long64k" : "long32k";
  if (/--part\s+c4\b/.test(command)) return "c4";
  if (/--part\s+prefill\b/.test(command)) return "pf8k";
  return depth0 ? "dec-d0" : "dec";
}
