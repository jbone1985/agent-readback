# agent-readback

**Post-execution "proof of done" for AI agents.**

Agents fail silently and report 100% success. A tool call returns an error the model misreads, a write never lands, a CRM update gets overwritten, and the agent still tells the user "Done." The only record is usually the agent's own log.

agent-readback checks the claim against reality. After an agent runs a write, it **independently reads the record back** from Stripe, HubSpot or Zendesk with a **read-only** token, compares the live state with what the agent meant to do, and returns VERIFIED, MISMATCH or UNVERIFIABLE plus a tamper-evident SHA-256 receipt.

```
agent ──write──▶ Stripe / HubSpot / Zendesk
  │                        ▲
  └──verify_action──▶ agent-readback ──GET (read-only)──┘
                          │
                          ├─ VERIFIED      live state matches expected
                          ├─ MISMATCH      record missing or fields differ
                          └─ UNVERIFIABLE  auth / network / server error (never a silent pass)
```

## Features

- **15 read-back checks** across Stripe, HubSpot and Zendesk (5 each).
- **Deterministic diffs:** exact match, numeric equality (including HubSpot's numeric strings), tag includes, nested/partial object match, dot paths, and the operators $includes, $contains, $exists, $oneOf.
- **Eventual consistency:** retryOnMismatch re-reads while the result is a mismatch, for write propagation lag.
- **Transient errors:** automatic exponential backoff on HTTP 429 and 5xx, network errors and timeouts (honors Retry-After).
- **Never silently passes:** 404 means MISMATCH (the record isn't there); 401/403/5xx/network/timeout means UNVERIFIABLE with a reason.
- **Tamper-evident receipts:** verifyReceipt(result) recomputes the canonical SHA-256 hash.
- **Alerts:** Slack Block Kit and generic JSON webhooks on MISMATCH, showing the exact field diffs.
- **Audit log:** in-memory plus optional JSONL, with claimed vs. verified success rates overall, by workflow, by customer and by provider.
- **MCP server (stdio):** verify_action, check_receipt, readback_stats.
- **CLI:** verify, stats, check-receipt, actions, mcp.
- Small footprint: ESM, Node 20+, built-in fetch and node:crypto. The only runtime dependencies are the MCP SDK and zod.

## Quickstart

```bash
npm install agent-readback   # once published; until then: npm install github:jbone1985/agent-readback
```

```ts
import { verifyAction, sendMismatchAlert, AuditLogger } from "agent-readback";

const audit = new AuditLogger({ filePath: "readback-audit.jsonl" });

const result = await verifyAction({
  provider: "stripe",
  action: "refund.created",
  recordId: "re_3PabcXYZ",
  expected: { status: "succeeded", amount: 2500, currency: "usd" },
  metadata: { workflow: "support-refunds", customerId: "acme" },
});

await audit.record(result);
if (result.status !== "VERIFIED") await sendMismatchAlert(result); // uses SLACK_WEBHOOK_URL / AGENT_READBACK_WEBHOOK_URL
// Only treat the agent's work as done when result.status === "VERIFIED".
```

Set credentials in the environment (see [.env.example](.env.example)). Use **read-only** keys.

## Result shape

```jsonc
{
  "status": "MISMATCH",
  "provider": "stripe",
  "action": "refund.created",
  "recordId": "re_3PabcXYZ",
  "expected": { "status": "succeeded" },
  "diffs": [
    { "field": "status", "expected": "succeeded", "actual": "failed", "match": false, "rule": "exact", "reason": "values differ" }
  ],
  "evidence": {
    "fetchedAt": "2026-12-19T19:55:00.000Z",
    "httpStatus": 200,
    "endpoint": "https://api.stripe.com/v1/refunds/re_3PabcXYZ",
    "snapshot": { "id": "re_3PabcXYZ", "status": "failed", "amount": 2500 }
  },
  "attempts": { "reads": 1, "httpRequests": 1 },
  "metadata": { "workflow": "support-refunds", "customerId": "acme" },
  "receipt": { "hash": "3b1f…", "algorithm": "sha256", "issuedAt": "2026-12-19T19:55:00.000Z" }
}
```

| Status | Meaning |
| --- | --- |
| VERIFIED | The record exists and every expected field matches live state. |
| MISMATCH | The record doesn't exist (404, deleted, archived) or at least one expected field differs. |
| UNVERIFIABLE | The read-back couldn't be completed or the request was invalid: missing/rejected credentials (401/403), 429/5xx after retries, network error, timeout, unsupported action, empty expected. |

## Supported actions

### Stripe (API v1, Bearer restricted read-only key)

| Action | Reads | Typical expected |
| --- | --- | --- |
| refund.created | GET /v1/refunds/{id} | { "status": "succeeded", "amount": 2500, "charge": "ch_…" } |
| invoice.status | GET /v1/invoices/{id} | { "status": "paid", "amount_paid": 9900 } |
| subscription.status | GET /v1/subscriptions/{id} | { "status": "canceled" } or { "cancel_at_period_end": true } |
| charge.status | GET /v1/charges/{id} | { "status": "succeeded", "refunded": true } |
| customer.updated | GET /v1/customers/{id} | { "email": "new@example.com", "metadata": { "plan": "pro" } } |

### HubSpot (CRM v3, Bearer private app token with read scopes)

| Action | Reads | Typical expected |
| --- | --- | --- |
| deal.updated | GET /crm/v3/objects/deals/{id}?properties=… | { "dealstage": "closedwon", "amount": 12000 } |
| contact.updated | GET /crm/v3/objects/contacts/{id}?properties=… | { "lifecyclestage": "customer" } |
| ticket.updated | GET /crm/v3/objects/tickets/{id}?properties=… | { "hs_pipeline_stage": "4" } |
| company.updated | GET /crm/v3/objects/companies/{id}?properties=… | { "industry": "SAAS" } |
| note.created | GET /crm/v3/objects/notes/{id}?properties=…&associations=… | { "hs_note_body": { "$contains": "refund approved" }, "associations.deals": { "$includes": ["555"] } } |

HubSpot properties can be given flat ({ "dealstage": "closedwon" }) or in HubSpot's native shape ({ "properties": { "dealstage": "closedwon" } }). Only the properties you check (plus a few common ones) are requested. Archived records count as missing.

### Zendesk (Support API v2, OAuth bearer or email/token basic auth) — Beta (unit-tested; pending live sandbox verification)

| Action | Reads | Typical expected |
| --- | --- | --- |
| ticket.status | GET /api/v2/tickets/{id}.json | { "status": "pending" } |
| ticket.tags | GET /api/v2/tickets/{id}.json | { "tags": ["refund_issued"] } (array-includes: extra tags are fine) |
| ticket.assigned | GET /api/v2/tickets/{id}.json | { "assignee_id": 42, "group_id": 7 } |
| ticket.comment_posted | ticket + GET /api/v2/tickets/{id}/comments.json (paged) | { "comment": { "body": { "$contains": "refund has been issued" }, "public": true } } |
| ticket.solved | GET /api/v2/tickets/{id}.json | defaults to { "status": "solved" } |

For ticket.comment_posted, comment criteria can be nested under comment or given as top-level body, public, author_id, comment_id. A string body matches when the comment body or plain body equals or contains it. Other top-level keys (like status) are checked against the ticket.

## Expected-field matching rules

| Expected value | Rule |
| --- | --- |
| primitive | exact match; numbers compare numerically, and a number matches a numeric string (12000 = "12000") |
| plain object | partial match: only listed keys are compared, recursively |
| array on a tags field | every expected tag must be present |
| array elsewhere | exact, order-sensitive equality |
| { "$includes": [...] } | every listed element is in the actual array |
| { "$contains": "text" } | actual string contains the text |
| { "$exists": true or false } | field is present (non-null) or absent |
| { "$oneOf": [...] } | actual equals one of the listed values |
| dot-path key "metadata.plan" | reads nested values |

## Eventual consistency and retries

Some systems take a moment to show a write. Use retryOnMismatch to re-read while the result is a mismatch:

```ts
const result = await verifyAction({
  provider: "hubspot",
  action: "deal.updated",
  recordId: dealId,
  expected: { dealstage: "closedwon" },
  retryOnMismatch: { attempts: 3, delayMs: 1500 }, // up to 3 reads, 1.5s apart
});
```

- Only MISMATCH is re-read. UNVERIFIABLE auth or configuration errors return immediately.
- Transient HTTP failures (429, 5xx, network errors, timeouts) are retried separately with exponential backoff: httpRetry: { maxRetries: 2, baseDelayMs: 250, maxDelayMs: 5000 }. Retry-After is honored on 429.
- attempts.reads and attempts.httpRequests in the result show how much work was done.

## Live Smoke Test (5 minutes)

Run real read-only checks against your own Stripe test account or HubSpot portal. The smoke test picks the most recent refund, customer or deal (or the ID you set), confirms a real `VERIFIED`, then runs an intentional wrong-value check to confirm `MISMATCH`, and checks that every receipt passes `verifyReceipt`.

```bash
STRIPE_API_KEY=rk_test_... npm run smoke
```

```bash
HUBSPOT_ACCESS_TOKEN=... npm run smoke
```

- Optional IDs: `STRIPE_REFUND_ID`, `STRIPE_CHARGE_ID`, `STRIPE_CUSTOMER_ID`, `HUBSPOT_DEAL_ID`.
- Live Stripe keys (`sk_live_`, `rk_live_`) are refused unless you add `-- --allow-live`.
- With no credentials set, `npm run smoke` prints setup instructions and exits 0.
- Only GET requests are made, and tokens are never printed.

## Configuration

```ts
import { createVerifier } from "agent-readback";

const verifier = createVerifier({
  stripe: { apiKey: process.env.STRIPE_API_KEY },
  hubspot: { accessToken: process.env.HUBSPOT_ACCESS_TOKEN },
  zendesk: { subdomain: "acme", email: "agent@acme.com", apiToken: process.env.ZENDESK_API_TOKEN },
  timeoutMs: 10_000,
  httpRetry: { maxRetries: 2 },
  retryOnMismatch: { attempts: 1, delayMs: 0 },
});

const result = await verifier.verifyAction({ provider: "zendesk", action: "ticket.solved", recordId: "35436", expected: {} });
```

Without config, verifyAction reads credentials from environment variables:

| Variable | Purpose |
| --- | --- |
| STRIPE_API_KEY | Stripe restricted **read-only** key (rk_…) |
| HUBSPOT_ACCESS_TOKEN | HubSpot private app token with read-only CRM scopes |
| ZENDESK_SUBDOMAIN | e.g. acme for acme.zendesk.com |
| ZENDESK_OAUTH_TOKEN | Zendesk OAuth bearer (takes precedence) |
| ZENDESK_EMAIL + ZENDESK_API_TOKEN | Zendesk API-token auth |
| SLACK_WEBHOOK_URL | Slack incoming webhook for mismatch alerts |
| AGENT_READBACK_WEBHOOK_URL | Generic JSON webhook for mismatch alerts |
| AGENT_READBACK_AUDIT_PATH | JSONL audit file used by the MCP server |

## Receipts

Every result carries a SHA-256 receipt over the canonical JSON of the result (sorted keys), including status, diffs, evidence, expected fields, attempts, metadata and issuedAt.

```ts
import { verifyReceipt } from "agent-readback";

verifyReceipt(result);                                  // { valid: true }
verifyReceipt({ ...result, status: "VERIFIED" });       // { valid: false, reason: "hash mismatch: …" }
```

A receipt proves a saved result wasn't edited after the fact. It is an integrity check, not a signature: someone who can rewrite the whole result can recompute the hash. Store receipts somewhere append-only if you need stronger guarantees.

## Alerts

```ts
await sendMismatchAlert(result, { slackWebhookUrl, webhookUrl, includeUnverifiable: false });
```

The Slack message (Block Kit) includes provider, action, record, HTTP status, each failing field with expected vs. actual, workflow/customer/agent, and a receipt prefix:

```
Agent read-back MISMATCH
Provider: stripe        Action: refund.created
Record: re_3PabcXYZ     HTTP: 200
Field diffs:
• status: expected "succeeded", actual "failed" (values differ)
workflow: support-refunds · customer: acme · receipt: 3b1f0c2a9d4e7f81… · checked: 2026-12-19T19:55:00.000Z
```

## Audit log: claimed vs. verified

```ts
const audit = new AuditLogger({ filePath: "readback-audit.jsonl" });
await audit.record(result);
audit.getStats();
// {
//   overall:    { total, claimedSuccesses, verified, mismatches, unverifiable, claimedSuccessRate, verifiedSuccessRate, falseClaims },
//   byWorkflow: { "support-refunds": { … } },
//   byCustomer: { "acme": { … } },
//   byProvider: { "stripe": { … } }
// }
```

A check counts as *claimed success* unless metadata.claimedSuccess is false, since verification normally runs after an agent reports success. falseClaims counts claimed successes that did not verify. The log stores outcomes and metadata only, never credentials or full snapshots.

## CLI

```bash
npx agent-readback verify --provider stripe --action refund.created --record-id re_123 --expected '{"status":"succeeded"}' --pretty
npx agent-readback verify --input request.json          # or --input - to read stdin
npx agent-readback verify --input request.json --retry-attempts 3 --retry-delay-ms 1000 --alert
npx agent-readback stats readback-audit.jsonl           # table; add --json for JSON
npx agent-readback check-receipt result.json
npx agent-readback actions
npx agent-readback mcp                                  # start the stdio MCP server
```

Exit codes: 0 VERIFIED / valid receipt, 1 MISMATCH / invalid receipt, 2 UNVERIFIABLE, 3 usage error.

## MCP server

Run it with npx agent-readback-mcp (or npx agent-readback mcp).

**Claude Desktop** (claude_desktop_config.json) / **Cursor** (.cursor/mcp.json):

```json
{
  "mcpServers": {
    "agent-readback": {
      "command": "npx",
      "args": ["-y", "agent-readback-mcp"],
      "env": {
        "STRIPE_API_KEY": "rk_live_read_only_key",
        "HUBSPOT_ACCESS_TOKEN": "pat_read_only_token",
        "ZENDESK_SUBDOMAIN": "your-subdomain",
        "ZENDESK_EMAIL": "agent@example.com",
        "ZENDESK_API_TOKEN": "zendesk_api_token"
      }
    }
  }
}
```

| Tool | Purpose |
| --- | --- |
| verify_action | { provider, action, recordId, expected, metadata?, retryOnMismatch? } returns the full VerificationResult. Marked as an error result unless VERIFIED. |
| check_receipt | { result } returns { valid, reason? }. |
| readback_stats | Claimed vs. verified rates for this session. |

Prompt tip: tell the agent *"After any write to Stripe, HubSpot or Zendesk, call verify_action and do not report success unless it returns VERIFIED."*

## Architecture

```
verifyAction(request)
  ├─ validate provider / action / recordId / expected
  ├─ adapter.read()  ── GET via read-only token (timeout + backoff on 429/5xx)
  │    ├─ stripe.ts   /v1/{refunds|invoices|subscriptions|charges|customers}/{id}
  │    ├─ hubspot.ts  /crm/v3/objects/{deals|contacts|tickets|companies|notes}/{id}
  │    └─ zendesk.ts  /api/v2/tickets/{id}.json (+ comments)
  ├─ diffFields(expected, snapshot)  ── deterministic field rules
  ├─ retryOnMismatch loop (MISMATCH only)
  └─ issueReceipt()  ── SHA-256 over canonical payload
```

See [docs/architecture.md](docs/architecture.md) for the read-back model, threat model and how to add an adapter.

## Examples

- [examples/stripe-refund-check.ts](examples/stripe-refund-check.ts)
- [examples/hubspot-deal-check.ts](examples/hubspot-deal-check.ts)
- [examples/zendesk-ticket-check.ts](examples/zendesk-ticket-check.ts)
- [examples/mcp-config.json](examples/mcp-config.json)

```bash
npm install && npm run build
STRIPE_API_KEY=rk_test_... npx tsx examples/stripe-refund-check.ts re_123
```

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

Tests mock fetch; no real credentials or network calls are needed.

## Limitations (v0.1)

- Verification proves the **current state** matches the expectation. It doesn't prove *which* actor made the change, and a later change can alter the record.
- Stripe and Zendesk snapshots keep an allowlist of fields per resource. HubSpot snapshots include every requested property, so custom properties can be checked by naming them in expected.
- Zendesk comment search reads up to 10 pages of 100 comments, newest first.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
