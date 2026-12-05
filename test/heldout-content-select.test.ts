// Follow-up (1): content-based selection for `when: "acceptance"` guards (`heldout`).
// Verifies that an off-by-default hook in `kit/draft/**` with 0 drafter/sampler kernel or code-object changes
// does NOT spuriously run `heldout`, while any real drafter kernel/code-object/control/knob/accMoved change DOES.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/heldout-content-select.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolveConfig, type LoomConfig } from "../lib/config.ts";
import { defaultRunner, type Runner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import type { Probe } from "../lib/gpu.ts";
import { drafterProgramChanged } from "../lib/kernelscope.ts";
import { Ledger } from "../lib/ledger.ts";
import { loomTry, type TrialDeps } from "../lib/trial.ts";

const quiet: Probe = {
  procs: async () => [],
  busy: () => [2],
  tempC: () => 50,
  exists: () => false,
  memAvailableBytes: () => 90 * 2 ** 30,
};

function writePkg(dir: string, opts: { attnBody?: string; dspBody?: string; dspSha?: string; controlBody?: string; draftDepth?: number }) {
  fs.mkdirSync(path.join(dir, "program"), { recursive: true });
  fs.writeFileSync(path.join(dir, "model.json"), JSON.stringify({ draft_depth: opts.draftDepth ?? 3 }));
  fs.writeFileSync(path.join(dir, "program", "control.loom"), opts.controlBody ?? "command.def @ctrl() {\n  return\n}\n");
  const llm =
    `kernel.def @g_ink_attn_split_span_q1() {\n  ${opts.attnBody ?? "// v1"}\n}\n` +
    `kernel.def @g_dsp_attn_split_full_v2() {\n  ${opts.dspBody ?? "// dsp v1"}\n}\n`;
  fs.writeFileSync(path.join(dir, "program", "llm.loom"), llm);
  fs.writeFileSync(
    path.join(dir, "llm.compile-report.json"),
    JSON.stringify({
      kernels: [
        { name: "g_ink_attn_split_span_q1", code_object_sha256: opts.attnBody ? "attn_v2" : "attn_v1" },
        { name: "g_dsp_attn_split_full_v2", code_object_sha256: opts.dspSha ?? "dsp_v1" },
      ],
    }),
  );
}

test("drafterProgramChanged: non-drafter kernel change -> false; drafter IR, code-object, control.loom, or draft_depth change -> true", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "drafter-content-"));
  try {
    const champ = path.join(tmp, "champ");
    writePkg(champ, {});

    // 1. Only target attention kernel changed -> drafter/sampler byte-identical -> false!
    const candTargetOnly = path.join(tmp, "cand_target");
    writePkg(candTargetOnly, { attnBody: "// coop-lds pos>=65536" });
    const r1 = drafterProgramChanged(champ, candTargetOnly);
    assert.equal(r1.changed, false);
    assert.equal(r1.checkedKernels, 1);
    assert.equal(r1.codeObjVerified, true);

    // 2. Drafter kernel IR changed -> true!
    const candDspIr = path.join(tmp, "cand_dsp_ir");
    writePkg(candDspIr, { dspBody: "// w12" });
    assert.equal(drafterProgramChanged(champ, candDspIr).changed, true);

    // 3. Drafter compiled code-object hash changed (even with same IR) -> true!
    const candDspCo = path.join(tmp, "cand_dsp_co");
    writePkg(candDspCo, { dspSha: "dsp_v2_recompiled" });
    assert.equal(drafterProgramChanged(champ, candDspCo).changed, true);

    // 4. control.loom changed -> true!
    const candCtrl = path.join(tmp, "cand_ctrl");
    writePkg(candCtrl, { controlBody: "command.def @ctrl() {\n  // changed\n}\n" });
    assert.equal(drafterProgramChanged(champ, candCtrl).changed, true);

    // 5. model.json draft_depth changed -> true!
    const candDepth = path.join(tmp, "cand_depth");
    writePkg(candDepth, { draftDepth: 4 });
    assert.equal(drafterProgramChanged(champ, candDepth).changed, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("loomTry: off-by-default hook in kit/draft/gen_dspark.py with identical drafter code objects skips heldout; real drafter knob runs heldout", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "loom-heldout-select-"));
  try {
    const ws = path.join(tmp, "ws");
    fs.mkdirSync(path.join(ws, "kit", "draft"), { recursive: true });
    fs.writeFileSync(path.join(ws, "kit", "draft", "gen_dspark.py"), "# v1\n");
    fs.writeFileSync(path.join(ws, "kit", "gen_inkling2.py"), "# v1\n");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: ws, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "t@t"], { cwd: ws, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "t"], { cwd: ws, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: ws, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: ws, stdio: "ignore" });

    const cfg: LoomConfig = resolveConfig(
      {
        noiseFloorPct: 1.0,
        commands: {
          build: "BUILD_CMD PKG={pkg}",
          perf: "PERF_PRIMARY PKG={pkg}",
          perfFocus: { long: "PERF_LONG PKG={pkg}" },
          gate: "GATE PKG={pkg}",
        },
        measure: {
          primary: ["dec_tps"],
          focusPrimary: { long: ["dec512k_proxy_tps"] },
          higherIsBetter: ["dec_tps", "dec512k_proxy_tps", "ho_tps"],
          minPairs: 3,
          maxPairs: 3,
          warm: false,
          guards: [
            {
              name: "heldout",
              command: "GUARD_HELDOUT PKG={pkg}",
              marginPct: 2.0,
              pairs: 3,
              when: "acceptance",
              blind: true,
              atLeastPct: { ho_tps: 0 },
              metrics: ["ho_tps"],
              acceptancePaths: ["kit/draft/**"],
              acceptanceKnobs: "^(DSPARK_|SPEC_)",
            },
          ],
        },
        rules: { loopLimit: 0 },
      },
      { cwd: ws },
    );

    let heldoutRuns = 0;
    let buildSeq = 0;
    let champPkg = "";
    const run: Runner = async (file, args) => {
      const full = `${file} ${args.join(" ")}`;
      if (full.includes("BUILD_CMD")) {
        const m = full.match(/PKG=([^\s'"]+)/);
        if (m) {
          const seq = ++buildSeq;
          if (seq === 1) writePkg(m[1], {});
          else if (seq === 2) writePkg(m[1], { attnBody: "// pos>=65536 target-only change" }); // drafter UNCHANGED!
          else writePkg(m[1], { attnBody: "// pos>=65536", dspBody: "// dsp v2", dspSha: "dsp_v2" });
        }
        return { code: 0, stdout: "built\n", stderr: "", timedOut: false, seconds: 0.01 };
      }
      if (full.includes("GUARD_HELDOUT")) {
        heldoutRuns++;
        const isChamp = Boolean(champPkg && full.includes(champPkg));
        return { code: 0, stdout: JSON.stringify({ ho_tps: isChamp ? 60.0 : 60.5 }) + "\n", stderr: "", timedOut: false, seconds: 0.01 };
      }
      const isChamp = Boolean(champPkg && full.includes(champPkg));
      if (full.includes("PERF_LONG")) {
        return { code: 0, stdout: JSON.stringify({ dec512k_proxy_tps: isChamp ? 17.3 : 24.5 }) + "\n", stderr: "", timedOut: false, seconds: 0.01 };
      }
      if (full.includes("GATE")) return { code: 0, stdout: JSON.stringify({ ok: 1 }) + "\n", stderr: "", timedOut: false, seconds: 0.01 };
      return { code: 0, stdout: JSON.stringify({ dec_tps: 60.0 }) + "\n", stderr: "", timedOut: false, seconds: 0.01 };
    };
    const deps: TrialDeps = {
      cfg,
      run,
      ledger: new Ledger(path.join(cfg.stateDir, "ledger.jsonl")),
      git: new Git(defaultRunner, ws),
      probe: quiet,
      sleep: async () => {},
    };

    await loomTry(deps, { lever: "baseline", exact: true, hypothesis: "baseline" });
    champPkg = JSON.parse(fs.readFileSync(path.join(cfg.stateDir, "state.json"), "utf8")).champion.pkg;

    // Trial 2: edits kit/draft/gen_dspark.py (off-by-default hook) + target kernel ONLY; drafter code object unchanged!
    fs.writeFileSync(path.join(ws, "kit", "draft", "gen_dspark.py"), "# v1 + off-by-default DSPARK_FULL_W12=0 hook\n");
    fs.writeFileSync(path.join(ws, "kit", "gen_inkling2.py"), "# v2 target coop-lds\n");
    const rNoHeldout = await loomTry(deps, {
      lever: "target-only-with-dormant-draft-hook",
      focus: "long",
      exact: true,
      hypothesis: "only target kernel changes; drafter code object identical",
    });
    assert.equal(rNoHeldout.status, "kept", rNoHeldout.summary);
    assert.equal(heldoutRuns, 0, "heldout MUST NOT run when drafter program/code object is byte-identical");

    // Trial 3: sets acceptance knob DSPARK_FULL_W12=1 (and changes drafter kernel) -> heldout MUST run!
    champPkg = JSON.parse(fs.readFileSync(path.join(cfg.stateDir, "state.json"), "utf8")).champion.pkg;
    fs.writeFileSync(path.join(ws, "kit", "draft", "gen_dspark.py"), "# v2 active drafter change\n");
    const rWithHeldout = await loomTry(deps, {
      lever: "active-drafter-change",
      focus: "long",
      exact: true,
      env: { DSPARK_FULL_W12: "1" },
      hypothesis: "drafter kernel changed",
    });
    assert.equal(rWithHeldout.status, "kept", rWithHeldout.summary);
    assert.ok(heldoutRuns > 0, "heldout MUST run when drafter kernel or acceptance knob changes");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("t253-style pure target far-attention kernel dispatch change inside llm_advance/llm_verify does NOT trigger drafterProgramChanged", () => {
  const mk = (extraLaunch: string, drafterLine: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t253-scope-"));
    fs.mkdirSync(path.join(dir, "program"), { recursive: true });
    fs.writeFileSync(path.join(dir, "program", "control.loom"), "// unchanged control\n");
    fs.writeFileSync(
      path.join(dir, "program", "llm.loom"),
      [
        `kernel.def export("g_dsp_attn_split_full_v2") @g_dsp_attn_split_full_v2(%n: index) { return }`,
        `kernel.def export("g_ink_attention_flash2_far") @g_ink_attention_flash2_far(%n: index) { return }`,
        `command.def public @llm_advance() launch() {\n  ${extraLaunch}\n  ${drafterLine}\n}`,
        `command.def public @llm_verify() launch() {\n  ${extraLaunch}\n  ${drafterLine}\n}`,
      ].join("\n"),
    );
    return dir;
  };
  const champ = mk("kernel.launch @g_ink_attention_flash2_far[%t]()", "kernel.launch @g_dfl_capture_hidden[%t]()");
  const candTargetOnly = mk("kernel.launch @g_ink_attention_flash2_far_sfirst[%t]()\n  kernel.launch @g_ink_attention_flash2_far_scont[%t]()", "kernel.launch @g_dfl_capture_hidden[%t]()");
  const candDrafterLine = mk("kernel.launch @g_ink_attention_flash2_far[%t]()", "kernel.launch @g_dfl_capture_hidden_v2[%t]()");
  try {
    assert.equal(drafterProgramChanged(champ, candTargetOnly).changed, false, "pure target flash2_far dispatch in llm_advance/llm_verify must NOT pull in heldout");
    assert.equal(drafterProgramChanged(champ, candDrafterLine).changed, true, "drafter capture line change in llm_advance/llm_verify MUST still pull in heldout");
  } finally {
    fs.rmSync(champ, { recursive: true, force: true });
    fs.rmSync(candTargetOnly, { recursive: true, force: true });
    fs.rmSync(candDrafterLine, { recursive: true, force: true });
  }
});
