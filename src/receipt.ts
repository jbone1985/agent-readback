import { timingSafeEqual } from "node:crypto";
import { canonicalJson, sha256Hex } from "./canonical.js";
import type { Receipt, VerificationResult } from "./types.js";

/**
 * Tamper-evident receipts.
 *
 * The receipt hash is SHA-256 over the canonical JSON of everything in the result
 * except the receipt hash itself: status, provider, action, recordId, expected,
 * diffs, evidence, attempts, metadata, error, and the receipt's algorithm and
 * issuedAt. Changing any of those fields after the fact makes verifyReceipt fail.
 *
 * Note: this is an integrity check, not a signature. Anyone who can edit the
 * result can also recompute the hash. For third-party non-repudiation, sign or
 * store receipts in append-only storage.
 */

export type ReceiptPayload = Omit<VerificationResult, "receipt"> & {
  receipt: { algorithm: "sha256"; issuedAt: string };
};

export function receiptPayload(result: Omit<VerificationResult, "receipt">, issuedAt: string): ReceiptPayload {
  return {
    status: result.status,
    provider: result.provider,
    action: result.action,
    recordId: result.recordId,
    expected: result.expected,
    diffs: result.diffs,
    evidence: result.evidence,
    attempts: result.attempts,
    ...(result.metadata !== undefined ? { metadata: result.metadata } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
    receipt: { algorithm: "sha256", issuedAt },
  };
}

export function computeReceiptHash(result: Omit<VerificationResult, "receipt">, issuedAt: string): string {
  return sha256Hex(canonicalJson(receiptPayload(result, issuedAt)));
}

export function issueReceipt(result: Omit<VerificationResult, "receipt">, issuedAt: string): Receipt {
  return { hash: computeReceiptHash(result, issuedAt), algorithm: "sha256", issuedAt };
}

export interface ReceiptCheck {
  valid: boolean;
  reason?: string;
}

/** Recompute the canonical SHA-256 hash of a result and compare it to its receipt. */
export function verifyReceipt(result: unknown): ReceiptCheck {
  if (!result || typeof result !== "object") return { valid: false, reason: "result is not an object" };
  const r = result as Partial<VerificationResult>;
  const receipt = r.receipt;
  if (!receipt || typeof receipt !== "object") return { valid: false, reason: "missing receipt" };
  if (receipt.algorithm !== "sha256") return { valid: false, reason: "unsupported receipt algorithm" };
  if (typeof receipt.hash !== "string" || !/^[0-9a-f]{64}$/.test(receipt.hash)) {
    return { valid: false, reason: "receipt hash is missing or malformed" };
  }
  if (typeof receipt.issuedAt !== "string") return { valid: false, reason: "receipt issuedAt is missing" };
  for (const key of ["status", "provider", "action", "recordId", "expected", "diffs", "evidence", "attempts"] as const) {
    if (r[key] === undefined) return { valid: false, reason: `missing field: ${key}` };
  }
  const { receipt: _ignored, ...rest } = r as VerificationResult;
  const recomputed = computeReceiptHash(rest, receipt.issuedAt);
  const a = Buffer.from(recomputed, "hex");
  const b = Buffer.from(receipt.hash, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { valid: false, reason: "hash mismatch: result was modified after the receipt was issued" };
  }
  return { valid: true };
}
