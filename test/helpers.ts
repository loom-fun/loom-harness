import * as fs from "node:fs";
import * as net from "node:net";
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

/** A herdr server that answers from `answers` (method -> result, {error}, or a function of the params) and records every request. */
export async function fakeHerdr(answers: Record<string, any>) {
  const socket = path.join(tmp("herdr-"), "h.sock");
  const calls: Array<{ method: string; params: any }> = [];
  const server = net.createServer((c) => {
    let buf = "";
    c.on("data", (d) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const req = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        calls.push({ method: req.method, params: req.params });
        const a = typeof answers[req.method] === "function" ? answers[req.method](req.params) : answers[req.method];
        c.write(`${JSON.stringify(a?.error ? { id: req.id, error: a.error } : { id: req.id, result: a ?? { type: "ok" } })}\n`);
      }
    });
  });
  await new Promise<void>((r) => server.listen(socket, r));
  return { socket, calls, close: () => new Promise((r) => server.close(r)) };
}
