import { appendFile, readFile } from "node:fs/promises";
import type { VerificationResult, VerificationStatus } from "./types.js";

export interface AuditEntry {
  recordedAt: string;
  status: VerificationStatus;
  provider: string;
  action: string;
  recordId: string;
  claimedSuccess: boolean;
  workflow?: string;
  customerId?: string;
  agentId?: string;
  receiptHash: string;
  error?: string;
}

export interface RateStats {
  total: number;
  claimedSuccesses: number;
  verified: number;
  mismatches: number;
  unverifiable: number;
  /** Share of checks the agent claimed succeeded (0..1). */
  claimedSuccessRate: number;
  /** Share of checks that read back as VERIFIED (0..1). */
  verifiedSuccessRate: number;
  /** Claimed successes that did not verify (MISMATCH or UNVERIFIABLE). */
  falseClaims: number;
}

export interface AuditStats {
  overall: RateStats;
  byWorkflow: Record<string, RateStats>;
  byCustomer: Record<string, RateStats>;
  byProvider: Record<string, RateStats>;
}

export interface AuditLoggerOptions {
  /** Optional JSONL file to append every entry to. */
  filePath?: string;
  now?: () => Date;
}

export function toAuditEntry(result: VerificationResult, recordedAt: string): AuditEntry {
  const meta = result.metadata ?? {};
  const entry: AuditEntry = {
    recordedAt,
    status: result.status,
    provider: result.provider,
    action: result.action,
    recordId: result.recordId,
    claimedSuccess: meta.claimedSuccess !== false,
    receiptHash: result.receipt.hash,
  };
  if (meta.workflow) entry.workflow = meta.workflow;
  if (meta.customerId) entry.customerId = meta.customerId;
  if (meta.agentId) entry.agentId = meta.agentId;
  if (result.error) entry.error = result.error;
  return entry;
}

function emptyStats(): RateStats {
  return { total: 0, claimedSuccesses: 0, verified: 0, mismatches: 0, unverifiable: 0, claimedSuccessRate: 0, verifiedSuccessRate: 0, falseClaims: 0 };
}

function round(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export function computeStats(entries: readonly AuditEntry[]): RateStats {
  const s = emptyStats();
  for (const e of entries) {
    s.total++;
    if (e.claimedSuccess) s.claimedSuccesses++;
    if (e.status === "VERIFIED") s.verified++;
    else if (e.status === "MISMATCH") s.mismatches++;
    else s.unverifiable++;
    if (e.claimedSuccess && e.status !== "VERIFIED") s.falseClaims++;
  }
  if (s.total > 0) {
    s.claimedSuccessRate = round(s.claimedSuccesses / s.total);
    s.verifiedSuccessRate = round(s.verified / s.total);
  }
  return s;
}

function group(entries: readonly AuditEntry[], key: (e: AuditEntry) => string): Record<string, RateStats> {
  const buckets = new Map<string, AuditEntry[]>();
  for (const e of entries) {
    const k = key(e);
    const list = buckets.get(k);
    if (list) list.push(e);
    else buckets.set(k, [e]);
  }
  const out: Record<string, RateStats> = {};
  for (const k of [...buckets.keys()].sort()) out[k] = computeStats(buckets.get(k)!);
  return out;
}

export function statsFor(entries: readonly AuditEntry[]): AuditStats {
  return {
    overall: computeStats(entries),
    byWorkflow: group(entries, (e) => e.workflow ?? "(none)"),
    byCustomer: group(entries, (e) => e.customerId ?? "(none)"),
    byProvider: group(entries, (e) => e.provider),
  };
}

/** Parse a JSONL audit log. Blank lines are skipped; malformed lines throw with the line number. */
export function parseAuditJsonl(text: string): AuditEntry[] {
  const out: AuditEntry[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      throw new Error(`invalid JSON on audit log line ${i + 1}`);
    }
    const e = obj as Partial<AuditEntry> & Partial<VerificationResult>;
    if (e.status && e.receiptHash !== undefined) {
      out.push(e as AuditEntry);
    } else if (e.status && e.receipt && typeof e.receipt === "object") {
      // Accept raw VerificationResult lines too.
      out.push(toAuditEntry(e as VerificationResult, (e as VerificationResult).evidence?.fetchedAt ?? ""));
    } else {
      throw new Error(`unrecognized audit entry on line ${i + 1}`);
    }
  });
  return out;
}

export async function readAuditFile(filePath: string): Promise<AuditEntry[]> {
  return parseAuditJsonl(await readFile(filePath, "utf8"));
}

/**
 * In-memory audit log with optional JSONL persistence.
 * Stores only verification outcomes and metadata, never credentials or full snapshots.
 */
export class AuditLogger {
  private entries: AuditEntry[] = [];
  private readonly filePath?: string;
  private readonly now: () => Date;

  constructor(options: AuditLoggerOptions = {}) {
    this.filePath = options.filePath;
    this.now = options.now ?? (() => new Date());
  }

  async record(result: VerificationResult): Promise<AuditEntry> {
    const entry = toAuditEntry(result, this.now().toISOString());
    this.entries.push(entry);
    if (this.filePath) await appendFile(this.filePath, JSON.stringify(entry) + "\n", "utf8");
    return entry;
  }

  getEntries(): readonly AuditEntry[] {
    return this.entries;
  }

  getStats(): AuditStats {
    return statsFor(this.entries);
  }

  /** Load entries previously written to a JSONL file into memory. */
  async load(filePath = this.filePath): Promise<number> {
    if (!filePath) throw new Error("no audit file path provided");
    const loaded = await readAuditFile(filePath);
    this.entries.push(...loaded);
    return loaded.length;
  }
}
