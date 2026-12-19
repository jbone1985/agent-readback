import { describe, expect, it } from "vitest";
import { createVerifier } from "../src/verifier.js";
import { fixedNow, json, mockFetch, noSleep } from "./helpers.js";

const stripe = { apiKey: "rk_test_readonly" };

describe("Stripe adapter", () => {
  it("VERIFIED refund.created with numeric and metadata partial match", async () => {
    const { fetch, calls } = mockFetch(() =>
      json(200, { id: "re_1", object: "refund", status: "succeeded", amount: 2500, currency: "usd", charge: "ch_1", metadata: { order: "A1", source: "agent" }, receipt_number: "x" }),
    );
    const v = createVerifier({ stripe, fetch, sleep: noSleep, now: fixedNow });
    const r = await v.verifyAction({
      provider: "stripe",
      action: "refund.created",
      recordId: "re_1",
      expected: { status: "succeeded", amount: "2500", metadata: { order: "A1" } },
    });
    expect(r.status).toBe("VERIFIED");
    expect(r.diffs.every((d) => d.match)).toBe(true);
    expect(r.evidence.endpoint).toBe("https://api.stripe.com/v1/refunds/re_1");
    expect(r.evidence.httpStatus).toBe(200);
    expect(r.evidence.snapshot).not.toHaveProperty("receipt_number"); // allowlisted snapshot
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.headers.authorization).toBe("Bearer rk_test_readonly");
    expect(JSON.stringify(r)).not.toContain("rk_test_readonly");
  });

  it("MISMATCH when a field is wrong", async () => {
    const { fetch } = mockFetch(() => json(200, { id: "in_1", status: "open", amount_paid: 0 }));
    const v = createVerifier({ stripe, fetch, sleep: noSleep });
    const r = await v.verifyAction({ provider: "stripe", action: "invoice.status", recordId: "in_1", expected: { status: "paid" } });
    expect(r.status).toBe("MISMATCH");
    expect(r.diffs).toEqual([expect.objectContaining({ field: "status", expected: "paid", actual: "open", match: false })]);
  });

  it("MISMATCH when the record does not exist (404)", async () => {
    const { fetch } = mockFetch(() => json(404, { error: { code: "resource_missing" } }));
    const v = createVerifier({ stripe, fetch, sleep: noSleep });
    const r = await v.verifyAction({ provider: "stripe", action: "subscription.status", recordId: "sub_missing", expected: { status: "canceled" } });
    expect(r.status).toBe("MISMATCH");
    expect(r.evidence.httpStatus).toBe(404);
    expect(r.diffs[0]).toMatchObject({ field: "_record", match: false });
  });

  it("MISMATCH when a customer was deleted", async () => {
    const { fetch } = mockFetch(() => json(200, { id: "cus_1", deleted: true }));
    const v = createVerifier({ stripe, fetch, sleep: noSleep });
    const r = await v.verifyAction({ provider: "stripe", action: "customer.updated", recordId: "cus_1", expected: { email: "a@b.c" } });
    expect(r.status).toBe("MISMATCH");
  });

  it("VERIFIED charge.status and customer.updated", async () => {
    const { fetch, calls } = mockFetch((url) =>
      url.includes("/charges/") ? json(200, { id: "ch_1", status: "succeeded", refunded: true, amount_refunded: 500 }) : json(200, { id: "cus_1", email: "new@example.com", name: "New" }),
    );
    const v = createVerifier({ stripe, fetch, sleep: noSleep });
    expect((await v.verifyAction({ provider: "stripe", action: "charge.status", recordId: "ch_1", expected: { refunded: true, amount_refunded: 500 } })).status).toBe("VERIFIED");
    expect((await v.verifyAction({ provider: "stripe", action: "customer.updated", recordId: "cus_1", expected: { email: "new@example.com" } })).status).toBe("VERIFIED");
    expect(calls[0]!.url).toBe("https://api.stripe.com/v1/charges/ch_1");
    expect(calls[1]!.url).toBe("https://api.stripe.com/v1/customers/cus_1");
  });

  it("UNVERIFIABLE on 401 without retrying", async () => {
    const { fetch, calls } = mockFetch(() => json(401, { error: "bad key" }));
    const v = createVerifier({ stripe, fetch, sleep: noSleep });
    const r = await v.verifyAction({ provider: "stripe", action: "refund.created", recordId: "re_1", expected: { status: "succeeded" } });
    expect(r.status).toBe("UNVERIFIABLE");
    expect(r.error).toMatch(/401/);
    expect(calls).toHaveLength(1);
  });

  it("UNVERIFIABLE when credentials are missing", async () => {
    const { fetch, calls } = mockFetch(() => json(200, {}));
    const v = createVerifier({ stripe: { apiKey: "" }, fetch, sleep: noSleep });
    const saved = process.env.STRIPE_API_KEY;
    delete process.env.STRIPE_API_KEY;
    try {
      const r = await v.verifyAction({ provider: "stripe", action: "refund.created", recordId: "re_1", expected: { status: "succeeded" } });
      expect(r.status).toBe("UNVERIFIABLE");
      expect(r.error).toMatch(/missing Stripe credentials/);
      expect(calls).toHaveLength(0);
    } finally {
      if (saved !== undefined) process.env.STRIPE_API_KEY = saved;
    }
  });

  it("UNVERIFIABLE on network error after retries", async () => {
    const { fetch, calls } = mockFetch(() => new TypeError("fetch failed"));
    const v = createVerifier({ stripe, fetch, sleep: noSleep, httpRetry: { maxRetries: 2, baseDelayMs: 1 } });
    const r = await v.verifyAction({ provider: "stripe", action: "refund.created", recordId: "re_1", expected: { status: "succeeded" } });
    expect(r.status).toBe("UNVERIFIABLE");
    expect(r.error).toMatch(/fetch failed/);
    expect(calls).toHaveLength(3);
  });

  it("UNVERIFIABLE on timeout", async () => {
    const fetch = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      })) as typeof globalThis.fetch;
    const v = createVerifier({ stripe, fetch, sleep: noSleep, timeoutMs: 20, httpRetry: { maxRetries: 0 } });
    const r = await v.verifyAction({ provider: "stripe", action: "refund.created", recordId: "re_1", expected: { status: "succeeded" } });
    expect(r.status).toBe("UNVERIFIABLE");
    expect(r.error).toMatch(/timeout/);
  });
});
