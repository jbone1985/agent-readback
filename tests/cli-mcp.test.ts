import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs, run } from "../src/cli.js";
import { createVerifier } from "../src/verifier.js";
import { json, mockFetch, noSleep } from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());

async function resultFile(status: string): Promise<string> {
  const { fetch } = mockFetch(() => json(200, { id: "re_1", status }));
  const r = await createVerifier({ stripe: { apiKey: "rk" }, fetch, sleep: noSleep }).verifyAction({
    provider: "stripe",
    action: "refund.created",
    recordId: "re_1",
    expected: { status: "succeeded" },
    metadata: { workflow: "refunds" },
  });
  const dir = await mkdtemp(join(tmpdir(), "readback-cli-"));
  const file = join(dir, "result.json");
  await writeFile(file, JSON.stringify(r, null, 2));
  return file;
}

describe("CLI", () => {
  it("parses flags", () => {
    expect(parseArgs(["--provider", "stripe", "--pretty", "--action=refund.created", "file.json"])).toEqual({
      positional: ["file.json"],
      flags: { provider: "stripe", pretty: true, action: "refund.created" },
    });
  });

  it("check-receipt exits 0 for intact and 1 for tampered receipts", async () => {
    const file = await resultFile("failed");
    const out: string[] = [];
    expect(await run(["check-receipt", file], (s) => out.push(s))).toBe(0);
    expect(JSON.parse(out[0]!)).toEqual({ valid: true });

    const tampered = file.replace("result.json", "tampered.json");
    const { readFile } = await import("node:fs/promises");
    const obj = JSON.parse(await readFile(file, "utf8"));
    obj.status = "VERIFIED";
    await writeFile(tampered, JSON.stringify(obj));
    expect(await run(["check-receipt", tampered], () => {})).toBe(1);
  });

  it("stats prints claimed vs verified rates from a JSONL audit log", async () => {
    const dir = await mkdtemp(join(tmpdir(), "readback-cli-"));
    const file = join(dir, "audit.jsonl");
    await writeFile(
      file,
      [
        { recordedAt: "", status: "VERIFIED", provider: "stripe", action: "refund.created", recordId: "1", claimedSuccess: true, workflow: "refunds", customerId: "acme", receiptHash: "a" },
        { recordedAt: "", status: "MISMATCH", provider: "stripe", action: "refund.created", recordId: "2", claimedSuccess: true, workflow: "refunds", customerId: "acme", receiptHash: "b" },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n"),
    );
    const out: string[] = [];
    expect(await run(["stats", file, "--json"], (s) => out.push(s))).toBe(0);
    const stats = JSON.parse(out[0]!);
    expect(stats.byWorkflow.refunds).toMatchObject({ claimedSuccessRate: 1, verifiedSuccessRate: 0.5 });
    const text: string[] = [];
    await run(["stats", file], (s) => text.push(s));
    expect(text[0]).toContain("workflow");
    expect(text[0]).toContain("50.0%");
  });

  it("verify returns UNVERIFIABLE (exit 2) when credentials are missing, and usage errors exit 3", async () => {
    const saved = process.env.STRIPE_API_KEY;
    delete process.env.STRIPE_API_KEY;
    try {
      const out: string[] = [];
      const code = await run(["verify", "--provider", "stripe", "--action", "refund.created", "--record-id", "re_1", "--expected", '{"status":"succeeded"}'], (s) => out.push(s));
      expect(code).toBe(2);
      expect(JSON.parse(out[0]!).status).toBe("UNVERIFIABLE");
    } finally {
      if (saved !== undefined) process.env.STRIPE_API_KEY = saved;
    }
    expect(await run(["nope"], () => {}, () => {})).toBe(3);
    expect(await run(["stats"], () => {}, () => {})).toBe(3);
  });

  it("actions lists supported actions", async () => {
    const out: string[] = [];
    expect(await run(["actions"], (s) => out.push(s))).toBe(0);
    expect(JSON.parse(out[0]!).zendesk).toContain("ticket.solved");
  });
});

describe("MCP server (stdio)", () => {
  it("lists tools and runs verify_action over JSON-RPC", async () => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/mcp/server.ts"], {
      cwd: join(import.meta.dirname, ".."),
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, STRIPE_API_KEY: "", AGENT_READBACK_AUDIT_PATH: "" },
    });
    const responses = new Map<number, any>();
    let buf = "";
    child.stdout.on("data", (d) => {
      buf += d.toString();
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined) responses.set(msg.id, msg);
      }
    });
    const send = (msg: unknown) => child.stdin.write(JSON.stringify(msg) + "\n");
    const waitFor = async (id: number) => {
      const start = Date.now();
      while (!responses.has(id)) {
        if (Date.now() - start > 15000) throw new Error(`timeout waiting for response ${id}`);
        await new Promise((r) => setTimeout(r, 25));
      }
      return responses.get(id);
    };

    try {
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } } });
      const init = await waitFor(1);
      expect(init.result.serverInfo.name).toBe("agent-readback");
      send({ jsonrpc: "2.0", method: "notifications/initialized" });

      send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      const tools = (await waitFor(2)).result.tools.map((t: { name: string }) => t.name);
      expect(tools).toEqual(expect.arrayContaining(["verify_action", "check_receipt", "readback_stats"]));

      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "verify_action", arguments: { provider: "stripe", action: "refund.created", recordId: "re_1", expected: { status: "succeeded" } } },
      });
      const call = await waitFor(3);
      const result = JSON.parse(call.result.content[0].text);
      expect(result.status).toBe("UNVERIFIABLE");
      expect(result.receipt.algorithm).toBe("sha256");
      expect(call.result.isError).toBe(true);

      send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "check_receipt", arguments: { result } } });
      expect(JSON.parse((await waitFor(4)).result.content[0].text)).toEqual({ valid: true });

      send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "readback_stats", arguments: {} } });
      expect(JSON.parse((await waitFor(5)).result.content[0].text).overall.total).toBe(1);
    } finally {
      child.kill();
    }
  }, 30000);
});
