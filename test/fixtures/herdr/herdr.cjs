// Fake herdr CLI for test/pane-cli.test.ts: appends each call to $FAKE_HERDR_LOG (one JSON array per line); agents and
// workspaces come from $FAKE_HERDR_AGENTS / $FAKE_HERDR_WORKSPACES (JSON). New tabs get pane w1:p7.
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_HERDR_LOG, `${JSON.stringify(args)}\n`);
const k = args.slice(0, 2).join(" ");
const out = (result) => console.log(JSON.stringify({ result }));
if (k === "agent list") out({ agents: JSON.parse(process.env.FAKE_HERDR_AGENTS || "[]") });
else if (k === "workspace list") out({ workspaces: JSON.parse(process.env.FAKE_HERDR_WORKSPACES || "[]") });
else if (k === "tab create") out({ root_pane: { pane_id: "w1:p7" } });
else if (k === "workspace create") out({ root_pane: { pane_id: "w2:p1" }, tab: { tab_id: "w2:t1" }, workspace: { workspace_id: "w2" } });
else if (k === "pane run") process.exit(0);
else out({});
