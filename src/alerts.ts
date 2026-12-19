import type { VerificationResult } from "./types.js";

export interface AlertOptions {
  /** Slack incoming webhook URL. Falls back to SLACK_WEBHOOK_URL. */
  slackWebhookUrl?: string;
  /** Generic JSON webhook URL. Falls back to AGENT_READBACK_WEBHOOK_URL. */
  webhookUrl?: string;
  /** Also alert on UNVERIFIABLE results (default false: only MISMATCH). */
  includeUnverifiable?: boolean;
  fetch?: typeof fetch;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface AlertDelivery {
  target: "slack" | "webhook";
  ok: boolean;
  httpStatus: number | null;
  error?: string;
}

export interface AlertOutcome {
  sent: boolean;
  deliveries: AlertDelivery[];
  reason?: string;
}

function fmt(v: unknown): string {
  if (v === undefined) return "undefined";
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > 300 ? s.slice(0, 297) + "..." : s;
}

/** Slack Block Kit payload describing a failed verification. */
export function formatSlackAlert(result: VerificationResult): Record<string, unknown> {
  const title = result.status === "MISMATCH" ? "Agent read-back MISMATCH" : `Agent read-back ${result.status}`;
  const meta = result.metadata ?? {};
  const contextBits = [
    meta.workflow ? `workflow: ${meta.workflow}` : null,
    meta.customerId ? `customer: ${meta.customerId}` : null,
    meta.agentId ? `agent: ${meta.agentId}` : null,
  ].filter(Boolean);

  const diffLines = result.diffs
    .filter((d) => !d.match)
    .map((d) => `• *${d.field}*: expected ` + "`" + fmt(d.expected) + "`" + `, actual ` + "`" + fmt(d.actual) + "`" + (d.reason ? ` (${d.reason})` : ""));

  const blocks: Record<string, unknown>[] = [
    { type: "header", text: { type: "plain_text", text: title, emoji: false } },
    {
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*Provider:*\n${result.provider}` },
        { type: "mrkdwn", text: `*Action:*\n${result.action}` },
        { type: "mrkdwn", text: `*Record:*\n${result.recordId}` },
        { type: "mrkdwn", text: `*HTTP:*\n${result.evidence.httpStatus ?? "no response"}` },
      ],
    },
  ];
  if (diffLines.length) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `*Field diffs:*\n${diffLines.join("\n")}` } });
  }
  if (result.error) {
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `*Reason:* ${result.error}` } });
  }
  blocks.push({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: [...contextBits, `receipt: ${result.receipt.hash.slice(0, 16)}…`, `checked: ${result.evidence.fetchedAt}`].join(" · "),
      },
    ],
  });

  return {
    text: `${title}: ${result.provider} ${result.action} ${result.recordId}`,
    blocks,
  };
}

/** Generic JSON webhook payload. */
export function formatWebhookAlert(result: VerificationResult): Record<string, unknown> {
  return {
    type: `agent_readback.${result.status.toLowerCase()}`,
    status: result.status,
    provider: result.provider,
    action: result.action,
    recordId: result.recordId,
    diffs: result.diffs.filter((d) => !d.match),
    error: result.error ?? null,
    metadata: result.metadata ?? null,
    evidence: { fetchedAt: result.evidence.fetchedAt, httpStatus: result.evidence.httpStatus, endpoint: result.evidence.endpoint },
    receipt: result.receipt,
  };
}

async function post(url: string, payload: unknown, fetchImpl: typeof fetch, timeoutMs: number, target: AlertDelivery["target"]): Promise<AlertDelivery> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    return { target, ok: res.ok, httpStatus: res.status, ...(res.ok ? {} : { error: `webhook returned HTTP ${res.status}` }) };
  } catch (err) {
    const aborted = controller.signal.aborted;
    return { target, ok: false, httpStatus: null, error: aborted ? `timeout after ${timeoutMs}ms` : "webhook request failed" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Send an alert when a verification failed. By default only MISMATCH results
 * trigger alerts; set `includeUnverifiable` to also alert on UNVERIFIABLE.
 * Never throws; delivery failures are reported in the outcome.
 */
export async function sendMismatchAlert(result: VerificationResult, options: AlertOptions = {}): Promise<AlertOutcome> {
  const env = options.env ?? process.env;
  const shouldSend = result.status === "MISMATCH" || (options.includeUnverifiable === true && result.status === "UNVERIFIABLE");
  if (!shouldSend) return { sent: false, deliveries: [], reason: `no alert for status ${result.status}` };

  const slack = options.slackWebhookUrl ?? env.SLACK_WEBHOOK_URL;
  const hook = options.webhookUrl ?? env.AGENT_READBACK_WEBHOOK_URL;
  if (!slack && !hook) return { sent: false, deliveries: [], reason: "no slackWebhookUrl or webhookUrl configured" };

  const fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const timeoutMs = options.timeoutMs ?? 10_000;
  const jobs: Promise<AlertDelivery>[] = [];
  if (slack) jobs.push(post(slack, formatSlackAlert(result), fetchImpl, timeoutMs, "slack"));
  if (hook) jobs.push(post(hook, formatWebhookAlert(result), fetchImpl, timeoutMs, "webhook"));
  const deliveries = await Promise.all(jobs);
  return { sent: deliveries.some((d) => d.ok), deliveries };
}
