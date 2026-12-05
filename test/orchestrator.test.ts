// The event-driven orchestrator (lib/orchestrator.ts, redesign F2): off by default; a wake-up per batch of watched
// events with a cached prefix file and loom-pi as the only action; nothing pending costs nothing; an hourly cap; an
// audit timer; a failed wake-up keeps its events; decisions, and approval only on a recorded user decision. A fake
// runner stands in for claude; no API call.
//
//   node --test test/orchestrator.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { decidePending } from "../lib/approval.ts";
import { resolveConfig } from "../lib/config.ts";
import { emitEvent, readEvents } from "../lib/events.ts";
import { Ledger } from "../lib/ledger.ts";
import { recordDecision, wakeOnce } from "../lib/orchestrator.ts";
import { readState, updateState } from "../lib/state.ts";
import { fakeRunner, tmp } from "./helpers.ts";

const T0 = Date.parse("2026-11-25T04:00:00Z");
const at = (min: number) => () => new Date(T0 + min * 60_000);

function setup(orchestrator?: Record<string, unknown>, answer: { code?: number; stdout?: string } = {}) {
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(ws, "ORCHESTRATOR.md"), "Playbook: keep the queue in order.");
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "Rules: lossless only.");
  const cfg = resolveConfig({ workspace: ws, piModel: "gw/model-x", ...(orchestrator ? { orchestrator } : {}) }, { cwd: ws });
  const f = fakeRunner([[/^(pi|claude) /, () => ({ code: answer.code ?? 0, stdout: answer.stdout ?? "Looked at the kept trial.\n\nSaw t7 kept as a fix; told nobody, nothing needed." })]]);
  const deps = (min: number) => ({ cfg, run: f.run, status: () => "NOW\n  champion t7", now: at(min) });
  const log = () => (fs.existsSync(path.join(cfg.stateDir, "orchestrator.log")) ? fs.readFileSync(path.join(cfg.stateDir, "orchestrator.log"), "utf-8").trim().split("\n") : []);
  return { cfg, f, deps, log };
}

test("off by default: no wake-up", async () => {
  const s = setup();
  emitEvent(s.cfg, "kept", "t7 kept");
  assert.match((await wakeOnce(s.deps(0))).why, /orchestrator is off/);
  assert.equal(s.f.calls.length, 0);
});

test("a watched event wakes one pi call with the prefix file, orchestrator-guard, workspace memory, and a one-paragraph log", async () => {
  const claudeDir = tmp("claude-");
  const s = setup({ enabled: true });
  const { workspaceMemorySlug } = await import("../lib/workspacemem.ts");
  const memDir = path.join(claudeDir, "projects", workspaceMemorySlug(s.cfg.workspace), "memory");
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(memDir, "MEMORY.md"), "- [Policy](policy.md)\n");
  fs.writeFileSync(path.join(memDir, "policy.md"), "Never touch main without explicit approval.\n");
  const saved = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  try {
    emitEvent(s.cfg, "kept", "before the orchestrator started");
    assert.match((await wakeOnce(s.deps(0))).why, /started/);
    assert.equal(s.f.calls.length, 0, "events from before its start are not handled");
    emitEvent(s.cfg, "idle", "not a watched type");
    assert.equal((await wakeOnce(s.deps(1))).why, "nothing to do");
    emitEvent(s.cfg, "fix", "t7 q37: kept as a perf-exempt fix");
    const r = await wakeOnce(s.deps(2));
    assert.equal(r.why, "handled");
    assert.equal(s.f.calls.length, 1);
    const c = s.f.calls[0];
    assert.equal(c.cmd, "pi");
    assert.equal(c.opts?.env?.PI_SUBAGENT_DEPTH, "1");
    const args = c.args.join(" ");
    assert.match(args, /^--print --no-session -ne -nc -ns --no-mcp -e \S+orchestrator-guard\.ts --model gw\/model-x --thinking high --tools read,grep,find,ls,bash --append-system-prompt /);
    const prefix = path.join(s.cfg.stateDir, "orchestrator-prefix.md");
    assert.equal(c.args[c.args.indexOf("--append-system-prompt") + 1], prefix);
    const text = fs.readFileSync(prefix, "utf-8");
    assert.match(text, /You are the orchestrator[\s\S]*Playbook: keep the queue in order\.[\s\S]*Rules: lossless only\.[\s\S]*Workspace memory \(background — may be stale[\s\S]*Never touch main without explicit approval\./);
    assert.match(text, /Never invent goals, with one exception: a research proposal\n  event \(from a research round\) whose gain is at least 5% may be added as a goal/);
    assert.match(c.opts!.input!, /## State \(loom-pi status\)\n\nNOW\n {2}champion t7[\s\S]*fix: t7 q37: kept as a perf-exempt fix/);
    assert.doesNotMatch(c.opts!.input!, /not a watched type|before the orchestrator/, "the variable part has only what is new");
    assert.match(s.log()[0], /\[#\d+ fix\] Saw t7 kept as a fix; told nobody, nothing needed\.$/);
    const mtime = fs.statSync(prefix).mtimeMs;
    assert.equal((await wakeOnce(s.deps(3))).why, "nothing to do", "handled events are not seen again");
    emitEvent(s.cfg, "question", "which layout?");
    await wakeOnce(s.deps(4));
    assert.equal(fs.statSync(prefix).mtimeMs, mtime, "an unchanged prefix file is not rewritten");
    assert.equal(s.f.calls[1].args[s.f.calls[1].args.indexOf("--append-system-prompt") + 1], prefix);
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
  }
});

test("legacy bare orchestrator model ('opus') still invokes claude -p with 1h cache and tool allowlist", async () => {
  const s = setup({ enabled: true, model: "opus", effort: "high" });
  await wakeOnce(s.deps(0));
  emitEvent(s.cfg, "kept", "t7 kept");
  assert.equal((await wakeOnce(s.deps(1))).why, "handled");
  const c = s.f.calls[0];
  assert.equal(c.cmd, "claude");
  assert.equal(c.opts?.env?.CLAUDE_CODE_PROMPT_CACHE_TTL, "1h");
  const args = c.args.join(" ");
  assert.match(args, /^-p --model opus --effort high --no-session-persistence/);
  assert.match(args, /--allowedTools Read,Grep,Glob,Bash\(loom-pi tell:\*\),Bash\(loom-pi queue:\*\),.*Bash\(loom-pi release dev:\*\)/);
  assert.match(args, /--disallowedTools Bash\(loom-pi release main:\*\) --permission-prompts none --exclude-dynamic-system-prompt-sections/);
});

test("at most maxWakeupsPerHour; a failed wake-up keeps its events; the audit timer wakes it with nothing new", async () => {
  const s = setup({ enabled: true, maxWakeupsPerHour: 1, auditEveryH: 2 }, { code: 1 });
  await wakeOnce(s.deps(0));
  emitEvent(s.cfg, "stalled", "no progress on q19");
  assert.equal((await wakeOnce(s.deps(1))).why, "failed");
  assert.match(s.log()[0], /\[#\d+ stalled\] failed \(exit 1\)/);
  assert.match((await wakeOnce(s.deps(2))).why, /rate limit: 1 wake-ups in the last hour/);
  s.f.calls.length = 0;
  const ok = setup({ enabled: true, auditEveryH: 2 });
  await wakeOnce(ok.deps(0));
  assert.equal((await wakeOnce(ok.deps(60))).why, "nothing to do");
  assert.equal((await wakeOnce(ok.deps(121))).why, "handled", "the audit is due after auditEveryH");
  assert.match(ok.f.calls[0].opts!.input!, /\(scheduled audit\)/);
  assert.match(ok.log()[0], /\[-; audit\]/);
  // The failed batch is still pending once the hour passes.
  const again = await wakeOnce(s.deps(62));
  assert.equal(again.why, "failed", "retried (and failed again) with its events");
  assert.match(s.log().at(-1)!, /#\d+ stalled/);
});

test("loom-pi decide records a decision that wakes it; approve or decline by the orchestrator needs one naming the trial", async () => {
  const s = setup({ enabled: true });
  await wakeOnce(s.deps(0));
  updateState(s.cfg.stateDir, (st) => {
    st.champion = { label: "t2", hash: "h", metrics: {}, ts: "x" };
    st.pendingApproval = { t3: { trial: "t3", lever: "fix", reason: "correctness", deltas: "code_tps -7.49%", base: "t2", commit: "c", hash: "h3", pkg: "/p", metrics: {}, at: new Date(T0).toISOString() } };
  });
  const d = { cfg: s.cfg, git: {} as any, ledger: new Ledger(s.cfg.ledgerPath) };
  await assert.rejects(decidePending(d, "t3", "decline", "orchestrator"), /no recorded user decision to decline t3/);
  recordDecision(s.cfg, "approve t30 when ready", new Date(T0 + 60_000));
  await assert.rejects(decidePending(d, "t3", "decline", "orchestrator"), /no recorded user decision/, "another trial, another action");
  recordDecision(s.cfg, "Decline t3: we keep the champion", new Date(T0 + 120_000));
  assert.deepEqual(readEvents(s.cfg.stateDir).filter((e) => e.type === "decision").map((e) => e.text), ["the user decided: approve t30 when ready", "the user decided: Decline t3: we keep the champion"]);
  assert.match(await decidePending(d, "t3", "decline", "orchestrator"), /t3 declined/);
  assert.equal(readState(s.cfg.stateDir).pendingApproval?.t3, undefined);
  const r = await wakeOnce(s.deps(3));
  assert.equal(r.why, "handled");
  assert.match(s.f.calls.at(-1)!.opts!.input!, /Decline t3: we keep the champion \(new\)/);
});
