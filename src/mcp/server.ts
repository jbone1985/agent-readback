#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { AuditLogger } from "../audit.js";
import { sendMismatchAlert } from "../alerts.js";
import { supportedActions, verifyAction } from "../verifier.js";
import { verifyReceipt } from "../receipt.js";
import type { VerificationRequest } from "../types.js";

export const SERVER_NAME = "agent-readback";
export const SERVER_VERSION = "0.1.0";

const audit = new AuditLogger({ filePath: process.env.AGENT_READBACK_AUDIT_PATH || undefined });

const metadataSchema = z
  .object({
    workflow: z.string().optional(),
    customerId: z.string().optional(),
    agentId: z.string().optional(),
    claimedSuccess: z.boolean().optional(),
  })
  .optional();

/** Build the MCP server with the verify_action, check_receipt and readback_stats tools. */
export function createMcpServer(): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    "verify_action",
    {
      title: "Verify an agent action by reading back the target system",
      description:
        "Independently reads the live record from Stripe, HubSpot or Zendesk with a read-only token and compares it to the expected outcome. " +
        "Returns VERIFIED, MISMATCH or UNVERIFIABLE with field diffs and a SHA-256 receipt. " +
        "Call this after a write tool call and before telling the user the action is done. Only VERIFIED means the change is confirmed. " +
        `Supported actions: ${JSON.stringify(supportedActions())}`,
      inputSchema: {
        provider: z.enum(["stripe", "hubspot", "zendesk"]),
        action: z.string().describe("e.g. refund.created, deal.updated, ticket.solved"),
        recordId: z.string().describe("ID of the record the agent created or changed"),
        expected: z.record(z.string(), z.unknown()).describe("Fields the record must have, e.g. { status: \"succeeded\" }"),
        metadata: metadataSchema,
        retryOnMismatch: z
          .object({ attempts: z.number().int().min(1).max(20), delayMs: z.number().int().min(0) })
          .optional()
          .describe("Re-read while mismatched to tolerate write propagation lag"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      const request = args as VerificationRequest;
      const result = await verifyAction(request);
      await audit.record(result);
      if (result.status !== "VERIFIED") await sendMismatchAlert(result, { includeUnverifiable: false });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        isError: result.status !== "VERIFIED",
      };
    },
  );

  server.registerTool(
    "check_receipt",
    {
      title: "Check a read-back receipt for tampering",
      description: "Recomputes the canonical SHA-256 hash of a saved verification result and reports whether its receipt is intact.",
      inputSchema: { result: z.record(z.string(), z.unknown()).describe("A full VerificationResult including its receipt") },
      annotations: { readOnlyHint: true },
    },
    async ({ result }) => {
      const check = verifyReceipt(result);
      return { content: [{ type: "text", text: JSON.stringify(check) }], isError: !check.valid };
    },
  );

  server.registerTool(
    "readback_stats",
    {
      title: "Claimed vs verified success rates",
      description: "Returns claimed vs verified success rates for verifications run in this MCP session, overall, by workflow and by customer.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => ({ content: [{ type: "text", text: JSON.stringify(audit.getStats(), null, 2) }] }),
  );

  return server;
}

export async function main(): Promise<void> {
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main().catch((err) => {
    console.error("agent-readback MCP server failed:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
