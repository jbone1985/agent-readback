import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const script = join(root, "scripts", "smoke-test.mjs");

function runSmoke(env: Record<string, string>, args: string[] = []) {
  const base = { ...process.env };
  for (const k of ["STRIPE_API_KEY", "HUBSPOT_ACCESS_TOKEN", "STRIPE_REFUND_ID", "STRIPE_CHARGE_ID", "STRIPE_CUSTOMER_ID", "HUBSPOT_DEAL_ID"]) delete base[k];
  return spawnSync(process.execPath, [script, ...args], { cwd: root, env: { ...base, ...env }, encoding: "utf8" });
}

describe("live smoke test script", () => {
  it("prints setup instructions and exits 0 when no credentials are set", () => {
    const r = runSmoke({});
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("STRIPE_API_KEY=rk_test_... npm run smoke");
    expect(r.stdout).toContain("HUBSPOT_ACCESS_TOKEN=... npm run smoke");
  });

  it("refuses live Stripe keys without --allow-live and never prints the key", () => {
    const key = "sk_live_SMOKEFAKEKEY123";
    const r = runSmoke({ STRIPE_API_KEY: key });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("LIVE key");
    expect(r.stdout + r.stderr).not.toContain(key);
  });

  it("refuses live restricted keys too", () => {
    const r = runSmoke({ STRIPE_API_KEY: "rk_live_SMOKEFAKEKEY123" });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("LIVE key");
  });
});
