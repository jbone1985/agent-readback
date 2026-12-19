import type { HubSpotConfig } from "../types.js";
import { apiErrorMessage, type Adapter, type ReadBack } from "./types.js";

export const HUBSPOT_ACTIONS = [
  "deal.updated",
  "contact.updated",
  "ticket.updated",
  "company.updated",
  "note.created",
] as const;

const OBJECTS: Record<(typeof HUBSPOT_ACTIONS)[number], { type: string; baseProps: readonly string[] }> = {
  "deal.updated": { type: "deals", baseProps: ["dealname", "dealstage", "pipeline", "amount", "closedate", "hubspot_owner_id"] },
  "contact.updated": { type: "contacts", baseProps: ["email", "firstname", "lastname", "lifecyclestage", "hs_lead_status", "hubspot_owner_id"] },
  "ticket.updated": { type: "tickets", baseProps: ["subject", "hs_pipeline", "hs_pipeline_stage", "hs_ticket_priority", "hubspot_owner_id"] },
  "company.updated": { type: "companies", baseProps: ["name", "domain", "industry", "lifecyclestage", "hubspot_owner_id"] },
  "note.created": { type: "notes", baseProps: ["hs_note_body", "hs_timestamp", "hubspot_owner_id"] },
};

/** Collect top-level property names referenced by expected (supports "properties.x" and dot paths). */
export function expectedProperties(expected: Record<string, unknown>): string[] {
  const props = new Set<string>();
  for (const key of Object.keys(expected)) {
    if (key === "properties" && expected[key] && typeof expected[key] === "object") {
      for (const p of Object.keys(expected[key] as Record<string, unknown>)) props.add(p);
    } else if (key.startsWith("properties.")) {
      props.add(key.slice("properties.".length).split(".")[0]!);
    } else {
      props.add(key.split(".")[0]!);
    }
  }
  props.delete("id");
  props.delete("archived");
  props.delete("createdAt");
  props.delete("updatedAt");
  props.delete("associations");
  return [...props];
}

export function createHubSpotAdapter(config: HubSpotConfig = {}, env: NodeJS.ProcessEnv = process.env): Adapter {
  const baseUrl = (config.baseUrl ?? "https://api.hubapi.com").replace(/\/$/, "");
  const token = config.accessToken ?? env.HUBSPOT_ACCESS_TOKEN;

  return {
    provider: "hubspot",
    actions: HUBSPOT_ACTIONS,
    defaults: () => ({}),
    async read({ action, recordId, expected }, ctx): Promise<ReadBack> {
      const spec = OBJECTS[action as (typeof HUBSPOT_ACTIONS)[number]];
      const props = [...new Set([...(spec?.baseProps ?? []), ...expectedProperties(expected)])];
      const assoc = action === "note.created" ? "&associations=contacts,companies,deals,tickets" : "";
      const endpoint = `${baseUrl}/crm/v3/objects/${spec?.type ?? "unknown"}/${encodeURIComponent(recordId)}?properties=${props.map(encodeURIComponent).join(",")}${assoc}`;
      if (!spec) return { endpoint, httpStatus: null, requests: 0, outcome: "error", snapshot: null, error: `unsupported HubSpot action: ${action}` };
      if (!token) {
        return { endpoint, httpStatus: null, requests: 0, outcome: "error", snapshot: null, error: "missing HubSpot credentials: set HUBSPOT_ACCESS_TOKEN (read-only CRM scopes recommended)" };
      }
      const res = await ctx.get(endpoint, { authorization: `Bearer ${token}` });
      if (res.status === 404) {
        return { endpoint, httpStatus: 404, requests: res.requests, outcome: "not_found", snapshot: null, error: `HubSpot ${spec.type.replace(/s$/, "")} ${recordId} not found` };
      }
      if (res.status !== 200) {
        return { endpoint, httpStatus: res.status, requests: res.requests, outcome: "error", snapshot: null, error: apiErrorMessage("HubSpot", res) };
      }
      const body = (res.body ?? {}) as Record<string, unknown>;
      if (body.archived === true) {
        return { endpoint, httpStatus: 200, requests: res.requests, outcome: "not_found", snapshot: { id: body.id, archived: true }, error: `HubSpot record ${recordId} is archived` };
      }
      const properties = (body.properties ?? {}) as Record<string, unknown>;
      const snapshot: Record<string, unknown> = {
        id: body.id,
        ...properties,
        properties,
        archived: body.archived ?? false,
        createdAt: body.createdAt,
        updatedAt: body.updatedAt,
      };
      if (action === "note.created") {
        const associations = (body.associations ?? {}) as Record<string, { results?: { id?: unknown }[] }>;
        const flat: Record<string, unknown[]> = {};
        for (const [kind, val] of Object.entries(associations)) {
          flat[kind] = (val?.results ?? []).map((r) => String(r.id));
        }
        snapshot.associations = flat;
      }
      return { endpoint, httpStatus: 200, requests: res.requests, outcome: "ok", snapshot };
    },
  };
}
