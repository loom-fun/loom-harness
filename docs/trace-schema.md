# Trace schema (version 1)

Written by `extensions/trace.ts` (live) and `tools/trace.py import` (from pi session files);
read with `tools/trace.py` or `lib/trace.ts`. Directory: `<stateDir>/trace/` (default
`<workspace>/.loom-distro/trace/`).

```
events-YYYY-MM-DD.jsonl    append-only, one JSON object per line
artifacts/ab/<sha256>.gz   gzipped raw text, content addressed (sha of the redacted bytes)
imported-<session>.json    marker so an import runs once
```

Every event has `v` (schema version), `ts` (ISO), `seq` (per session, increasing), `session`
(pi session id), `type`. Strings are redacted (tokens, bearer headers, private keys) before they are
written. An *artifact reference* is `{sha, bytes, name, truncated?}`; `bytes` is the original size,
and `truncated` means only the head and tail of a file over 4 MB were stored.

| type | written when | fields |
|---|---|---|
| `session_start` | session starts | `reason`, `cwd`, `sessionFile`, `model`, `thinking`, `workspace`, `conditions {sdk, skills, rev, host, kernel, tempC}` |
| `user_input` | the user sends a message | `chars`, `preview` (2000 chars), `artifact` (full text if longer) |
| `turn` | an assistant response finished | `turn`, `model`, `thinking`, `stop`, `error`, `ms`, `usage {input, output, cacheRead, cacheWrite, cost}`, `ctxTokens` (input + cacheRead), `chars {thinking, text, args}`, `toolCalls [{id, name, argChars}]` |
| `tool_call` | a tool is about to run | `id`, `name`, `argChars`, `preview` (400 chars; the command for bash), `artifact` (full JSON arguments if longer), `parent` |
| `tool_result` | a tool finished | `id`, `name`, `isError`, `ms`, `outChars`, `preview` (600 chars), `artifact` (full output if longer), `parent` |
| `compaction` | context was compacted | `reason`, `fromExtension`, `tokensBefore`, `summaryChars`, `summary` (artifact) |
| `model_change` | model or thinking level changed | `model`, `thinking` |
| `session_end` | session shuts down | counts: `turns`, `toolCalls`, `toolErrors`, `outputTokens`, `argChars`, `compactions` |
| `stage` | a harness trial stage finished | `trial`, `name`, `ok`, `seconds`, `detail`, `artifact` (full stage output) |
| `decision` | the harness decided something | `trial`, `what` (kept, rejected, repeat, refused), `why`, numbers |
| `compaction_plan` | the compaction policy acted | `action` (checkpoint, compact, skip), `why`, `ctxTokens`, `turnsSince` |
| `trace_error` | a logging bug was swallowed | `message` |

Imported events carry `imported: true`.

Join `tool_call` to `tool_result` on `id`. Everything the analysis of the Inkling-2 session needed
(generation time, output tokens, long calls, failed edits, context growth, compaction cadence,
re-reads after compaction, time waiting in bash) is a query over `turn`, `tool_call`,
`tool_result` and `compaction`. `trace.py summary` reproduces `session-stats.py` exactly on the
same session (checked when the importer was written).
