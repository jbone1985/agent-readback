import type { ZendeskConfig } from "../types.js";
import { apiErrorMessage, pick, type Adapter, type AdapterContext, type ReadBack } from "./types.js";
import type { HttpResponse } from "../http.js";

export const ZENDESK_ACTIONS = [
  "ticket.status",
  "ticket.tags",
  "ticket.assigned",
  "ticket.comment_posted",
  "ticket.solved",
] as const;

const TICKET_FIELDS = [
  "id",
  "status",
  "tags",
  "assignee_id",
  "group_id",
  "priority",
  "subject",
  "type",
  "requester_id",
  "organization_id",
  "updated_at",
  "custom_status_id",
] as const;

const COMMENT_FIELDS = ["id", "author_id", "body", "plain_body", "public", "created_at"] as const;
const MAX_COMMENT_PAGES = 10;

interface CommentMatch {
  found: boolean;
  comment: Record<string, unknown> | null;
  checked: number;
}

function authHeader(cfg: { oauthToken?: string; email?: string; apiToken?: string }): string | null {
  if (cfg.oauthToken) return `Bearer ${cfg.oauthToken}`;
  if (cfg.email && cfg.apiToken) {
    return `Basic ${Buffer.from(`${cfg.email}/token:${cfg.apiToken}`, "utf8").toString("base64")}`;
  }
  return null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Comment criteria: either nested under `comment` or given as top-level comment fields. */
export function commentCriteria(expected: Record<string, unknown>): Record<string, unknown> {
  if (isPlainObject(expected.comment)) return expected.comment;
  const out: Record<string, unknown> = {};
  for (const k of ["body", "plain_body", "public", "author_id", "comment_id"]) {
    if (expected[k] !== undefined) out[k] = expected[k];
  }
  return out;
}

function textMatches(comment: Record<string, unknown>, wanted: unknown): boolean {
  const body = typeof comment.body === "string" ? comment.body : "";
  const plain = typeof comment.plain_body === "string" ? comment.plain_body : "";
  if (typeof wanted === "string") {
    const w = wanted.trim();
    return body.trim() === w || plain.trim() === w || body.includes(w) || plain.includes(w);
  }
  if (isPlainObject(wanted) && typeof wanted.$contains === "string") {
    return body.includes(wanted.$contains) || plain.includes(wanted.$contains);
  }
  return false;
}

function commentMatches(comment: Record<string, unknown>, criteria: Record<string, unknown>): boolean {
  for (const [key, wanted] of Object.entries(criteria)) {
    if (key === "body" || key === "plain_body") {
      if (!textMatches(comment, wanted)) return false;
    } else if (key === "comment_id") {
      if (String(comment.id) !== String(wanted)) return false;
    } else if (key === "author_id") {
      if (String(comment.author_id) !== String(wanted)) return false;
    } else if (key === "public") {
      if (comment.public !== wanted) return false;
    } else {
      return false;
    }
  }
  return true;
}

export function createZendeskAdapter(config: ZendeskConfig = {}, env: NodeJS.ProcessEnv = process.env): Adapter {
  const subdomain = config.subdomain ?? env.ZENDESK_SUBDOMAIN;
  const auth = authHeader({
    oauthToken: config.oauthToken ?? env.ZENDESK_OAUTH_TOKEN,
    email: config.email ?? env.ZENDESK_EMAIL,
    apiToken: config.apiToken ?? env.ZENDESK_API_TOKEN,
  });
  const safeSub = subdomain && /^[a-z0-9-]+$/i.test(subdomain) ? subdomain : null;
  const baseUrl = (config.baseUrl ?? (safeSub ? `https://${safeSub}.zendesk.com` : "https://<ZENDESK_SUBDOMAIN>.zendesk.com")).replace(/\/$/, "");

  async function readComments(
    ticketId: string,
    criteria: Record<string, unknown>,
    ctx: AdapterContext,
  ): Promise<{ match: CommentMatch; failure?: HttpResponse; requests: number }> {
    let url: string | null = `${baseUrl}/api/v2/tickets/${encodeURIComponent(ticketId)}/comments.json?sort_order=desc&per_page=100`;
    let requests = 0;
    let checked = 0;
    for (let page = 0; url && page < MAX_COMMENT_PAGES; page++) {
      const res = await ctx.get(url, { authorization: auth! });
      requests += res.requests;
      if (res.status !== 200) return { match: { found: false, comment: null, checked }, failure: res, requests };
      const body = (res.body ?? {}) as { comments?: Record<string, unknown>[]; next_page?: string | null };
      for (const c of body.comments ?? []) {
        checked++;
        if (commentMatches(c, criteria)) {
          return { match: { found: true, comment: pick(c, COMMENT_FIELDS), checked }, requests };
        }
      }
      url = typeof body.next_page === "string" && body.next_page.startsWith(baseUrl) ? body.next_page : null;
    }
    return { match: { found: false, comment: null, checked }, requests };
  }

  return {
    provider: "zendesk",
    actions: ZENDESK_ACTIONS,
    defaults: (action) => (action === "ticket.solved" ? { status: "solved" } : {}),
    async read({ action, recordId, expected }, ctx): Promise<ReadBack> {
      const endpoint = `${baseUrl}/api/v2/tickets/${encodeURIComponent(recordId)}.json`;
      if (!(ZENDESK_ACTIONS as readonly string[]).includes(action)) {
        return { endpoint, httpStatus: null, requests: 0, outcome: "error", snapshot: null, error: `unsupported Zendesk action: ${action}` };
      }
      if (!config.baseUrl && !safeSub) {
        return { endpoint, httpStatus: null, requests: 0, outcome: "error", snapshot: null, error: "missing or invalid Zendesk subdomain: set ZENDESK_SUBDOMAIN" };
      }
      if (!auth) {
        return { endpoint, httpStatus: null, requests: 0, outcome: "error", snapshot: null, error: "missing Zendesk credentials: set ZENDESK_OAUTH_TOKEN, or ZENDESK_EMAIL + ZENDESK_API_TOKEN" };
      }
      const res = await ctx.get(endpoint, { authorization: auth });
      if (res.status === 404) {
        return { endpoint, httpStatus: 404, requests: res.requests, outcome: "not_found", snapshot: null, error: `Zendesk ticket ${recordId} not found` };
      }
      if (res.status !== 200) {
        return { endpoint, httpStatus: res.status, requests: res.requests, outcome: "error", snapshot: null, error: apiErrorMessage("Zendesk", res) };
      }
      const ticket = ((res.body ?? {}) as { ticket?: Record<string, unknown> }).ticket ?? {};
      const snapshot: Record<string, unknown> = pick(ticket, TICKET_FIELDS);
      let requests = res.requests;

      if (action === "ticket.comment_posted") {
        const criteria = commentCriteria(expected);
        const commentsEndpoint = `${baseUrl}/api/v2/tickets/${encodeURIComponent(recordId)}/comments.json`;
        const { match, failure, requests: cr } = await readComments(recordId, criteria, ctx);
        requests += cr;
        if (failure) {
          if (failure.status === 404) {
            return { endpoint: commentsEndpoint, httpStatus: 404, requests, outcome: "not_found", snapshot: null, error: `Zendesk ticket ${recordId} not found` };
          }
          return { endpoint: commentsEndpoint, httpStatus: failure.status, requests, outcome: "error", snapshot: null, error: apiErrorMessage("Zendesk", failure) };
        }
        snapshot.comment_found = match.found;
        snapshot.matched_comment = match.comment;
        snapshot.comments_checked = match.checked;
      }
      return { endpoint, httpStatus: 200, requests, outcome: "ok", snapshot };
    },
  };
}
