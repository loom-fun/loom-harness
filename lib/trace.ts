/**
 * Detailed, durable, queryable logs of what the harness and the agent did.
 *
 * Why this exists: the analysis that found the harness problems (long tool
 * calls, 17% failed edits, 373k mean context, 7.6 h in bash polling) had to be
 * reverse-engineered from a 15 MB pi session file. This layer records the same
 * facts as it goes, in a schema we own, so the next analysis is a query.
 *
 * Two stores under `<stateDir>/trace/`:
 *
 *   events-YYYY-MM-DD.jsonl   one JSON event per line, append-only, versioned
 *   artifacts/ab/<sha>.gz     raw outputs, content-addressed and gzipped
 *
 * Events are small and carry sizes, durations and a reference to the artifact
 * holding the full text, so scanning a month of events stays fast while nothing
 * is thrown away. Secrets are redacted before anything is written.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";

export const SCHEMA_VERSION = 1;

export interface ArtifactRef {
  sha: string;
  bytes: number;
  name: string;
  /** True when only the head and tail were stored. */
  truncated?: boolean;
}

export interface TraceEvent {
  v: number;
  ts: string;
  seq: number;
  session: string;
  type: string;
  [k: string]: unknown;
}

const REDACTIONS: Array<[RegExp, string]> = [
  [/hf_[A-Za-z0-9]{20,}/g, "hf_[REDACTED]"],
  [/\b(sk|rk|pk)-[A-Za-z0-9_-]{16,}/g, "$1-[REDACTED]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "gh_[REDACTED]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "AKIA[REDACTED]"],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, "$1[REDACTED]"],
  [/(authorization["']?\s*[:=]\s*["']?)[^\s"',}]{8,}/gi, "$1[REDACTED]"],
  [/((?:api[_-]?key|secret|token|passwd|password)["']?\s*[:=]\s*["']?)[^\s"',}]{6,}/gi, "$1[REDACTED]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED PRIVATE KEY]"],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of REDACTIONS) out = out.replace(re, rep);
  return out;
}

const ARTIFACT_CAP = 4 * 1024 * 1024;
const HEAD_KEEP = 1024 * 1024;

export interface TraceOptions {
  session: string;
  now?: () => Date;
}

export class Trace {
  readonly dir: string;
  readonly session: string;
  private readonly now: () => Date;
  private seq = 0;

  constructor(dir: string, opts: TraceOptions) {
    this.dir = dir;
    this.session = opts.session;
    this.now = opts.now ?? (() => new Date());
    fs.mkdirSync(path.join(dir, "artifacts"), { recursive: true });
  }

  private eventsFile(d: Date): string {
    return path.join(this.dir, `events-${d.toISOString().slice(0, 10)}.jsonl`);
  }

  /** Append an event. Strings in `fields` are redacted; the line is one atomic append. */
  emit(type: string, fields: Record<string, unknown> = {}): TraceEvent {
    const d = this.now();
    const safe = JSON.parse(redact(JSON.stringify(fields)));
    const ev: TraceEvent = { v: SCHEMA_VERSION, ts: d.toISOString(), seq: this.seq++, session: this.session, type, ...safe };
    fs.appendFileSync(this.eventsFile(d), JSON.stringify(ev) + "\n");
    return ev;
  }

  /** Store raw text or bytes and return a reference. Identical content is stored once. */
  artifact(name: string, content: string | Buffer): ArtifactRef {
    const raw = typeof content === "string" ? Buffer.from(redact(content), "utf-8") : content;
    const sha = createHash("sha256").update(raw).digest("hex");
    let stored = raw;
    let truncated = false;
    if (raw.length > ARTIFACT_CAP) {
      const marker = Buffer.from(`\n[... ${raw.length - ARTIFACT_CAP} bytes omitted by loom-distro ...]\n`);
      stored = Buffer.concat([raw.subarray(0, HEAD_KEEP), marker, raw.subarray(raw.length - (ARTIFACT_CAP - HEAD_KEEP))]);
      truncated = true;
    }
    const file = this.artifactPath(sha);
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, zlib.gzipSync(stored, { level: 6 }));
      fs.renameSync(tmp, file);
    }
    return { sha, bytes: raw.length, name, ...(truncated ? { truncated } : {}) };
  }

  artifactPath(sha: string): string {
    return path.join(this.dir, "artifacts", sha.slice(0, 2), `${sha}.gz`);
  }

  readArtifact(sha: string): string | undefined {
    try {
      return zlib.gunzipSync(fs.readFileSync(this.artifactPath(sha))).toString("utf-8");
    } catch {
      return undefined;
    }
  }

  /** Store `text` as an artifact only when it is longer than `inlineMax`; otherwise keep it in the event. */
  spill(name: string, text: string, inlineMax = 600): { preview: string; artifact?: ArtifactRef } {
    if (text.length <= inlineMax) return { preview: redact(text) };
    return { preview: redact(text.slice(0, inlineMax)), artifact: this.artifact(name, text) };
  }

  events(filter: { type?: string | string[]; session?: string; since?: string } = {}): TraceEvent[] {
    const types = filter.type === undefined ? undefined : new Set(Array.isArray(filter.type) ? filter.type : [filter.type]);
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.dir).filter((f) => /^events-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
    } catch {
      return [];
    }
    const out: TraceEvent[] = [];
    for (const f of files) {
      for (const line of fs.readFileSync(path.join(this.dir, f), "utf-8").split("\n")) {
        if (!line) continue;
        let ev: TraceEvent;
        try {
          ev = JSON.parse(line);
        } catch {
          continue; // a torn final line from a killed writer
        }
        if (types && !types.has(ev.type)) continue;
        if (filter.session && ev.session !== filter.session) continue;
        if (filter.since && ev.ts < filter.since) continue;
        out.push(ev);
      }
    }
    return out;
  }

  /** Delete event files older than `keepDays` and artifacts no remaining event references. */
  prune(keepDays: number): { eventFiles: number; artifacts: number } {
    const cutoff = new Date(this.now().getTime() - keepDays * 86400_000).toISOString().slice(0, 10);
    let eventFiles = 0;
    for (const f of fs.readdirSync(this.dir)) {
      const m = /^events-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f);
      if (m && m[1] < cutoff) {
        fs.rmSync(path.join(this.dir, f));
        eventFiles++;
      }
    }
    const live = new Set<string>();
    const walk = (v: unknown) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") {
        const o = v as Record<string, unknown>;
        if (typeof o.sha === "string" && /^[0-9a-f]{64}$/.test(o.sha)) live.add(o.sha);
        Object.values(o).forEach(walk);
      }
    };
    this.events().forEach(walk);
    let artifacts = 0;
    const root = path.join(this.dir, "artifacts");
    for (const sub of fs.readdirSync(root)) {
      for (const f of fs.readdirSync(path.join(root, sub))) {
        if (!live.has(f.replace(/\.gz$/, ""))) {
          fs.rmSync(path.join(root, sub, f));
          artifacts++;
        }
      }
    }
    return { eventFiles, artifacts };
  }
}
