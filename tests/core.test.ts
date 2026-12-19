import { describe, expect, it } from "vitest";
import { diffFields } from "../src/diff.js";
import { createVerifier, supportedActions, verifyAction } from "../src/verifier.js";
import { verifyReceipt } from "../src/receipt.js";
import { json, mockFetch, noSleep, sequence } from "./helpers.js";

describe("diff engine", () => {
  it("exact, numeric, nested partial, includes, contains, exists, oneOf", () => {
    const actual = { status: "paid", amount: "12000", metadata: { plan: "pro", seats: 3, extra: true }, tags: ["a", "b"], note: "hello world", owner: null };
    const diffs = diffFields(
      {
        status: "paid",
        amount: 12000,
        metadata: { plan: "pro" },
        "metadata.seats": 3,
        tags: { $includes: ["b"] },
        note: { $contains: "world" },
        missing: { $exists: false },
        owner: { $exists: false },
        "metadata.plan": { $oneOf: ["pro", "team"] },
      },
      actual,
    );
    expect(diffs.filter((d) => !d.match)).toEqual([]);
    expect(diffs.find((d) => d.field === "amount")!.rule).toBe("numeric");
  });

  it("reports missing fields and wrong nested values", () => {
    const diffs = diffFields({ nope: 1, metadata: { plan: "team" }, list: [1, 2] }, { metadata: { plan: "pro" }, list: [2, 1] });
    expect(diffs.map((d) => [d.field, d.match])).toEqual([
      ["nope", false],
      ["metadata.plan", false],
      ["list", false],
    ]);
  });

  it("does not treat two numeric strings as numbers", () => {
    const d = diffFields({ code: "007" }, { code: "7" });
    expect(d[0]!.match).toBe(false);
  });
});

describe("verifier input handling", () => {
  it("UNVERIFIABLE for unsupported provider/action, bad recordId, empty expected", async () => {
    const { fetch, calls } = mockFetch(() => json(200, {}));
    const v = createVerifier({ fetch, sleep: noSleep });
    expect((await v.verifyAction({ provider: "salesforce" as never, action: "x", recordId: "1", expected: { a: 1 } })).status).toBe("UNVERIFIABLE");
    expect((await v.verifyAction({ provider: "stripe", action: "refund.deleted", recordId: "1", expected: { a: 1 } })).status).toBe("UNVERIFIABLE");
    expect((await v.verifyAction({ provider: "stripe", action: "refund.created", recordId: "../etc", expected: { a: 1 } })).status).toBe("UNVERIFIABLE");
    expect((await v.verifyAction({ provider: "stripe", action: "refund.created", recordId: "re_1", expected: {} })).status).toBe("UNVERIFIABLE");
    expect(calls).toHaveLength(0);
  });

  it("lists 15 supported actions", () => {
    const s = supportedActions();
    expect(s.stripe).toHaveLength(5);
    expect(s.hubspot).toHaveLength(5);
    expect(s.zendesk).toHaveLength(5);
  });

  it("redacts secret-looking fields from expected and metadata", async () => {
    const { fetch } = mockFetch(() => json(200, { id: "re_1", status: "succeeded" }));
    const r = await verifyAction(
      { provider: "stripe", action: "refund.created", recordId: "re_1", expected: { status: "succeeded", api_key: "leak" }, metadata: { workflow: "w" } },
      { stripe: { apiKey: "rk" }, fetch, sleep: noSleep },
    );
    expect(r.expected.api_key).toBe("[REDACTED]");
    expect(verifyReceipt(r).valid).toBe(true);
  });
});

describe("retries", () => {
  it("retries 429 and 5xx with backoff, then succeeds", async () => {
    const { fetch, calls } = mockFetch(sequence([() => json(429, {}, { "retry-after": "0" }), () => json(503, {}), () => json(200, { id: "re_1", status: "succeeded" })]));
    const sleeps: number[] = [];
    const v = createVerifier({ stripe: { apiKey: "rk" }, fetch, sleep: async (ms) => void sleeps.push(ms), httpRetry: { baseDelayMs: 100 } });
    const r = await v.verifyAction({ provider: "stripe", action: "refund.created", recordId: "re_1", expected: { status: "succeeded" } });
    expect(r.status).toBe("VERIFIED");
    expect(calls).toHaveLength(3);
    expect(r.attempts.httpRequests).toBe(3);
    expect(sleeps).toEqual([0, 200]);
  });

  it("UNVERIFIABLE when 5xx persists after retries", async () => {
    const { fetch, calls } = mockFetch(() => json(500, {}));
    const v = createVerifier({ stripe: { apiKey: "rk" }, fetch, sleep: noSleep, httpRetry: { maxRetries: 1 } });
    const r = await v.verifyAction({ provider: "stripe", action: "refund.created", recordId: "re_1", expected: { status: "succeeded" } });
    expect(r.status).toBe("UNVERIFIABLE");
    expect(r.evidence.httpStatus).toBe(500);
    expect(calls).toHaveLength(2);
  });

  it("retryOnMismatch re-reads until the write is visible (eventual consistency)", async () => {
    const { fetch, calls } = mockFetch(
      sequence([
        () => json(200, { id: "1", properties: { dealstage: "appointmentscheduled" } }),
        () => json(404, {}),
        () => json(200, { id: "1", properties: { dealstage: "closedwon" } }),
      ]),
    );
    const sleeps: number[] = [];
    const v = createVerifier({ hubspot: { accessToken: "t" }, fetch, sleep: async (ms) => void sleeps.push(ms) });
    const r = await v.verifyAction({
      provider: "hubspot",
      action: "deal.updated",
      recordId: "1",
      expected: { dealstage: "closedwon" },
      retryOnMismatch: { attempts: 4, delayMs: 750 },
    });
    expect(r.status).toBe("VERIFIED");
    expect(r.attempts.reads).toBe(3);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([750, 750]);
  });

  it("retryOnMismatch stops after the configured attempts and reports MISMATCH", async () => {
    const { fetch, calls } = mockFetch(() => json(200, { id: "1", properties: { dealstage: "open" } }));
    const v = createVerifier({ hubspot: { accessToken: "t" }, fetch, sleep: noSleep, retryOnMismatch: { attempts: 3, delayMs: 1 } });
    const r = await v.verifyAction({ provider: "hubspot", action: "deal.updated", recordId: "1", expected: { dealstage: "closedwon" } });
    expect(r.status).toBe("MISMATCH");
    expect(calls).toHaveLength(3);
  });

  it("retryOnMismatch does not retry UNVERIFIABLE auth failures", async () => {
    const { fetch, calls } = mockFetch(() => json(403, {}));
    const v = createVerifier({ hubspot: { accessToken: "t" }, fetch, sleep: noSleep });
    const r = await v.verifyAction({ provider: "hubspot", action: "deal.updated", recordId: "1", expected: { dealstage: "x" }, retryOnMismatch: { attempts: 5, delayMs: 1 } });
    expect(r.status).toBe("UNVERIFIABLE");
    expect(calls).toHaveLength(1);
  });
});
