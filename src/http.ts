import { scrubText } from "./redact.js";
import type { HttpRetryConfig } from "./types.js";

export interface HttpResponse {
  /** HTTP status, or null when no response arrived (network error / timeout). */
  status: number | null;
  body: unknown;
  /** Requests sent, including retries. */
  requests: number;
  /** Set when no HTTP response was received. */
  networkError?: string;
}

export interface HttpClientOptions {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  timeoutMs: number;
  retry: Required<HttpRetryConfig>;
}

export const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function resolveRetry(cfg: HttpRetryConfig | undefined): Required<HttpRetryConfig> {
  return {
    maxRetries: Math.max(0, cfg?.maxRetries ?? 2),
    baseDelayMs: Math.max(0, cfg?.baseDelayMs ?? 250),
    maxDelayMs: Math.max(0, cfg?.maxDelayMs ?? 5000),
  };
}

function isTransientStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function retryAfterMs(headers: Headers): number | null {
  const raw = headers.get("retry-after");
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(raw);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return null;
}

/**
 * GET a JSON endpoint with a timeout and exponential backoff on 429, 5xx,
 * network errors and timeouts. Never throws: failures come back as a response
 * with `status: null` and `networkError`.
 */
export async function getJson(url: string, headers: Record<string, string>, opts: HttpClientOptions): Promise<HttpResponse> {
  let requests = 0;
  let last: HttpResponse | null = null;

  for (let attempt = 0; attempt <= opts.retry.maxRetries; attempt++) {
    requests++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
    let retryDelay: number | null = null;
    try {
      const res = await opts.fetch(url, {
        method: "GET",
        headers: { accept: "application/json", ...headers },
        signal: controller.signal,
      });
      const text = await res.text();
      let body: unknown = null;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = { raw: text.slice(0, 500) };
        }
      }
      last = { status: res.status, body, requests };
      if (isTransientStatus(res.status) && attempt < opts.retry.maxRetries) {
        const hinted = retryAfterMs(res.headers);
        retryDelay = Math.min(opts.retry.maxDelayMs, hinted ?? opts.retry.baseDelayMs * 2 ** attempt);
      } else {
        return last;
      }
    } catch (err) {
      const aborted = controller.signal.aborted;
      const message = aborted
        ? `timeout after ${opts.timeoutMs}ms`
        : scrubText(err instanceof Error ? err.message : String(err));
      last = { status: null, body: null, requests, networkError: message };
      if (attempt < opts.retry.maxRetries) {
        retryDelay = Math.min(opts.retry.maxDelayMs, opts.retry.baseDelayMs * 2 ** attempt);
      } else {
        return last;
      }
    } finally {
      clearTimeout(timer);
    }
    if (retryDelay !== null) await opts.sleep(retryDelay);
  }
  return last ?? { status: null, body: null, requests, networkError: "no request made" };
}
