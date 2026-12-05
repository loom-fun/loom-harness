/**
 * The stable surface for packages built on loom-distro (for example an optional
 * package that leases remote test machines). Import from `loom-distro/api`.
 *
 * Only what is listed here is covered by compatibility: the Runner seam, the
 * config loader, the ledger and trace writers, and the shared trace handle.
 * Everything else under lib/ may change.
 */

export { loadConfig, resolveConfig, type LoomConfig } from "./config.ts";
export { defaultRunner, type RunOpts, type RunResult, type Runner } from "./exec.ts";
export { Ledger, type LedgerEntry } from "./ledger.ts";
export { getTrace, traceEmit } from "./shared.ts";
export { Trace, redact, type ArtifactRef, type TraceEvent } from "./trace.ts";
