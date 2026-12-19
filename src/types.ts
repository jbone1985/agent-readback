/**
 * Public types for agent-readback.
 */

export type Provider = "stripe" | "hubspot" | "zendesk";

export const PROVIDERS: readonly Provider[] = ["stripe", "hubspot", "zendesk"];

export type VerificationStatus = "VERIFIED" | "MISMATCH" | "UNVERIFIABLE";

export interface VerificationMetadata {
  workflow?: string;
  customerId?: string;
  agentId?: string;
  /**
   * What the agent claimed about this action. Defaults to `true` when omitted,
   * because verification is normally called after an agent reports success.
   * Set `false` if the agent itself reported a failure.
   */
  claimedSuccess?: boolean;
}

/** Per-request retry behaviour for eventual consistency. */
export interface RetryOnMismatch {
  /** Total read attempts while the result is MISMATCH (1 = no retry). */
  attempts: number;
  /** Delay between attempts in milliseconds. */
  delayMs: number;
}

export interface VerificationRequest {
  provider: Provider;
  action: string;
  /** ID of the record the agent claims to have created or changed. */
  recordId: string;
  /** Fields (dot paths allowed) the record must have after the action. */
  expected: Record<string, unknown>;
  metadata?: VerificationMetadata;
  /** Re-read the record while it mismatches, to tolerate write propagation lag. */
  retryOnMismatch?: RetryOnMismatch;
}

/** Comparison rule inferred for a field. */
export type MatchRule = "exact" | "numeric" | "includes" | "partial" | "contains" | "exists" | "oneOf";

export interface FieldDiff {
  field: string;
  expected: unknown;
  actual: unknown;
  match: boolean;
  rule: MatchRule;
  reason?: string;
}

export interface Evidence {
  /** ISO timestamp of the read-back that produced this result. */
  fetchedAt: string;
  /** HTTP status of the read-back, or null if no response was received. */
  httpStatus: number | null;
  /** Endpoint read (no credentials are ever included). */
  endpoint: string;
  /** Normalized fields read back from the target system (allowlisted, redacted). */
  snapshot: Record<string, unknown> | null;
}

export interface Receipt {
  /** SHA-256 hex digest over the canonical receipt payload. */
  hash: string;
  algorithm: "sha256";
  issuedAt: string;
}

export interface AttemptInfo {
  /** Number of read-backs performed for this verification. */
  reads: number;
  /** Number of HTTP requests sent, including transient retries. */
  httpRequests: number;
}

export interface VerificationResult {
  status: VerificationStatus;
  provider: Provider;
  action: string;
  recordId: string;
  /**
   * The expectation that was checked, after action defaults were applied and
   * secret-looking fields were redacted. Included so receipts can be re-verified.
   */
  expected: Record<string, unknown>;
  diffs: FieldDiff[];
  evidence: Evidence;
  receipt: Receipt;
  metadata?: VerificationMetadata;
  attempts: AttemptInfo;
  /** Human-readable reason when status is UNVERIFIABLE or the record is missing. */
  error?: string;
}

export interface StripeConfig {
  /** Read-only restricted key (rk_...) recommended. Falls back to STRIPE_API_KEY. */
  apiKey?: string;
  baseUrl?: string;
}

export interface HubSpotConfig {
  /** Private app token with read-only CRM scopes. Falls back to HUBSPOT_ACCESS_TOKEN. */
  accessToken?: string;
  baseUrl?: string;
}

export interface ZendeskConfig {
  /** Falls back to ZENDESK_SUBDOMAIN. */
  subdomain?: string;
  /** Agent email for API-token auth. Falls back to ZENDESK_EMAIL. */
  email?: string;
  /** API token for API-token auth. Falls back to ZENDESK_API_TOKEN. */
  apiToken?: string;
  /** OAuth bearer token; takes precedence over email/token. Falls back to ZENDESK_OAUTH_TOKEN. */
  oauthToken?: string;
  baseUrl?: string;
}

export interface HttpRetryConfig {
  /** Retries after the first request on 429, 5xx, network errors and timeouts. Default 2. */
  maxRetries?: number;
  /** Initial backoff delay in ms, doubled each retry. Default 250. */
  baseDelayMs?: number;
  /** Upper bound for a single backoff delay. Default 5000. */
  maxDelayMs?: number;
}

export interface VerifierConfig {
  stripe?: StripeConfig;
  hubspot?: HubSpotConfig;
  zendesk?: ZendeskConfig;
  /** Per-request timeout in ms. Default 10000. */
  timeoutMs?: number;
  httpRetry?: HttpRetryConfig;
  /** Default eventual-consistency retries, overridable per request. */
  retryOnMismatch?: RetryOnMismatch;
  /** Override fetch (tests, custom agents/proxies). Defaults to global fetch. */
  fetch?: typeof fetch;
  /** Override sleep (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Override clock (tests). */
  now?: () => Date;
}

export interface Verifier {
  verifyAction(request: VerificationRequest): Promise<VerificationResult>;
  readonly config: VerifierConfig;
}
