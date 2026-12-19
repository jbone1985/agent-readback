// Run: STRIPE_API_KEY=rk_test_... npx tsx examples/stripe-refund-check.ts re_123
import { verifyAction, sendMismatchAlert } from "../src/index.js";

const refundId = process.argv[2] ?? "re_123";

const result = await verifyAction({
  provider: "stripe",
  action: "refund.created",
  recordId: refundId,
  expected: { status: "succeeded", amount: 2500, currency: "usd" },
  metadata: { workflow: "support-refunds", customerId: "acme" },
});

if (result.status !== "VERIFIED") await sendMismatchAlert(result); // uses SLACK_WEBHOOK_URL if set
console.log(result.status, result.diffs.filter((d) => !d.match));
