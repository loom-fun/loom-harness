import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { RunOpts, RunResult, Runner } from "../lib/exec.ts";

export const tmp = (prefix = "loomd-") => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

/** A Runner that answers from a table keyed by `cmd args...` prefix and records every call. */
export function fakeRunner(handlers: Array<[RegExp, (args: string[], opts?: RunOpts) => Partial<RunResult> | Promise<Partial<RunResult>>]>) {
  const calls: Array<{ cmd: string; args: string[]; opts?: RunOpts }> = [];
  const run: Runner = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const line = [cmd, ...args].join(" ");
    for (const [re, fn] of handlers) {
      if (re.test(line)) {
        const r = await fn(args, opts);
        return { code: 0, stdout: "", stderr: "", timedOut: false, ...r };
      }
    }
    return { code: 127, stdout: "", stderr: `fakeRunner: no handler for ${line}`, timedOut: false };
  };
  return { run, calls };
}

export const sleepNone = async () => {};
