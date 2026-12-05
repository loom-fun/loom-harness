// Context-Cleanup Batch 1 (Items 1, 2, 4):
// 1. loom_status / loom_queue open/active default (all:true for history), env DIFF vs champion, verdicts capped ~160 chars;
// 2. compaction buildSummary enforces maxChars cleanly while keeping closed doors/findings/handoff & compact recent rows;
// 4. selectJobsForStatus keeps all running jobs + last 15 finished only.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/context-cleanup-b1.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { buildSummary } from "../lib/compaction.ts";
import { selectJobsForStatus, type JobStatus } from "../lib/jobs.ts";
import { capVerdict, formatEnvDiff, formatRow, Ledger } from "../lib/ledger.ts";
import { formatStatus } from "../lib/status.ts";
import { formatQueue, type WorkItem } from "../lib/workqueue.ts";

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test("Item 1: formatQueue defaults to open/active only (all:true for closed), formatRow diffs env & caps verdict ~160 chars", () => {
  const q: WorkItem[] = [
    { id: "q1", title: "old done", status: "done", addedAt: "2026-11-25T00:00:00Z" },
    { id: "q2", title: "old stopped", status: "stopped", addedAt: "2026-11-26T00:00:00Z" },
    { id: "q3", title: "active goal", status: "active", addedAt: "2026-12-01T00:00:00Z" },
    { id: "q4", title: "open goal", status: "open", addedAt: "2026-12-01T01:00:00Z" },
  ];
  const def = formatQueue(q);
  assert.equal(def.length, 3); // 2 open/active + 1 omitted count line
  assert.match(def[0], /q3 active goal/);
  assert.match(def[1], /q4 open goal/);
  assert.match(def[2], /2 closed\/stopped items omitted/);

  const all = formatQueue(q, { all: true });
  assert.equal(all.length, 4);

  const champEnv = { A: "1", B: "2", C: "3" };
  assert.equal(formatEnvDiff({ A: "1", B: "2", C: "3" }, champEnv), "");
  assert.equal(formatEnvDiff({ A: "1", B: "9", D: "4" }, champEnv), "B=9,D=4,-C");

  const longTb = "rejected: gate failed\nTraceback (most recent call last):\n" + "x".repeat(400);
  const capped = capVerdict(longTb, 160);
  assert.ok(capped.length <= 160);
  assert.ok(!capped.includes("\n"));

  const dir = tmp("st-");
  const ledger = new Ledger(path.join(dir, "exp.jsonl"));
  ledger.append({ kind: "variant", label: "t225", env: { A: "1", B: "2", C: "3", NEW_KNOB: "7" }, metrics: { dec_tps: 63.5 }, verdict: longTb });
  const row = formatRow(ledger.query({ kind: "variant" })[0], { championEnv: champEnv, maxVerdictChars: 160 });
  assert.ok(row.includes("{NEW_KNOB=7}"), row);
  assert.ok(!row.includes("A=1"), "must not repeat unchanged champion env vars");
  const st = formatStatus({
    state: { champion: { label: "t224", hash: "h", commit: "c", env: champEnv, metrics: { dec_tps: 63 }, ts: "" } },
    ledger,
    queue: formatQueue(q),
  });
  assert.ok(!st.includes("old done"));
  assert.ok(st.includes("{NEW_KNOB=7}"));
});

test("Item 2: buildSummary enforces maxChars strictly while keeping closedDoors, findings and handoff", () => {
  const dir = tmp("comp-");
  const ledger = new Ledger(path.join(dir, "exp.jsonl"));
  for (let i = 0; i < 20; i++) {
    ledger.append({ kind: "variant", label: `t${i}`, env: { K1: "1", K2: "2", EXTRA: String(i) }, metrics: { dec_tps: 60 }, verdict: "rejected: " + "z".repeat(300) });
  }
  ledger.append({ kind: "note", noteKind: "finding", text: "KEY FINDING: stride pad avoids 4096B aliasing" });
  ledger.append({ kind: "note", noteKind: "handoff", text: "HANDOFF: next steps 1, 2, 3" });

  const sum = buildSummary({
    userMessages: ["optimize inkling2 " + "u".repeat(2000)],
    queue: ["[>] q51 active item", "(29 closed/stopped items omitted; pass all: true for history)"],
    closedDoors: ["CLOSED DOOR: XOR LDS swizzle splits vec16"],
    ledger,
    champion: { label: "t224", metrics: { dec_tps: 63.7 }, env: { K1: "1", K2: "2" } },
    maxChars: 2400,
  });
  assert.ok(sum.length <= 2400, `expected <= 2400 chars, got ${sum.length}`);
  assert.ok(sum.includes("HANDOFF: next steps 1, 2, 3"), "handoff must survive");
  assert.ok(sum.includes("CLOSED DOOR: XOR LDS swizzle"), "closed doors must survive");
  assert.ok(sum.includes("KEY FINDING: stride pad"), "findings must survive");
  assert.ok(!sum.includes("Standing rules"), "must not include standing rules when omitted");
});

test("Item 4: selectJobsForStatus keeps all running jobs + last 15 finished jobs only", () => {
  const jobs: JobStatus[] = [];
  for (let i = 0; i < 3; i++) {
    jobs.push({ name: `run-${i}`, state: "running", seconds: 10, startedAt: `2026-12-01T10:0${i}:00Z` } as any);
  }
  for (let i = 0; i < 25; i++) {
    const min = String(i).padStart(2, "0");
    jobs.push({ name: `fin-${i}`, state: "done", exitCode: 0, seconds: 5, startedAt: `2026-12-01T09:${min}:00Z`, endedAt: `2026-12-01T09:${min}:05Z` } as any);
  }
  const { shown, omittedFinished } = selectJobsForStatus(jobs, 15);
  assert.equal(shown.length, 18); // 3 running + 15 newest finished
  assert.equal(omittedFinished, 10);
  assert.equal(shown[3].name, "fin-24"); // newest finished first
  assert.equal(shown[17].name, "fin-10");
});
