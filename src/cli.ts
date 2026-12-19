#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readAuditFile, statsFor, type AuditStats, type RateStats } from "./audit.js";
import { sendMismatchAlert } from "./alerts.js";
import { verifyReceipt } from "./receipt.js";
import { supportedActions, verifyAction } from "./verifier.js";
import type { Provider, VerificationRequest } from "./types.js";

export const EXIT = { OK: 0, MISMATCH: 1, UNVERIFIABLE: 2, USAGE: 3 } as const;

const HELP = `agent-readback — post-execution read-back verification for AI agents

Usage:
  agent-readback verify [--input <file|->] [--provider stripe|hubspot|zendesk --action <action> --record-id <id> --expected '<json>']
                        [--workflow <name>] [--customer-id <id>] [--agent-id <id>]
                        [--retry-attempts <n>] [--retry-delay-ms <ms>] [--alert] [--pretty]
  agent-readback stats <audit.jsonl> [--json]
  agent-readback check-receipt <result.json>
  agent-readback actions
  agent-readback mcp

Exit codes: 0 VERIFIED / valid receipt, 1 MISMATCH / invalid receipt, 2 UNVERIFIABLE, 3 usage error.

Credentials come from the environment (see .env.example):
  STRIPE_API_KEY, HUBSPOT_ACCESS_TOKEN,
  ZENDESK_SUBDOMAIN + (ZENDESK_OAUTH_TOKEN | ZENDESK_EMAIL + ZENDESK_API_TOKEN)
`;

type Flags = Record<string, string | boolean>;

export function parseArgs(argv: string[]): { positional: string[]; flags: Flags } {
  const positional: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[a.slice(2)] = next;
          i++;
        } else {
          flags[a.slice(2)] = true;
        }
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function loadJson(path: string): Promise<unknown> {
  const text = path === "-" ? await readStdin() : await readFile(path, "utf8");
  return JSON.parse(text);
}

function str(v: string | boolean | undefined): string | undefined {
  return typeof v === "string" ? v : undefined;
}

async function buildRequest(flags: Flags): Promise<VerificationRequest> {
  let base: Partial<VerificationRequest> = {};
  const input = str(flags.input);
  if (input) base = (await loadJson(input)) as Partial<VerificationRequest>;

  const provider = (str(flags.provider) ?? base.provider) as Provider;
  const action = str(flags.action) ?? base.action;
  const recordId = str(flags["record-id"]) ?? base.recordId;
  let expected = base.expected;
  const expectedFlag = str(flags.expected);
  if (expectedFlag) expected = JSON.parse(expectedFlag) as Record<string, unknown>;

  const metadata = { ...(base.metadata ?? {}) };
  if (str(flags.workflow)) metadata.workflow = str(flags.workflow);
  if (str(flags["customer-id"])) metadata.customerId = str(flags["customer-id"]);
  if (str(flags["agent-id"])) metadata.agentId = str(flags["agent-id"]);

  const req: VerificationRequest = {
    provider,
    action: action ?? "",
    recordId: recordId ?? "",
    expected: expected ?? {},
  };
  if (Object.keys(metadata).length) req.metadata = metadata;

  const attempts = str(flags["retry-attempts"]);
  if (attempts) req.retryOnMismatch = { attempts: Number(attempts), delayMs: Number(str(flags["retry-delay-ms"]) ?? 1000) };
  else if (base.retryOnMismatch) req.retryOnMismatch = base.retryOnMismatch;
  return req;
}

function pct(n: number): string {
  return `${(n * 100).toFixed(1)}%`;
}

function table(title: string, rows: Record<string, RateStats>): string {
  const names = Object.keys(rows);
  if (!names.length) return `${title}: (no entries)`;
  const w = Math.max(title.length, ...names.map((n) => n.length));
  const header = `${title.padEnd(w)}  total  claimed  verified  mismatch  unverif  false-claims`;
  const lines = names.map((n) => {
    const s = rows[n]!;
    return `${n.padEnd(w)}  ${String(s.total).padStart(5)}  ${pct(s.claimedSuccessRate).padStart(7)}  ${pct(s.verifiedSuccessRate).padStart(8)}  ${String(s.mismatches).padStart(8)}  ${String(s.unverifiable).padStart(7)}  ${String(s.falseClaims).padStart(12)}`;
  });
  return [header, ...lines].join("\n");
}

export function formatStats(stats: AuditStats): string {
  return [
    table("overall", { overall: stats.overall }),
    "",
    table("workflow", stats.byWorkflow),
    "",
    table("customer", stats.byCustomer),
    "",
    table("provider", stats.byProvider),
  ].join("\n");
}

export async function run(argv: string[], out: (s: string) => void = console.log, err: (s: string) => void = console.error): Promise<number> {
  const [cmd, ...rest] = argv;
  const { positional, flags } = parseArgs(rest);

  if (!cmd || cmd === "help" || flags.help || cmd === "--help" || cmd === "-h") {
    out(HELP);
    return cmd ? EXIT.OK : EXIT.USAGE;
  }

  try {
    switch (cmd) {
      case "verify": {
        const req = await buildRequest(flags);
        const result = await verifyAction(req);
        out(JSON.stringify(result, null, flags.pretty ? 2 : undefined));
        if (flags.alert && result.status === "MISMATCH") await sendMismatchAlert(result);
        return result.status === "VERIFIED" ? EXIT.OK : result.status === "MISMATCH" ? EXIT.MISMATCH : EXIT.UNVERIFIABLE;
      }
      case "stats": {
        const file = positional[0];
        if (!file) {
          err("usage: agent-readback stats <audit.jsonl> [--json]");
          return EXIT.USAGE;
        }
        const stats = statsFor(await readAuditFile(file));
        out(flags.json ? JSON.stringify(stats, null, 2) : formatStats(stats));
        return EXIT.OK;
      }
      case "check-receipt": {
        const file = positional[0] ?? str(flags.input);
        if (!file) {
          err("usage: agent-readback check-receipt <result.json>");
          return EXIT.USAGE;
        }
        const check = verifyReceipt(await loadJson(file));
        out(JSON.stringify(check));
        return check.valid ? EXIT.OK : EXIT.MISMATCH;
      }
      case "actions": {
        out(JSON.stringify(supportedActions(), null, 2));
        return EXIT.OK;
      }
      case "mcp": {
        const { main } = await import("./mcp/server.js");
        await main();
        return EXIT.OK;
      }
      default:
        err(`unknown command: ${cmd}\n`);
        err(HELP);
        return EXIT.USAGE;
    }
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    return EXIT.USAGE;
  }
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
  run(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
