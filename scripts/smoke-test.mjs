#!/usr/bin/env node
// Live smoke test: runs real read-backs against Stripe (test mode) and/or HubSpot.
// Read-only: only GET requests are made. Tokens are never printed.
//
//   STRIPE_API_KEY=rk_test_... npm run smoke
//   HUBSPOT_ACCESS_TOKEN=... npm run smoke
//
// Optional: STRIPE_REFUND_ID, STRIPE_CHARGE_ID, STRIPE_CUSTOMER_ID, HUBSPOT_DEAL_ID, --allow-live

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const distEntry = join(here, "..", "dist", "index.js");
if (!existsSync(distEntry)) {
  console.error("dist/ not found. Run npm run build first (or use npm run smoke, which builds automatically).");
  process.exit(1);
}
const { createVerifier, verifyReceipt } = await import(distEntry);

const args = new Set(process.argv.slice(2));
const allowLive = args.has("--allow-live");
const env = process.env;
const stripeKey = (env.STRIPE_API_KEY ?? "").trim();
const hubspotToken = (env.HUBSPOT_ACCESS_TOKEN ?? "").trim();

let failures = 0;
let checks = 0;

function line(s = "") {
  console.log(s);
}

function report(label, result, expectedStatus) {
  checks++;
  const ok = result.status === expectedStatus;
  const receipt = verifyReceipt(result);
  const receiptOk = receipt.valid === true;
  if (!ok || !receiptOk) failures++;
  const bad = result.diffs
    .filter((d) => !d.match)
    .map((d) => d.field + ": expected " + JSON.stringify(d.expected) + ", actual " + JSON.stringify(d.actual));
  line("  " + (ok && receiptOk ? "PASS" : "FAIL") + "  " + label);
  line("        status=" + result.status + " (expected " + expectedStatus + ")  http=" + (result.evidence.httpStatus ?? "none") + "  receipt=" + (receiptOk ? "valid" : "INVALID"));
  if (bad.length) line("        diffs: " + bad.join("; "));
  if (result.error) line("        note: " + result.error);
}

async function getJson(url, headers) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, { headers: { accept: "application/json", ...headers }, signal: controller.signal });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } catch (err) {
    return { status: null, body: null, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

async function smokeStripe() {
  line("Stripe");
  const isLive = /^(sk|rk)_live_/.test(stripeKey);
  if (isLive && !allowLive) {
    failures++;
    line("  SKIP  STRIPE_API_KEY looks like a LIVE key. The smoke test only runs against Stripe test mode.");
    line("        Use a test-mode key (rk_test_... / sk_test_...), or pass --allow-live if you really mean it.");
    return;
  }
  if (isLive) line("  WARN  Running against LIVE Stripe (--allow-live). Only read-only GET requests are made.");
  else if (!/^(sk|rk)_test_/.test(stripeKey)) line("  WARN  STRIPE_API_KEY does not look like a Stripe test key; continuing anyway.");

  const auth = { authorization: "Bearer " + stripeKey };
  const verifier = createVerifier({ stripe: { apiKey: stripeKey } });

  let target = null; // { action, path, id, record }
  if (env.STRIPE_REFUND_ID) target = { action: "refund.created", path: "refunds", id: env.STRIPE_REFUND_ID.trim() };
  else if (env.STRIPE_CHARGE_ID) target = { action: "charge.status", path: "charges", id: env.STRIPE_CHARGE_ID.trim() };
  else if (env.STRIPE_CUSTOMER_ID) target = { action: "customer.updated", path: "customers", id: env.STRIPE_CUSTOMER_ID.trim() };

  if (target) {
    const res = await getJson("https://api.stripe.com/v1/" + target.path + "/" + encodeURIComponent(target.id), auth);
    if (res.status !== 200) {
      failures++;
      line("  FAIL  Could not read " + target.path + "/" + target.id + " (HTTP " + (res.status ?? "no response") + (res.error ? ", " + res.error : "") + ").");
      return;
    }
    target.record = res.body;
  } else {
    for (const [path, action] of [["refunds", "refund.created"], ["customers", "customer.updated"]]) {
      const res = await getJson("https://api.stripe.com/v1/" + path + "?limit=1", auth);
      if (res.status !== 200) {
        failures++;
        line("  FAIL  Could not list " + path + " (HTTP " + (res.status ?? "no response") + (res.error ? ", " + res.error : "") + "). Check the key and its read permissions.");
        return;
      }
      const first = res.body?.data?.[0];
      if (first) {
        target = { action, path, id: first.id, record: first };
        line("  Using most recent " + path.replace(/s$/, "") + " " + first.id + " (no STRIPE_*_ID given).");
        break;
      }
    }
    if (!target) {
      line("  SKIP  No refunds or customers found in this Stripe test account.");
      line("        Create a test customer in the Stripe dashboard, or set STRIPE_CUSTOMER_ID / STRIPE_REFUND_ID.");
      return;
    }
  }

  const field = target.action === "customer.updated" ? (target.record.email ? "email" : "id") : "status";
  const value = target.record[field];
  line("  Checking " + target.action + " " + target.id + ' on field "' + field + '".');

  const verified = await verifier.verifyAction({
    provider: "stripe",
    action: target.action,
    recordId: target.id,
    expected: { [field]: value },
    metadata: { workflow: "smoke-test" },
  });
  report("real read-back matches", verified, "VERIFIED");

  const mismatch = await verifier.verifyAction({
    provider: "stripe",
    action: target.action,
    recordId: target.id,
    expected: { [field]: "__smoke_wrong_value__" },
    metadata: { workflow: "smoke-test" },
  });
  report("intentional wrong value is caught", mismatch, "MISMATCH");

  const missing = await verifier.verifyAction({
    provider: "stripe",
    action: target.action,
    recordId: target.id + "_smoke_missing",
    expected: { [field]: value ?? "x" },
    metadata: { workflow: "smoke-test" },
  });
  report("missing record is caught", missing, "MISMATCH");
}

async function smokeHubSpot() {
  line("HubSpot");
  const auth = { authorization: "Bearer " + hubspotToken };
  const verifier = createVerifier({ hubspot: { accessToken: hubspotToken } });

  let deal = null;
  if (env.HUBSPOT_DEAL_ID) {
    const id = env.HUBSPOT_DEAL_ID.trim();
    const res = await getJson("https://api.hubapi.com/crm/v3/objects/deals/" + encodeURIComponent(id) + "?properties=dealstage,dealname,amount", auth);
    if (res.status !== 200) {
      failures++;
      line("  FAIL  Could not read deal " + id + " (HTTP " + (res.status ?? "no response") + (res.error ? ", " + res.error : "") + ").");
      return;
    }
    deal = res.body;
  } else {
    const res = await getJson("https://api.hubapi.com/crm/v3/objects/deals?limit=1&properties=dealstage,dealname,amount", auth);
    if (res.status !== 200) {
      failures++;
      line("  FAIL  Could not list deals (HTTP " + (res.status ?? "no response") + (res.error ? ", " + res.error : "") + "). Check the token and its crm.objects.deals.read scope.");
      return;
    }
    deal = res.body?.results?.[0] ?? null;
    if (!deal) {
      line("  SKIP  No deals found in this HubSpot account. Create a test deal, or set HUBSPOT_DEAL_ID.");
      return;
    }
    line("  Using most recent deal " + deal.id + " (no HUBSPOT_DEAL_ID given).");
  }

  const props = deal.properties ?? {};
  const useField = props.dealstage ? "dealstage" : props.dealname ? "dealname" : "id";
  const value = useField === "id" ? String(deal.id) : props[useField];
  line("  Checking deal.updated " + deal.id + ' on field "' + useField + '".');

  const verified = await verifier.verifyAction({
    provider: "hubspot",
    action: "deal.updated",
    recordId: String(deal.id),
    expected: { [useField]: value },
    metadata: { workflow: "smoke-test" },
  });
  report("real read-back matches", verified, "VERIFIED");

  const mismatch = await verifier.verifyAction({
    provider: "hubspot",
    action: "deal.updated",
    recordId: String(deal.id),
    expected: { [useField]: "__smoke_wrong_value__" },
    metadata: { workflow: "smoke-test" },
  });
  report("intentional wrong value is caught", mismatch, "MISMATCH");
}

async function main() {
  if (!stripeKey && !hubspotToken) {
    line("agent-readback live smoke test: no credentials found, nothing to check.");
    line("Stripe test mode:  STRIPE_API_KEY=rk_test_... npm run smoke");
    line("HubSpot:           HUBSPOT_ACCESS_TOKEN=... npm run smoke");
    return 0;
  }

  line("agent-readback live smoke test (read-only GETs only)");
  line("");
  if (stripeKey) {
    await smokeStripe();
    line("");
  }
  if (hubspotToken) {
    await smokeHubSpot();
    line("");
  }

  if (failures === 0) {
    line("Done: " + checks + " check(s), all behaved as expected.");
    return 0;
  }
  line("Done: " + failures + " problem(s) across " + checks + " check(s). See above.");
  return 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error("smoke test crashed:", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
