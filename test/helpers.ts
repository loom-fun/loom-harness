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

/**
 * A loom-distro.json holding one lab's fleet as it was hardcoded before it moved to config (devlab.lanes,
 * devlab.devices, releaseLanes, gpuLocks.refuse), under generic names: alpha (primary), beta (shared, P1/P2 only),
 * gamma (priority); devices igpu (default) and dgpu. `dir` roots the state, handoff and alert paths.
 */
export function fleetConfigRaw(dir: string): Record<string, any> {
  return {
    name: "alpha",
    commands: { build: "true", perf: "true" },
    metrics: { primary: "decode_tps" },
    devlab: {
      lanes: {
        alpha: {
          role: "primary",
          modelCard: "example-org/alpha-model-loom",
          evidenceLadder: true,
          closedDoors: [
            { pattern: "closedfam|cf8192", reason: "closed family (cf8192 runs out of memory)" },
            { pattern: "^s(?:08|09)[_-]", reason: "superseded standalone variant" },
          ],
          maxPending: 30,
          maxKbenchPending: 60,
          decodeFloors: { decode: 40.0, decode_2k: 28.0, decode_32k: 25.0 },
          kbenchDir: path.join(dir, "kbench_results"),
          kbenchConfirm: "wrapup|keepme",
        },
        beta: {
          role: "shared",
          stateDir: path.join(dir, "beta", ".loom-distro"),
          handoff: path.join(dir, "handoff-beta.md"),
          modelCard: "example-org/beta-model-loom",
          classes: ["P1", "P2"],
          labelRank: { "base-profile": 30, "beta-aa-cal": 25, "default-sampling-gates": 20 },
        },
        gamma: {
          role: "priority",
          stateDir: path.join(dir, "gamma", ".loom-distro"),
          handoff: path.join(dir, "handoff-gamma.md"),
          pinModelCard: true,
          tagDevice: true,
          labelRank: { "base-profile": 30, "beta-aa-cal": 25, "default-sampling-gates": 20 },
        },
      },
      devices: {
        igpu: { aliases: ["igpu-halo", "gfx1151"], runnerLabels: ["igpu-runner", "devlab-dispatch", "Linux", "self-hosted"] },
        dgpu: { aliases: ["radeon-dgpu", "gfx1201"], runnerLabels: ["self-hosted", "devlab-dispatch", "radeon-dgpu"] },
      },
    },
    releaseLanes: {
      alpha: {
        workspace: path.join(dir, "alpha"),
        llamaRef: "b1394",
        gateSteps: ["func:staging", "gates:staging:full", "determinism:staging:4:5"],
        maxSessionMin: 90,
        cardSessionsRequired: 3,
      },
      beta: {
        workspace: path.join(dir, "beta"),
        llamaRef: "b1371",
        gateSteps: ["func:staging", "gates:staging:full", "determinism:staging:4:5", "correctness:staging:prefix_reuse"],
        alert: { file: path.join(dir, "devlab-to-beta.md") },
        maxSessionMin: 45,
        cardSessionsRequired: 3,
      },
    },
    gpuLocks: {
      refuse: [{
        gpu: "local",
        match: "big[-_ .]?model|bm8",
        allow: "\\b(kbench|microbench|loom-benchmark|loom-test|synthetic|sliced|small[-_ ]?prog|compile[-_ ]?check)\\b",
        deny: "\\b(loom-serve|full[-_ ]?model|perf_decode|gates|card|e2e|serve_run|server|ab\\.mjs|abba)\\b",
        why: "the local GPU's host cannot hold the full big model; use it for kbench/loom-test (synthetic or sliced weights) or small compile checks only",
      }],
    },
  };
}

/** fleetConfigRaw written to `dir`/loom-distro.json. */
export function writeFleetConfig(dir: string): void {
  fs.writeFileSync(path.join(dir, "loom-distro.json"), JSON.stringify(fleetConfigRaw(dir), null, 2));
}
