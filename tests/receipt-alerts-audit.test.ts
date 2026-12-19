import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createVerifier } from "../src/verifier.js";
import { verifyReceipt } from "../src/receipt.js";
import { formatSlackAlert, formatWebhookAlert, sendMismatchAlert } from "../src/alerts.js";
import { AuditLogger, parseAuditJsonl, statsFor } from "../src/audit.js";
import type { VerificationResult } from "../src/types.js";
import { json, mockFetch, noSleep } from "./helpers.js";

async function sample(status: "succeeded" | "failed" = "failed", metadata?: VerificationResult["metadata"]): Promise<VerificationResult> {
  const { fetch } = mockFetch(() => json(200, { id: "re_1", status, amount: 100 }));
  const v = createVerifier({ stripe: { apiKey: "rk" }, fetch, sleep: noSleep });
  return v.verifyAction({ provider: "stripe", action: "refund.created", recordId: "re_1", expected: { status: "succeeded" }, ...(metadata ? { metadata } : {}) });
}

describe("receipts", () => {
  it("issues a sha256 receipt that verifies", async () => {
    const r = await sample("succeeded");
    expect(r.receipt.algorithm).toBe("sha256");
    expect(r.receipt.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyReceipt(r)).toEqual({ valid: true });
    // Key order does not matter after JSON round-trip / reordering.
    const reordered = JSON.parse(JSON.stringify({ receipt: r.receipt, ...Object.fromEntries(Object.entries(r).reverse()) }));
    expect(verifyReceipt(reordered).valid).toBe(true);
  });

  it("detects tampering with status, diffs, evidence, issuedAt", async () => {
    const r = await sample("failed");
    expect(r.status).toBe("MISMATCH");
    expect(verifyReceipt({ ...r, status: "VERIFIED" }).valid).toBe(false);
    expect(verifyReceipt({ ...r, diffs: [] }).valid).toBe(false);
    expect(verifyReceipt({ ...r, evidence: { ...r.evidence, httpStatus: 201 } }).valid).toBe(false);
    expect(verifyReceipt({ ...r, recordId: "re_2" }).valid).toBe(false);
    expect(verifyReceipt({ ...r, receipt: { ...r.receipt, issuedAt: "2020-01-01T00:00:00.000Z" } }).valid).toBe(false);
    expect(verifyReceipt({ ...r, metadata: { workflow: "added" } }).valid).toBe(false);
    expect(verifyReceipt({ status: "VERIFIED" }).valid).toBe(false);
    expect(verifyReceipt(null).valid).toBe(false);
  });
});

describe("alerts", () => {
  it("formats Slack Block Kit with exact field diffs", async () => {
    const r = await sample("failed", { workflow: "refunds", customerId: "acme" });
    const payload = formatSlackAlert(r) as { text: string; blocks: unknown[] };
    const text = JSON.stringify(payload);
    expect(payload.blocks[0]).toMatchObject({ type: "header" });
    expect(text).toContain("Agent read-back MISMATCH");
    expect(text).toContain("*status*");
    expect(text).toContain("succeeded");
    expect(text).toContain("failed");
    expect(text).toContain("customer: acme");
    expect(formatWebhookAlert(r)).toMatchObject({ type: "agent_readback.mismatch", status: "MISMATCH" });
  });

  it("posts to Slack and generic webhook only on MISMATCH", async () => {
    const mismatch = await sample("failed");
    const verified = await sample("succeeded");
    const posts: { url: string; body: unknown }[] = [];
    const fetch = (async (url: string, init?: RequestInit) => {
      posts.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response("ok", { status: 200 });
    }) as typeof globalThis.fetch;

    const skip = await sendMismatchAlert(verified, { slackWebhookUrl: "https://hooks.slack.test/x", fetch, env: {} });
    expect(skip.sent).toBe(false);
    expect(posts).toHaveLength(0);

    const out = await sendMismatchAlert(mismatch, { slackWebhookUrl: "https://hooks.slack.test/x", webhookUrl: "https://example.test/hook", fetch, env: {} });
    expect(out.sent).toBe(true);
    expect(out.deliveries.map((d) => d.target)).toEqual(["slack", "webhook"]);
    expect(posts.map((p) => p.url)).toEqual(["https://hooks.slack.test/x", "https://example.test/hook"]);
  });

  it("reports missing webhook configuration and delivery failure without throwing", async () => {
    const mismatch = await sample("failed");
    expect((await sendMismatchAlert(mismatch, { env: {} })).reason).toMatch(/no slackWebhookUrl/);
    const fetch = (async () => new Response("bad", { status: 500 })) as typeof globalThis.fetch;
    const out = await sendMismatchAlert(mismatch, { webhookUrl: "https://example.test/hook", fetch, env: {} });
    expect(out.sent).toBe(false);
    expect(out.deliveries[0]).toMatchObject({ ok: false, httpStatus: 500 });
  });
});

describe("audit log", () => {
  it("computes claimed vs verified rates overall, by workflow and by customer, and writes JSONL", async () => {
    const dir = await mkdtemp(join(tmpdir(), "readback-"));
    const file = join(dir, "audit.jsonl");
    const log = new AuditLogger({ filePath: file });

    await log.record(await sample("succeeded", { workflow: "refunds", customerId: "acme" }));
    await log.record(await sample("failed", { workflow: "refunds", customerId: "acme" }));
    await log.record(await sample("succeeded", { workflow: "billing", customerId: "globex" }));
    await log.record(await sample("succeeded", { workflow: "billing", customerId: "globex", claimedSuccess: false }));

    const s = log.getStats();
    expect(s.overall).toMatchObject({ total: 4, claimedSuccesses: 3, verified: 3, mismatches: 1, claimedSuccessRate: 0.75, verifiedSuccessRate: 0.75, falseClaims: 1 });
    expect(s.byWorkflow.refunds).toMatchObject({ total: 2, claimedSuccessRate: 1, verifiedSuccessRate: 0.5, falseClaims: 1 });
    expect(s.byWorkflow.billing).toMatchObject({ total: 2, claimedSuccessRate: 0.5, verifiedSuccessRate: 1 });
    expect(s.byCustomer.acme!.verifiedSuccessRate).toBe(0.5);
    expect(s.byCustomer.globex!.total).toBe(2);

    const lines = (await readFile(file, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(4);
    const parsed = parseAuditJsonl(lines.join("\n"));
    expect(statsFor(parsed)).toEqual(s);

    const loaded = new AuditLogger();
    expect(await loaded.load(file)).toBe(4);
    expect(loaded.getStats().overall.total).toBe(4);
  });

  it("rejects malformed JSONL", () => {
    expect(() => parseAuditJsonl("{not json")).toThrow(/line 1/);
  });
});
