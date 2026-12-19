// Run: ZENDESK_SUBDOMAIN=acme ZENDESK_EMAIL=agent@acme.com ZENDESK_API_TOKEN=... npx tsx examples/zendesk-ticket-check.ts 35436
import { verifyAction, verifyReceipt } from "../src/index.js";

const result = await verifyAction({
  provider: "zendesk",
  action: "ticket.comment_posted",
  recordId: process.argv[2] ?? "35436",
  expected: { comment: { body: { $contains: "Your refund has been issued" }, public: true }, status: "solved" },
  metadata: { workflow: "support-resolutions", customerId: "acme" },
});

console.log(result.status, result.diffs.filter((d) => !d.match));
console.log("receipt intact:", verifyReceipt(result).valid);
