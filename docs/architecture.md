# Architecture

## The read-back model

An agent that writes to a business system usually reports success based on its own tool output. That output can be wrong: the call may have failed, partially applied, been overwritten, or been misread by the model.

agent-readback adds an independent check *after* the write:

1. The caller (agent runtime, workflow, or MCP client) submits a **claim**: provider, action, record ID, and the fields the record should have.
2. The matching **adapter** performs a read-only GET against the provider's REST API using a read-only credential.
3. The adapter returns a **normalized snapshot**: an allowlisted subset of the record's fields.
4. The **diff engine** compares expected fields with the snapshot using deterministic rules (exact, numeric, includes, partial, contains, exists, oneOf).
5. The result is classified:
   - VERIFIED: record exists and all expected fields match.
   - MISMATCH: record missing (404, deleted, archived) or a field differs.
   - UNVERIFIABLE: the read could not be completed or the request was invalid.
6. A **receipt** (SHA-256 over the canonical result) is attached.
7. Callers may record the result in the **audit log** and send **alerts** on MISMATCH.

```
            ┌──────────────┐   write tool call   ┌────────────────────┐
            │  AI agent /  │ ──────────────────▶ │ Stripe / HubSpot / │
            │  workflow    │                     │ Zendesk            │
            └──────┬───────┘                     └─────────▲──────────┘
                   │ verifyAction(claim)                   │ GET (read-only)
                   ▼                                       │
            ┌──────────────────────────────────────────────┴───────┐
            │ agent-readback                                        │
            │  validate → adapter → diff → retry → receipt          │
            └──────┬───────────────┬────────────────┬──────────────┘
                   ▼               ▼                ▼
             VerificationResult  AuditLogger    mismatch alerts
                                 (JSONL)        (Slack / webhook)
```

### Why read-back instead of logs

Logs and signed tool-call receipts show that *a call was made* and what it returned. They do not show that the business outcome exists afterwards. Reading the target system answers the question the customer cares about: "Is the refund actually there? Is the deal actually closed? Was the reply actually posted?"

### Status semantics

| Condition | Status |
| --- | --- |
| HTTP 200 and all diffs match | VERIFIED |
| HTTP 200 and any diff fails | MISMATCH |
| HTTP 404, Stripe deleted object, HubSpot archived object | MISMATCH |
| HTTP 401 / 403 | UNVERIFIABLE |
| HTTP 429 / 5xx after retries | UNVERIFIABLE |
| Network error or timeout after retries | UNVERIFIABLE |
| Missing credentials or subdomain | UNVERIFIABLE |
| Unsupported provider/action, invalid recordId, empty expected | UNVERIFIABLE |

The system fails closed: anything other than a confirmed match is not VERIFIED.

## Retries

Two independent retry layers:

- **Transient HTTP retries** (httpRetry): on 429, 5xx, network errors and timeouts, retry with exponential backoff (baseDelayMs * 2^attempt, capped by maxDelayMs). A Retry-After header on 429 overrides the computed delay.
- **Eventual-consistency retries** (retryOnMismatch): when a completed read produces MISMATCH, wait delayMs and read again, up to attempts total reads. UNVERIFIABLE results are not re-read by this loop.

## Receipts

The receipt hash is SHA-256 of the canonical JSON (recursively sorted keys) of:

```
{ status, provider, action, recordId, expected, diffs, evidence, attempts, metadata?, error?, receipt: { algorithm, issuedAt } }
```

verifyReceipt recomputes this hash and compares it in constant time. Any change to those fields invalidates the receipt.

Receipts are integrity checks, not signatures. They detect accidental or casual edits of a stored result, but a party that can rewrite the entire result can also recompute the hash. For non-repudiation, store receipts in append-only storage or sign them with a key the agent runtime does not hold.

## Threat model

**Assets**

- Provider credentials (Stripe, HubSpot, Zendesk tokens).
- Business data returned by read-backs (customer emails, ticket contents, amounts).
- Integrity of verification results and audit history.

**Assumptions and design choices**

- **Read-only tokens.** agent-readback only issues GET requests. Use restricted/read-only credentials (Stripe restricted keys with read permissions, HubSpot private apps with read scopes, a Zendesk token belonging to a user with limited rights). A compromised verifier then cannot modify business data.
- **No secret logging.** Credentials are only placed in request headers. They are never written to results, receipts, alerts, audit entries, or console output. Error messages are scrubbed for bearer/basic tokens, Stripe-style keys, HubSpot tokens and URL userinfo.
- **Minimal snapshots.** Stripe and Zendesk snapshots keep an allowlist of fields. Secret-looking keys (authorization, api_key, token, password, secret, ...) anywhere in expected, metadata or snapshots are replaced with [REDACTED] before hashing.
- **Input constraints.** recordId is restricted to a safe character set and URL-encoded; the Zendesk subdomain must be alphanumeric/hyphen, so neither can redirect requests to another host.
- **Untrusted agent input.** The expected fields come from the agent or its runtime. A dishonest agent could submit a weak expectation (for example, only checking a field it knows is unchanged). Mitigations belong to the caller: define expectations in the workflow, not in the model output, and review audit stats for workflows with suspiciously few checks.
- **State vs. attribution.** A VERIFIED result means the record currently has the expected state. It does not prove which actor caused it, and later writes can change it. Verify promptly after the action.
- **Alert delivery.** Webhook URLs are secrets too; keep them in environment variables. Delivery failures are reported, never thrown.

**Out of scope (v0.1)**

- Cryptographic signing or notarization of receipts.
- Detecting prompt injection in agents.
- Write access, remediation or rollback.

## Adding a new adapter

1. Create src/adapters/<provider>.ts exporting a factory that returns an Adapter (see src/adapters/types.ts):

```ts
export interface Adapter {
  provider: Provider;
  actions: readonly string[];
  defaults(action: string): Record<string, unknown>;
  read(input: ReadBackInput, ctx: AdapterContext): Promise<ReadBack>;
}
```

2. In read():
   - Build the endpoint URL from configuration, never from unvalidated input.
   - Return outcome "error" with a clear message if credentials are missing.
   - Call ctx.get(url, headers), which applies timeouts and transient retries.
   - Map 404 (or provider-specific "deleted" states) to outcome "not_found".
   - Map other non-200 responses to outcome "error" with apiErrorMessage().
   - Return outcome "ok" with a normalized, allowlisted snapshot.
3. Add the provider to the Provider union and PROVIDERS in src/types.ts, and register the adapter in createVerifier in src/verifier.ts.
4. If an action needs special comparison (like Zendesk comment matching), handle it in diffFor() in src/verifier.ts.
5. Add the provider to the MCP tool schema enum in src/mcp/server.ts.
6. Add tests with mocked fetch covering VERIFIED, MISMATCH (wrong field and 404), and UNVERIFIABLE (auth and network).
7. Document the new actions in README.md and add credentials to .env.example.

## Project layout

```
src/
  types.ts            public types
  verifier.ts         orchestration: validation, adapters, retries, receipts
  diff.ts             deterministic field comparison
  receipt.ts          SHA-256 receipts and verifyReceipt
  canonical.ts        canonical JSON + sha256
  http.ts             GET with timeout and backoff
  redact.ts           secret redaction and scrubbing
  alerts.ts           Slack Block Kit + generic webhook alerts
  audit.ts            AuditLogger, JSONL, stats
  cli.ts              CLI (verify, stats, check-receipt, actions, mcp)
  index.ts            package exports
  adapters/
    stripe.ts
    hubspot.ts
    zendesk.ts
  mcp/server.ts       stdio MCP server
examples/             Stripe, HubSpot, Zendesk usage + MCP config
tests/                vitest suites with mocked fetch
docs/architecture.md  this document
```
