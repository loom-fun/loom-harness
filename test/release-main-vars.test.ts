// Verify commands.release.main fills {evidence} and {devsha} placeholders from bench/main/<sha>/evidence.json.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/release-main-vars.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { Ledger } from "../lib/ledger.ts";
import { release, resolveMainEvidence } from "../lib/release.ts";
import { writeState } from "../lib/state.ts";

test("release main populates {evidence} and {devsha} from bench/main/<sha>/evidence.json and refuses if missing", async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "rel-main-"));
  const devSha = "2fb53eede00b42cafa6d658b4c557a926747379d";
  const cfg = resolveConfig(
    {
      commands: {
        release: {
          main: "echo --evidence {evidence} --dev-sha {devsha} --message-file {message}",
        },
      },
      releaseTree: { enabled: false },
    },
    { cwd: ws },
  );
  const ledger = new Ledger(cfg.ledgerPath);
  writeState(cfg.stateDir, {
    champion: { label: "t224", hash: "abc", commit: "deadbeef", env: {}, metrics: {}, ts: new Date().toISOString() },
  });
  ledger.append({ kind: "task", label: "finish", verdict: "PASS", evidence: "t224" });

  // Without evidence file -> refuses cleanly instead of throwing unknown placeholder
  const miss = await release(cfg, "main", { approved: true });
  assert.equal(miss.ok, false);
  assert.match(miss.text, /no main promotion evidence found/);

  // Create bench/main/<devSha>/evidence.json -> fills {evidence} and {devsha}!
  const evPath = path.join(ws, "bench", "main", devSha, "evidence.json");
  fs.mkdirSync(path.dirname(evPath), { recursive: true });
  fs.writeFileSync(evPath, JSON.stringify({ schema: "loom-main-evidence/1", dev_sha: devSha }));

  const resolved = resolveMainEvidence(cfg, ledger);
  assert.deepEqual(resolved, { devsha: devSha, evidence: evPath });

  let seenCmd = "";
  const ok = await release(cfg, "main", {
    approved: true,
    run: async (_p, args) => {
      seenCmd = args.join(" ");
      return { code: 0, stdout: '{"commit":"9999999999999999999999999999999999999999"}\n', stderr: "" };
    },
  });
  assert.equal(ok.ok, true, ok.text);
  assert.ok(seenCmd.includes(`--evidence ${evPath}`), seenCmd);
  assert.ok(seenCmd.includes(`--dev-sha ${devSha}`), seenCmd);
});
