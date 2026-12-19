import type { StripeConfig } from "../types.js";
import { apiErrorMessage, pick, type Adapter, type ReadBack } from "./types.js";

export const STRIPE_ACTIONS = [
  "refund.created",
  "invoice.status",
  "subscription.status",
  "charge.status",
  "customer.updated",
] as const;

const RESOURCES: Record<(typeof STRIPE_ACTIONS)[number], { path: string; fields: readonly string[] }> = {
  "refund.created": {
    path: "refunds",
    fields: ["id", "object", "amount", "currency", "status", "charge", "payment_intent", "reason", "created", "metadata", "failure_reason"],
  },
  "invoice.status": {
    path: "invoices",
    fields: ["id", "object", "status", "paid", "amount_due", "amount_paid", "amount_remaining", "currency", "customer", "subscription", "metadata", "number"],
  },
  "subscription.status": {
    path: "subscriptions",
    fields: ["id", "object", "status", "customer", "cancel_at_period_end", "canceled_at", "current_period_end", "collection_method", "metadata"],
  },
  "charge.status": {
    path: "charges",
    fields: ["id", "object", "status", "paid", "refunded", "amount", "amount_refunded", "currency", "customer", "disputed", "metadata"],
  },
  "customer.updated": {
    path: "customers",
    fields: ["id", "object", "email", "name", "phone", "description", "currency", "default_source", "invoice_prefix", "metadata"],
  },
};

export function createStripeAdapter(config: StripeConfig = {}, env: NodeJS.ProcessEnv = process.env): Adapter {
  const baseUrl = (config.baseUrl ?? "https://api.stripe.com").replace(/\/$/, "");
  const apiKey = config.apiKey ?? env.STRIPE_API_KEY;

  return {
    provider: "stripe",
    actions: STRIPE_ACTIONS,
    defaults: () => ({}),
    async read({ action, recordId }, ctx): Promise<ReadBack> {
      const spec = RESOURCES[action as (typeof STRIPE_ACTIONS)[number]];
      const endpoint = `${baseUrl}/v1/${spec?.path ?? "unknown"}/${encodeURIComponent(recordId)}`;
      if (!spec) return { endpoint, httpStatus: null, requests: 0, outcome: "error", snapshot: null, error: `unsupported Stripe action: ${action}` };
      if (!apiKey) {
        return { endpoint, httpStatus: null, requests: 0, outcome: "error", snapshot: null, error: "missing Stripe credentials: set STRIPE_API_KEY (a read-only restricted key is recommended)" };
      }
      const res = await ctx.get(endpoint, { authorization: `Bearer ${apiKey}` });
      if (res.status === 404) {
        return { endpoint, httpStatus: 404, requests: res.requests, outcome: "not_found", snapshot: null, error: `Stripe ${spec.path.replace(/s$/, "")} ${recordId} not found` };
      }
      if (res.status !== 200) {
        return { endpoint, httpStatus: res.status, requests: res.requests, outcome: "error", snapshot: null, error: apiErrorMessage("Stripe", res) };
      }
      const body = res.body as Record<string, unknown> | null;
      if (body && body.deleted === true) {
        return { endpoint, httpStatus: 200, requests: res.requests, outcome: "not_found", snapshot: { id: body.id, deleted: true }, error: `Stripe record ${recordId} is deleted` };
      }
      return { endpoint, httpStatus: 200, requests: res.requests, outcome: "ok", snapshot: pick(body, spec.fields) };
    },
  };
}
