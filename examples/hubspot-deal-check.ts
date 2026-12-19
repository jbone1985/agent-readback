// Run: HUBSPOT_ACCESS_TOKEN=pat-... npx tsx examples/hubspot-deal-check.ts 12345678901
import { verifyAction, AuditLogger } from "../src/index.js";

const audit = new AuditLogger({ filePath: "readback-audit.jsonl" });

const result = await verifyAction({
  provider: "hubspot",
  action: "deal.updated",
  recordId: process.argv[2] ?? "12345678901",
  expected: { dealstage: "closedwon", amount: 12000 },
  metadata: { workflow: "revops-deal-updates", agentId: "crm-agent-1" },
  retryOnMismatch: { attempts: 3, delayMs: 1500 }, // HubSpot search/read lag
});

await audit.record(result);
console.log(result.status, result.error ?? "", audit.getStats().overall);
