// Item 5: Sibling transfer ledger, algorithmic lever checklist, and retired leads/scouts/ranker defaults.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/siblings.test.ts

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { Ledger } from "../lib/ledger.ts";
import { algorithmicChecklist, formatAlgorithmicChecklist, formatSiblingLedger, siblingKeepsSince } from "../lib/siblings.ts";
import { formatStatus } from "../lib/status.ts";
import { tmp } from "./helpers.ts";

test("leads/scouts/ranker are retired by default while keeping data/config support", () => {
  const cfg = resolveConfig({}, { cwd: tmp("retire-") });
  assert.equal(cfg.leads.perDelivery, 0);
  assert.equal(cfg.leads.announce, false);
  assert.equal(cfg.ranker.enabled, false);
  assert.equal(cfg.supervise.autoScout, false);
});

test("siblingKeepsSince reads recent keeps from sibling workspaces, filters by sinceTs, and renders in formatStatus", () => {
  const sib = tmp("sib-qwen35-");
  const ws = tmp("ws-qwen36-");
  const sibCfg = resolveConfig({}, { cwd: sib });
  const sibLedger = new Ledger(sibCfg.ledgerPath);
  sibLedger.append({
    kind: "variant",
    label: "t153",
    verdict: "better",
    summary: "WARM_TAIL_ONLY=1 (+48% dec64k)",
    envDiff: { vs: "t150", set: { WARM_TAIL_ONLY: "1" }, removed: [] },
    metrics: { dec64k_tps: 56.0 },
    ts: "2026-11-30T10:00:00Z",
  } as any);
  sibLedger.append({
    kind: "variant",
    label: "t154",
    verdict: "rejected: worse",
    ts: "2026-11-30T11:00:00Z",
  } as any);

  const cfg = resolveConfig({ siblings: [sib] }, { cwd: ws });
  const keeps = siblingKeepsSince(cfg, "2026-11-30T09:00:00Z", Date.parse("2026-11-30T12:00:00Z"));
  assert.equal(keeps.length, 1);
  assert.equal(keeps[0].trial, "t153");
  assert.deepEqual(keeps[0].knobs, { WARM_TAIL_ONLY: "1" });
  const lines = formatSiblingLedger(keeps);
  assert.match(lines[0], /t153.*\[WARM_TAIL_ONLY=1\]/);

  // Nothing newer than 10:30 -> empty.
  assert.equal(siblingKeepsSince(cfg, "2026-11-30T10:30:00Z", Date.parse("2026-11-30T12:00:00Z")).length, 0);

  // formatStatus includes sibling keeps section cleanly.
  const ledger = new Ledger(cfg.ledgerPath);
  const statusText = formatStatus({ state: {}, ledger, siblingKeeps: lines, queueDepth: "backlog per GPU: local 1q" });
  assert.match(statusText, /sibling keeps \(transfer candidates\):/);
  assert.match(statusText, /WARM_TAIL_ONLY=1/);
  assert.match(statusText, /backlog per GPU: local 1q/);
});

test("algorithmicChecklist ranks high-leverage axes by end-to-end estimate for decode and prefill", () => {
  const dec = algorithmicChecklist({ scenario: "dec", championMetrics: { dec_acc: 0.45 }, draftDepth: 3 });
  assert.equal(dec[0].axis, "speculation", "speculation acceptance leads decode end-to-end estimate");
  assert.ok(dec.some((x) => x.axis === "skipped-work"));
  assert.ok(dec.some((x) => x.axis === "layout"));
  const text = formatAlgorithmicChecklist(dec);
  assert.match(text, /algorithmic lever checklist \(ranked by end-to-end estimate/);

  const pf = algorithmicChecklist({ scenario: "pf8k" });
  assert.equal(pf[0].axis, "scheduling", "prefill chunk/scheduling leads prefill end-to-end estimate");
  assert.ok(!pf.some((x) => x.axis === "speculation"), "speculation omitted on prefill scenario");
});
