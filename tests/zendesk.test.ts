import { describe, expect, it } from "vitest";
import { createVerifier } from "../src/verifier.js";
import { json, mockFetch, noSleep } from "./helpers.js";

const tokenAuth = { subdomain: "acme", email: "agent@acme.com", apiToken: "zd-token" };

describe("Zendesk adapter", () => {
  it("VERIFIED ticket.status with email/token basic auth", async () => {
    const { fetch, calls } = mockFetch(() => json(200, { ticket: { id: 35436, status: "pending", tags: ["a"] } }));
    const v = createVerifier({ zendesk: tokenAuth, fetch, sleep: noSleep });
    const r = await v.verifyAction({ provider: "zendesk", action: "ticket.status", recordId: "35436", expected: { status: "pending" } });
    expect(r.status).toBe("VERIFIED");
    expect(calls[0]!.url).toBe("https://acme.zendesk.com/api/v2/tickets/35436.json");
    const decoded = Buffer.from(calls[0]!.headers.authorization!.replace("Basic ", ""), "base64").toString();
    expect(decoded).toBe("agent@acme.com/token:zd-token");
    expect(JSON.stringify(r)).not.toContain("zd-token");
  });

  it("uses OAuth bearer when provided", async () => {
    const { fetch, calls } = mockFetch(() => json(200, { ticket: { id: 1, status: "open" } }));
    const v = createVerifier({ zendesk: { ...tokenAuth, oauthToken: "oauth-abc" }, fetch, sleep: noSleep });
    await v.verifyAction({ provider: "zendesk", action: "ticket.status", recordId: "1", expected: { status: "open" } });
    expect(calls[0]!.headers.authorization).toBe("Bearer oauth-abc");
  });

  it("ticket.tags uses array-includes (extra tags allowed)", async () => {
    const { fetch } = mockFetch(() => json(200, { ticket: { id: 1, tags: ["billing", "refund_issued", "vip"] } }));
    const v = createVerifier({ zendesk: tokenAuth, fetch, sleep: noSleep });
    const ok = await v.verifyAction({ provider: "zendesk", action: "ticket.tags", recordId: "1", expected: { tags: ["refund_issued", "billing"] } });
    const bad = await v.verifyAction({ provider: "zendesk", action: "ticket.tags", recordId: "1", expected: { tags: ["escalated"] } });
    expect(ok.status).toBe("VERIFIED");
    expect(ok.diffs[0]!.rule).toBe("includes");
    expect(bad.status).toBe("MISMATCH");
  });

  it("ticket.assigned compares assignee and group (numeric string equality)", async () => {
    const { fetch } = mockFetch(() => json(200, { ticket: { id: 1, assignee_id: 42, group_id: 7 } }));
    const v = createVerifier({ zendesk: tokenAuth, fetch, sleep: noSleep });
    expect((await v.verifyAction({ provider: "zendesk", action: "ticket.assigned", recordId: "1", expected: { assignee_id: "42", group_id: 7 } })).status).toBe("VERIFIED");
    expect((await v.verifyAction({ provider: "zendesk", action: "ticket.assigned", recordId: "1", expected: { assignee_id: 43 } })).status).toBe("MISMATCH");
  });

  it("ticket.solved defaults expected status to solved", async () => {
    const { fetch } = mockFetch((url) => json(200, { ticket: { id: 1, status: url.includes("/2.") ? "open" : "solved" } }));
    const v = createVerifier({ zendesk: tokenAuth, fetch, sleep: noSleep });
    const solved = await v.verifyAction({ provider: "zendesk", action: "ticket.solved", recordId: "1", expected: {} });
    const open = await v.verifyAction({ provider: "zendesk", action: "ticket.solved", recordId: "2", expected: {} });
    expect(solved.status).toBe("VERIFIED");
    expect(solved.expected).toEqual({ status: "solved" });
    expect(open.status).toBe("MISMATCH");
  });

  it("ticket.comment_posted finds a matching comment across pages", async () => {
    const { fetch, calls } = mockFetch((url) => {
      if (!url.includes("/comments")) return json(200, { ticket: { id: 1, status: "solved" } });
      if (url.includes("page=2")) return json(200, { comments: [{ id: 3, body: "Your refund has been issued.", public: true, author_id: 9 }], next_page: null });
      return json(200, { comments: [{ id: 2, body: "internal note", public: false }], next_page: "https://acme.zendesk.com/api/v2/tickets/1/comments.json?page=2" });
    });
    const v = createVerifier({ zendesk: tokenAuth, fetch, sleep: noSleep });
    const r = await v.verifyAction({
      provider: "zendesk",
      action: "ticket.comment_posted",
      recordId: "1",
      expected: { comment: { body: { $contains: "refund has been issued" }, public: true }, status: "solved" },
    });
    expect(r.status).toBe("VERIFIED");
    expect(calls).toHaveLength(3);
    expect(r.evidence.snapshot!.matched_comment).toMatchObject({ id: 3 });
  });

  it("ticket.comment_posted MISMATCH when comment is missing or internal-only", async () => {
    const { fetch } = mockFetch((url) =>
      url.includes("/comments") ? json(200, { comments: [{ id: 2, body: "Your refund has been issued.", public: false }], next_page: null }) : json(200, { ticket: { id: 1 } }),
    );
    const v = createVerifier({ zendesk: tokenAuth, fetch, sleep: noSleep });
    const r = await v.verifyAction({ provider: "zendesk", action: "ticket.comment_posted", recordId: "1", expected: { body: "Your refund has been issued.", public: true } });
    expect(r.status).toBe("MISMATCH");
    expect(r.diffs[0]).toMatchObject({ field: "comment", match: false });
  });

  it("MISMATCH when ticket does not exist (404)", async () => {
    const { fetch } = mockFetch(() => json(404, { error: "RecordNotFound" }));
    const v = createVerifier({ zendesk: tokenAuth, fetch, sleep: noSleep });
    expect((await v.verifyAction({ provider: "zendesk", action: "ticket.status", recordId: "999", expected: { status: "open" } })).status).toBe("MISMATCH");
  });

  it("UNVERIFIABLE on 401 and on missing subdomain", async () => {
    const { fetch } = mockFetch(() => json(401, {}));
    const v = createVerifier({ zendesk: tokenAuth, fetch, sleep: noSleep });
    expect((await v.verifyAction({ provider: "zendesk", action: "ticket.status", recordId: "1", expected: { status: "open" } })).status).toBe("UNVERIFIABLE");

    const saved = process.env.ZENDESK_SUBDOMAIN;
    delete process.env.ZENDESK_SUBDOMAIN;
    try {
      const v2 = createVerifier({ zendesk: { email: "a", apiToken: "b" }, fetch, sleep: noSleep });
      const r = await v2.verifyAction({ provider: "zendesk", action: "ticket.status", recordId: "1", expected: { status: "open" } });
      expect(r.status).toBe("UNVERIFIABLE");
      expect(r.error).toMatch(/subdomain/);
    } finally {
      if (saved !== undefined) process.env.ZENDESK_SUBDOMAIN = saved;
    }
  });
});
