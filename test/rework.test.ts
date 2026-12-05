// Rework status + K=3 rebuild budget + ranker surfacing (User Addendum, 2026-12-01).
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/rework.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { formatCandidates, rankCandidates } from "../lib/creativity.ts";
import { Ledger } from "../lib/ledger.ts";
import { classifyReworkOutcome, openRework, openReworkItems, recordReworkAttempt } from "../lib/rework.ts";

test("split-outcome trial (e.g. t228 DFlash2 +13.5% dec32k / -3.8% dec64k) enters rework with K=3 budget and surfaces in ranker", () => {
  const cls = classifyReworkOutcome({
    dec32k_tps: { verdict: "better", deltaPct: 13.5 },
    dec64k_tps: { verdict: "worse", deltaPct: -3.8 },
  });
  assert.equal(cls.isRework, true);
  assert.equal(cls.bestWin?.metric, "dec32k_tps");
  assert.equal(cls.worstRegression?.metric, "dec64k_tps");

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rework-"));
  const cfg = resolveConfig({}, { cwd: ws });
  const ledger = new Ledger(cfg.ledgerPath);
  const rw = openRework(cfg.stateDir, {
    trial: "t228",
    title: "DFlash2 drafter routed below 36k",
    hotspot: "drafter",
    mechanism: "block-diffusion",
    gainMetric: "dec32k_tps",
    gainPct: 13.5,
    regressedMetric: "dec64k_tps",
    regressedPct: 3.8,
    suggestion: cls.suggestion!,
    falsifiedIf: "dec32k win vanishes under routing threshold",
  });

  // Surfaces at the top of rankCandidates() by expected value!
  const ranked = rankCandidates(cfg.stateDir, ledger, cfg);
  assert.equal(ranked[0]?.kind, "rework");
  assert.equal(ranked[0]?.id, rw.id);
  assert.match(formatCandidates(ranked), /rework rw1: DFlash2 drafter routed below 36k \(\+13\.5% dec32k_tps, regressed -3\.8% dec64k_tps; attempt 0\/3\)/);

  // Attempt 1 & 2 still regress -> stays OPEN (rework), NOT closed!
  const a1 = recordReworkAttempt(cfg.stateDir, rw.id, { trial: "t235", outcome: "still-regresses", detail: "dec64k -1.2%" });
  assert.equal(a1.shouldCloseDoor, false);
  assert.equal(openReworkItems(cfg.stateDir).length, 1);

  const a2 = recordReworkAttempt(cfg.stateDir, rw.id, { trial: "t236", outcome: "still-regresses", detail: "dec64k -0.9%" });
  assert.equal(a2.shouldCloseDoor, false);

  // Attempt 3 exhausts K=3 -> NOW closes!
  const a3 = recordReworkAttempt(cfg.stateDir, rw.id, { trial: "t237", outcome: "still-regresses", detail: "dec64k -0.8%" });
  assert.equal(a3.shouldCloseDoor, true);
  assert.equal(openReworkItems(cfg.stateDir).length, 0);
});

test("blind guard failure (deltaPct=NaN -> regressedPct=null) never crashes classifyReworkOutcome, rankCandidates, or formatCandidates", () => {
  const cls = classifyReworkOutcome({
    c4_512k_proxy_tps: { verdict: "better", deltaPct: 63.45 },
    "heldout:ho_tps": { verdict: "worse", deltaPct: Number.NaN },
  });
  assert.equal(cls.isRework, true);
  assert.equal(cls.bestWin?.metric, "c4_512k_proxy_tps");
  assert.equal(cls.worstRegression?.metric, "heldout:ho_tps");
  assert.equal(cls.worstRegression?.regressedPct, null);
  assert.match(cls.suggestion ?? "", /blind FAIL/);
  assert.doesNotMatch(cls.suggestion ?? "", /NaN/);

  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rework-blind-"));
  const cfg = resolveConfig({}, { cwd: ws });
  const ledger = new Ledger(cfg.ledgerPath);
  openRework(cfg.stateDir, {
    trial: "t235",
    title: "longctx-q1lds-kvo-kvi",
    hotspot: "g_ink_attn_split_span_q1",
    gainMetric: "c4_512k_proxy_tps",
    gainPct: 63.45,
    regressedMetric: "heldout:ho_tps",
    regressedPct: null,
    suggestion: cls.suggestion!,
    falsifiedIf: "still regresses heldout",
  });

  const ranked = rankCandidates(cfg.stateDir, ledger, cfg);
  assert.equal(ranked.length, 1);
  const formatted = formatCandidates(ranked);
  assert.match(formatted, /blind FAIL heldout:ho_tps/);
  assert.doesNotMatch(formatted, /NaN|null/);
});
