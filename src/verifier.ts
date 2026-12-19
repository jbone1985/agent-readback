import { createHubSpotAdapter } from "./adapters/hubspot.js";
import { createStripeAdapter } from "./adapters/stripe.js";
import { commentCriteria, createZendeskAdapter } from "./adapters/zendesk.js";
import type { Adapter, ReadBack } from "./adapters/types.js";
import { allMatch, diffFields } from "./diff.js";
import { defaultSleep, getJson, resolveRetry } from "./http.js";
import { redactSecrets, scrubText } from "./redact.js";
import { issueReceipt } from "./receipt.js";
import {
  PROVIDERS,
  type FieldDiff,
  type Provider,
  type RetryOnMismatch,
  type VerificationRequest,
  type VerificationResult,
  type VerificationStatus,
  type Verifier,
  type VerifierConfig,
} from "./types.js";

const RECORD_ID = /^[A-Za-z0-9_:.@-]{1,128}$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Create a verifier bound to credentials/config. Credentials fall back to environment variables. */
export function createVerifier(config: VerifierConfig = {}): Verifier {
  const fetchImpl: typeof fetch = config.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const sleep = config.sleep ?? defaultSleep;
  const now = config.now ?? (() => new Date());
  const timeoutMs = config.timeoutMs ?? 10_000;
  const retry = resolveRetry(config.httpRetry);

  const adapters: Record<Provider, Adapter> = {
    stripe: createStripeAdapter(config.stripe),
    hubspot: createHubSpotAdapter(config.hubspot),
    zendesk: createZendeskAdapter(config.zendesk),
  };

  const ctx = {
    get: (url: string, headers: Record<string, string>) => getJson(url, headers, { fetch: fetchImpl, sleep, timeoutMs, retry }),
  };

  async function verifyAction(request: VerificationRequest): Promise<VerificationResult> {
    const provider = request?.provider;
    const action = typeof request?.action === "string" ? request.action : "";
    const recordId = typeof request?.recordId === "string" ? request.recordId : String(request?.recordId ?? "");
    const metadata = request?.metadata ? redactSecrets({ ...request.metadata }) : undefined;

    let httpRequests = 0;
    let reads = 0;

    const finish = (
      status: VerificationStatus,
      diffs: FieldDiff[],
      evidence: VerificationResult["evidence"],
      expected: Record<string, unknown>,
      error?: string,
    ): VerificationResult => {
      const base: Omit<VerificationResult, "receipt"> = {
        status,
        provider,
        action,
        recordId,
        expected: redactSecrets(expected),
        diffs: redactSecrets(diffs),
        evidence: { ...evidence, snapshot: evidence.snapshot ? redactSecrets(evidence.snapshot) : null },
        attempts: { reads, httpRequests },
        ...(metadata ? { metadata } : {}),
        ...(error ? { error: scrubText(error) } : {}),
      };
      return { ...base, receipt: issueReceipt(base, now().toISOString()) };
    };

    const unverifiable = (error: string, expected: Record<string, unknown> = {}, endpoint = ""): VerificationResult =>
      finish("UNVERIFIABLE", [], { fetchedAt: now().toISOString(), httpStatus: null, endpoint, snapshot: null }, expected, error);

    // ---- Input validation: bad input is UNVERIFIABLE, never a silent pass.
    if (!PROVIDERS.includes(provider)) return unverifiable(`unsupported provider: ${String(provider)}`);
    const adapter = adapters[provider];
    if (!adapter.actions.includes(action)) {
      return unverifiable(`unsupported ${provider} action: ${action || "(missing)"}. Supported: ${adapter.actions.join(", ")}`);
    }
    if (!RECORD_ID.test(recordId)) return unverifiable("invalid or missing recordId");
    if (!isPlainObject(request.expected)) return unverifiable("expected must be an object of fields to check");

    const expected: Record<string, unknown> = { ...adapter.defaults(action), ...request.expected };
    if (Object.keys(expected).length === 0) {
      return unverifiable("expected is empty: nothing to verify", expected);
    }

    const mismatchRetry = normalizeRetry(request.retryOnMismatch ?? config.retryOnMismatch);

    let rb: ReadBack;
    let status: VerificationStatus;
    let diffs: FieldDiff[] = [];
    let error: string | undefined;

    for (let attempt = 1; ; attempt++) {
      reads++;
      try {
        rb = await adapter.read({ action, recordId, expected }, ctx);
      } catch (err) {
        rb = {
          endpoint: "",
          httpStatus: null,
          requests: 0,
          outcome: "error",
          snapshot: null,
          error: `read-back failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      httpRequests += rb.requests;

      if (rb.outcome === "error") {
        status = "UNVERIFIABLE";
        diffs = [];
        error = rb.error ?? "read-back failed";
        break;
      }
      if (rb.outcome === "not_found") {
        status = "MISMATCH";
        diffs = [{ field: "_record", expected: "exists", actual: null, match: false, rule: "exists", reason: "record does not exist" }];
        error = rb.error;
      } else {
        diffs = diffFor(provider, action, expected, rb.snapshot ?? {});
        status = diffs.length > 0 && allMatch(diffs) ? "VERIFIED" : "MISMATCH";
        error = undefined;
      }

      // Eventual consistency: only MISMATCH is retried; UNVERIFIABLE stops immediately
      // unless the HTTP layer already retried transient errors.
      if (status === "MISMATCH" && attempt < mismatchRetry.attempts) {
        await sleep(mismatchRetry.delayMs);
        continue;
      }
      break;
    }

    return finish(
      status,
      diffs,
      { fetchedAt: now().toISOString(), httpStatus: rb!.httpStatus, endpoint: rb!.endpoint, snapshot: rb!.snapshot },
      expected,
      error,
    );
  }

  return { verifyAction, config };
}

function normalizeRetry(r: RetryOnMismatch | undefined): RetryOnMismatch {
  if (!r) return { attempts: 1, delayMs: 0 };
  return {
    attempts: Math.max(1, Math.min(20, Math.floor(r.attempts))),
    delayMs: Math.max(0, Math.floor(r.delayMs)),
  };
}

function diffFor(provider: Provider, action: string, expected: Record<string, unknown>, snapshot: Record<string, unknown>): FieldDiff[] {
  if (provider === "zendesk" && action === "ticket.comment_posted") {
    const criteria = commentCriteria(expected);
    const rest: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(expected)) {
      if (k === "comment" || ["body", "plain_body", "public", "author_id", "comment_id"].includes(k)) continue;
      rest[k] = v;
    }
    const found = snapshot.comment_found === true;
    const commentDiff: FieldDiff = {
      field: "comment",
      expected: Object.keys(criteria).length ? criteria : "a comment exists",
      actual: found ? snapshot.matched_comment : null,
      match: found,
      rule: "partial",
      ...(found ? {} : { reason: `no comment on the ticket matched (${String(snapshot.comments_checked ?? 0)} checked)` }),
    };
    return [commentDiff, ...diffFields(rest, snapshot)];
  }

  if (provider === "hubspot" && isPlainObject(expected.properties)) {
    // Allow callers to pass HubSpot's native { properties: {...} } shape.
    const { properties, ...rest } = expected;
    return [...diffFields(properties as Record<string, unknown>, snapshot), ...diffFields(rest, snapshot)];
  }

  return diffFields(expected, snapshot);
}

let defaultVerifier: Verifier | undefined;

/**
 * Verify that the target system really reflects what an agent claims it did.
 * Uses credentials from environment variables unless a verifier was configured.
 */
export async function verifyAction(request: VerificationRequest, config?: VerifierConfig): Promise<VerificationResult> {
  if (config) return createVerifier(config).verifyAction(request);
  defaultVerifier ??= createVerifier();
  return defaultVerifier.verifyAction(request);
}

/** List supported actions per provider. */
export function supportedActions(): Record<Provider, readonly string[]> {
  return {
    stripe: createStripeAdapter({ apiKey: "x" }).actions,
    hubspot: createHubSpotAdapter({ accessToken: "x" }).actions,
    zendesk: createZendeskAdapter({ subdomain: "x", oauthToken: "x" }).actions,
  };
}
