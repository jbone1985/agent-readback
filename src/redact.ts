/**
 * Redaction helpers. Read-back snapshots only keep allowlisted fields, and any
 * key that looks like a credential is replaced before it can reach a result,
 * receipt, alert or audit log.
 */

const SECRET_KEY = /(authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|oauth|password|passwd|secret|credential|private[_-]?key|client[_-]?secret|bearer)/i;

export const REDACTED = "[REDACTED]";

export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key);
}

/** Deep-copy a value, redacting values under secret-looking keys. */
export function redactSecrets<T>(value: T): T {
  return redact(value) as T;
}

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = isSecretKey(k) ? REDACTED : redact(v);
    }
    return out;
  }
  return value;
}

/** Strip credentials that may appear inside an error message or URL. */
export function scrubText(text: string): string {
  return text
    .replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
    .replace(/\b(sk|rk)_(live|test)_[A-Za-z0-9]+/g, "[REDACTED]")
    .replace(/\bpat-[a-z0-9-]{10,}/gi, "[REDACTED]")
    .replace(/\/\/[^/@\s]+:[^/@\s]+@/g, "//[REDACTED]@");
}
