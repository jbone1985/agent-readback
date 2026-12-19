import { describe, expect, it } from "vitest";
import { createVerifier } from "../src/verifier.js";
import { expectedProperties } from "../src/adapters/hubspot.js";
import { json, mockFetch, noSleep } from "./helpers.js";

const hubspot = { accessToken: "pat-test-token" };

describe("HubSpot adapter", () => {
  it("VERIFIED deal.updated and requests the expected properties", async () => {
    const { fetch, calls } = mockFetch(() =>
      json(200, { id: "555", properties: { dealstage: "closedwon", amount: "12000", custom_region: "emea" }, archived: false }),
    );
    const v = createVerifier({ hubspot, fetch, sleep: noSleep });
    const r = await v.verifyAction({
      provider: "hubspot",
      action: "deal.updated",
      recordId: "555",
      expected: { dealstage: "closedwon", amount: 12000, custom_region: "emea" },
    });
    expect(r.status).toBe("VERIFIED");
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/crm/v3/objects/deals/555");
    expect(url.searchParams.get("properties")!.split(",")).toContain("custom_region");
    expect(calls[0]!.headers.authorization).toBe("Bearer pat-test-token");
  });

  it("accepts the native { properties: {...} } expected shape", async () => {
    const { fetch } = mockFetch(() => json(200, { id: "1", properties: { lifecyclestage: "customer" } }));
    const v = createVerifier({ hubspot, fetch, sleep: noSleep });
    const r = await v.verifyAction({ provider: "hubspot", action: "contact.updated", recordId: "1", expected: { properties: { lifecyclestage: "customer" } } });
    expect(r.status).toBe("VERIFIED");
  });

  it("MISMATCH on wrong field for ticket and company", async () => {
    const { fetch, calls } = mockFetch((url) =>
      url.includes("/tickets/") ? json(200, { id: "9", properties: { hs_pipeline_stage: "2" } }) : json(200, { id: "8", properties: { industry: "RETAIL" } }),
    );
    const v = createVerifier({ hubspot, fetch, sleep: noSleep });
    const t = await v.verifyAction({ provider: "hubspot", action: "ticket.updated", recordId: "9", expected: { hs_pipeline_stage: "4" } });
    const c = await v.verifyAction({ provider: "hubspot", action: "company.updated", recordId: "8", expected: { industry: "SAAS" } });
    expect(t.status).toBe("MISMATCH");
    expect(c.status).toBe("MISMATCH");
    expect(calls[1]!.url).toContain("/crm/v3/objects/companies/8");
  });

  it("VERIFIED note.created checks body and associations", async () => {
    const { fetch, calls } = mockFetch(() =>
      json(200, {
        id: "77",
        properties: { hs_note_body: "<p>Called customer, refund approved</p>" },
        associations: { deals: { results: [{ id: "555", type: "note_to_deal" }] } },
      }),
    );
    const v = createVerifier({ hubspot, fetch, sleep: noSleep });
    const r = await v.verifyAction({
      provider: "hubspot",
      action: "note.created",
      recordId: "77",
      expected: { hs_note_body: { $contains: "refund approved" }, "associations.deals": { $includes: ["555"] } },
    });
    expect(r.status).toBe("VERIFIED");
    expect(calls[0]!.url).toContain("associations=contacts,companies,deals,tickets");
  });

  it("MISMATCH when note is missing (404)", async () => {
    const { fetch } = mockFetch(() => json(404, { status: "error" }));
    const v = createVerifier({ hubspot, fetch, sleep: noSleep });
    const r = await v.verifyAction({ provider: "hubspot", action: "note.created", recordId: "404", expected: { hs_note_body: { $exists: true } } });
    expect(r.status).toBe("MISMATCH");
  });

  it("MISMATCH when record is archived", async () => {
    const { fetch } = mockFetch(() => json(200, { id: "5", archived: true, properties: {} }));
    const v = createVerifier({ hubspot, fetch, sleep: noSleep });
    expect((await v.verifyAction({ provider: "hubspot", action: "deal.updated", recordId: "5", expected: { dealstage: "x" } })).status).toBe("MISMATCH");
  });

  it("UNVERIFIABLE on 403", async () => {
    const { fetch } = mockFetch(() => json(403, { message: "missing scope" }));
    const v = createVerifier({ hubspot, fetch, sleep: noSleep });
    const r = await v.verifyAction({ provider: "hubspot", action: "deal.updated", recordId: "5", expected: { dealstage: "x" } });
    expect(r.status).toBe("UNVERIFIABLE");
    expect(r.error).toMatch(/403/);
  });

  it("extracts expected property names", () => {
    expect(expectedProperties({ dealstage: "a", "properties.amount": 1, properties: { foo: 2 }, id: "3" }).sort()).toEqual(["amount", "dealstage", "foo"]);
  });
});
