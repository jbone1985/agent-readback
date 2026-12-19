import type { HttpResponse } from "../http.js";
import type { Provider } from "../types.js";

export interface AdapterContext {
  get(url: string, headers: Record<string, string>): Promise<HttpResponse>;
}

export interface ReadBack {
  /** Endpoint read, without credentials. */
  endpoint: string;
  httpStatus: number | null;
  /** Total HTTP requests made by this read-back (including transient retries). */
  requests: number;
  outcome: "ok" | "not_found" | "error";
  /** Normalized, allowlisted fields used for diffing. */
  snapshot: Record<string, unknown> | null;
  error?: string;
}

export interface ReadBackInput {
  action: string;
  recordId: string;
  /** Expected fields after action defaults, used to request only needed properties. */
  expected: Record<string, unknown>;
}

export interface Adapter {
  provider: Provider;
  actions: readonly string[];
  /** Expected fields implied by the action itself (caller values win). */
  defaults(action: string): Record<string, unknown>;
  read(input: ReadBackInput, ctx: AdapterContext): Promise<ReadBack>;
}

export function apiErrorMessage(provider: string, res: HttpResponse): string {
  if (res.status === null) return `${provider} read failed: ${res.networkError ?? "network error"}`;
  if (res.status === 401) return `${provider} rejected the credentials (HTTP 401)`;
  if (res.status === 403) return `${provider} denied access; check the token's read scopes (HTTP 403)`;
  if (res.status === 429) return `${provider} rate limit exceeded after retries (HTTP 429)`;
  if (res.status >= 500) return `${provider} server error after retries (HTTP ${res.status})`;
  return `${provider} returned unexpected HTTP ${res.status}`;
}

export function pick(obj: unknown, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!obj || typeof obj !== "object") return out;
  for (const k of keys) {
    const v = (obj as Record<string, unknown>)[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}
