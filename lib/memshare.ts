/**
 * Sharing GPU memory between a local agent model and the model under test.
 *
 * On this hardware GPU memory is system RAM, so a resident agent shrinks what the
 * model under test can use. `loom-serve --parameter_idle_ms` lets an agent
 * server give its weights back while idle (sessions and KV stay resident), so
 * usually the harness only has to *wait* for memory. If that is not enough, and a
 * stop command is configured, it falls back to stopping the agent server and, on
 * release, restarting it and replaying the last request so the prefix is cached
 * again. If neither works it refuses with the numbers instead of starting a load
 * that could take the machine down.
 *
 * Never kills by name: the agent server is stopped only by the configured command.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import type { Runner } from "./exec.ts";
import { shell } from "./platform.ts";
import type { Probe } from "./gpu.ts";
import type { Trace } from "./trace.ts";

const GiB = 2 ** 30;
const gib = (b?: number) => (b === undefined ? "?" : (b / GiB).toFixed(1));

export interface HttpResponse {
  status: number;
  text(): Promise<string>;
}
export type Http = (url: string, init?: { method?: string; body?: string; headers?: Record<string, string>; timeoutMs?: number }) => Promise<HttpResponse>;

export const defaultHttp: Http = (url, init = {}) =>
  fetch(url, { method: init.method, body: init.body, headers: init.headers, signal: AbortSignal.timeout(init.timeoutMs ?? 600_000) });

export interface MemDeps {
  cfg: LoomConfig;
  run: Runner;
  probe: Probe;
  sleep: (ms: number) => Promise<void>;
  trace?: Trace;
  http?: Http;
  /** The last request payload pi sent to the agent model, for cache warming. */
  lastPayload?: () => unknown;
  now?: () => number;
}

export interface LeaseReport {
  mode: "none" | "coexist" | "expired" | "swapped";
  waitedS: number;
  swapS?: number;
  warmS?: number;
  availBeforeGiB?: number;
  availAfterGiB?: number;
  note: string;
}

export type Acquired = { ok: true; report: LeaseReport; release: () => Promise<LeaseReport> } | { ok: false; reason: string };

/** What the model under test will commit, from its package's llm_config.json (`serve.committed_bytes`). */
export function readCommittedBytes(pkgDir: string | undefined): number | undefined {
  if (!pkgDir) return undefined;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(pkgDir, "llm_config.json"), "utf-8"));
    const n = Number(j?.serve?.committed_bytes);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

const statusUrl = (cfg: LoomConfig) => cfg.agent.statusUrl ?? `http://127.0.0.1:${cfg.agent.port}/v1/status`;

export async function acquireGpu(d: MemDeps, needBytes: number | undefined): Promise<Acquired> {
  const { cfg, probe, sleep } = d;
  const now = d.now ?? Date.now;
  const emit = (f: Record<string, unknown>) => d.trace?.emit("memshare", f);
  const none: LeaseReport = { mode: "none", waitedS: 0, note: "agent is remote; nothing to share" };
  if (cfg.agent.location !== "local") return { ok: true, report: none, release: async () => none };

  const need = (needBytes ?? (cfg.memory.testNeedGiB ? cfg.memory.testNeedGiB * GiB : 0)) + cfg.memory.headroomGiB * GiB;
  if (need <= cfg.memory.headroomGiB * GiB) {
    // Nothing known about what the test model needs: do not guess; run, and say so.
    const r: LeaseReport = { mode: "coexist", waitedS: 0, note: "model under test has no known memory need (set memory.testNeedGiB); not waiting for memory" };
    return { ok: true, report: r, release: async () => r };
  }
  const availBefore = probe.memAvailableBytes();
  if (availBefore === undefined) {
    const r: LeaseReport = { mode: "coexist", waitedS: 0, note: "MemAvailable unreadable; proceeding" };
    return { ok: true, report: r, release: async () => r };
  }
  if (availBefore >= need) {
    const r: LeaseReport = { mode: "coexist", waitedS: 0, availBeforeGiB: +gib(availBefore), note: `${gib(availBefore)} GiB free, need ${gib(need)}: agent and test model fit together` };
    emit({ phase: "coexist", availGiB: +gib(availBefore), needGiB: +gib(need) });
    return { ok: true, report: r, release: async () => r };
  }

  // 1. Wait for the agent's idle weights to expire.
  const t0 = now();
  let avail = availBefore;
  while (now() - t0 < cfg.memory.waitTimeoutS * 1000) {
    await sleep(5000);
    avail = probe.memAvailableBytes() ?? avail;
    if (avail >= need) {
      const waitedS = (now() - t0) / 1000;
      const r: LeaseReport = { mode: "expired", waitedS, availBeforeGiB: +gib(availBefore), availAfterGiB: +gib(avail), note: `waited ${waitedS.toFixed(0)}s for the agent's weights to expire (${gib(availBefore)} -> ${gib(avail)} GiB free)` };
      emit({ phase: "expired", waitedS, availBeforeGiB: +gib(availBefore), availAfterGiB: +gib(avail), needGiB: +gib(need) });
      return { ok: true, report: r, release: async () => r };
    }
  }
  const waitedS = (now() - t0) / 1000;

  // 2. Cold swap: stop the agent server with its own command, restart and warm it on release.
  if (cfg.agent.stopCmd && cfg.agent.startCmd) {
    const s0 = now();
    const [sp, sa] = shell(cfg.agent.stopCmd);
    const stop = await d.run(sp, sa, { timeoutMs: 120_000 });
    if (stop.code === 0) {
      let a2 = probe.memAvailableBytes() ?? avail;
      for (let i = 0; i < 24 && a2 < need; i++) {
        await sleep(5000);
        a2 = probe.memAvailableBytes() ?? a2;
      }
      if (a2 >= need) {
        const swapS = (now() - s0) / 1000;
        const report: LeaseReport = { mode: "swapped", waitedS, swapS, availBeforeGiB: +gib(availBefore), availAfterGiB: +gib(a2), note: `stopped the agent server (${gib(availBefore)} -> ${gib(a2)} GiB free); it will be restarted and warmed` };
        emit({ phase: "swap-out", waitedS, swapS, availAfterGiB: +gib(a2), needGiB: +gib(need) });
        return {
          ok: true,
          report,
          release: async () => {
            const out = await restartAndWarm(d);
            const full: LeaseReport = { ...report, ...out, note: `${report.note}; restarted in ${out.swapS?.toFixed(0)}s${out.warmS !== undefined ? `, warmed in ${out.warmS.toFixed(0)}s` : ""}` };
            emit({ phase: "swap-in", swapS: out.swapS, warmS: out.warmS });
            return full;
          },
        };
      }
      // The stop did not free enough: bring the agent back before refusing.
      await restartAndWarm(d).catch(() => undefined);
    }
  }
  const reason = `the model under test needs ${gib(need)} GiB free (including ${cfg.memory.headroomGiB} GiB headroom) and only ${gib(avail)} GiB is available after waiting ${waitedS.toFixed(0)}s. The local agent model is holding the rest. Start the agent server with --parameter_idle_ms so its weights are released while it waits, or configure agent.stopCmd and agent.startCmd to swap it. Nothing was started.`;
  emit({ phase: "refused", availGiB: +gib(avail), needGiB: +gib(need), waitedS });
  return { ok: false, reason };
}

async function restartAndWarm(d: MemDeps): Promise<Pick<LeaseReport, "swapS" | "warmS">> {
  const { cfg, sleep } = d;
  const now = d.now ?? Date.now;
  const http = d.http ?? defaultHttp;
  const s0 = now();
  const [stp, sta] = shell(cfg.agent.startCmd!);
  const start = await d.run(stp, sta, { timeoutMs: cfg.agent.startTimeoutS * 1000 });
  if (start.code !== 0) throw new Error(`agent start command failed: ${start.stderr.trim().slice(0, 300)}`);
  let ready = false;
  while (now() - s0 < cfg.agent.startTimeoutS * 1000) {
    try {
      const r = await http(statusUrl(cfg), { timeoutMs: 3000 });
      if (r.status === 200 && (await r.text()).includes('"ready"')) {
        ready = true;
        break;
      }
    } catch {
      // not up yet
    }
    await sleep(2000);
  }
  if (!ready) throw new Error(`the agent server did not become ready within ${cfg.agent.startTimeoutS}s`);
  const swapS = (now() - s0) / 1000;
  const payload = cfg.agent.warm ? (d.lastPayload?.() as Record<string, unknown> | undefined) : undefined;
  if (!payload) return { swapS };
  const w0 = now();
  try {
    await http(`http://127.0.0.1:${cfg.agent.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...payload, max_tokens: 1, stream: false, stream_options: undefined }),
      timeoutMs: 3600_000,
    });
  } catch {
    // A failed warm-up only costs the prefill on the next turn.
  }
  return { swapS, warmS: (now() - w0) / 1000 };
}
