#!/usr/bin/env node
import * as http from "node:http";
import { randomUUID } from "node:crypto";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  ALL_INSTALL_CLIENTS,
  installMcpConfigs,
  type InstallClientId,
  type InstallScope,
} from "./install.js";
import { loadReportsFromPath } from "./ingest/loader.js";
import { ReportStore } from "./ingest/store.js";
import { createWarmstashMcpServer, SERVER_NAME, SERVER_VERSION } from "./server.js";

const USAGE = `
${SERVER_NAME} v${SERVER_VERSION}
MCP server for deep WarmStash X-Ray CI build analysis, runner provider comparison,
machine rightsizing, and cache ROI.

Usage:
  warmstash-mcp [OPTIONS]
  warmstash-mcp install [INSTALL OPTIONS]

Server Options:
  --reports <PATH>     Pre-load xray-report.json, .zip artifact, or directory (repeatable)
  --cache-dir <DIR>    Override GitHub artifact local disk cache directory
  --http [PORT]        Serve Streamable HTTP on 127.0.0.1:PORT (default 3333; 0 = ephemeral)
  -h, --help           Print help
  -V, --version        Print version

Install Options:
  --client <ID|CSV|all>  Target client(s): ${ALL_INSTALL_CLIENTS.join(", ")} (repeatable)
  --scope <user|project> Config scope (default: user)
  --project              Alias for --scope project
  --local                Point config at this local CLI binary instead of npx @warmstash/mcp
  --reports <PATH>       Pass --reports <PATH> into installed server args (repeatable)
  --cwd <DIR>            Project root directory for --scope project
  --dry-run              Show planned changes without writing files
  --uninstall            Remove warmstash from target client configs
  --json                 Print machine-readable JSON output

Environment:
  WARMSTASH_MCP_REPORTS    Colon- or comma-separated report paths to pre-load (fallback: XRAY_MCP_REPORTS)
  WARMSTASH_MCP_CACHE_DIR  Override GitHub artifact cache directory (fallback: XRAY_MCP_CACHE_DIR)
  GITHUB_TOKEN             Read-only token for fetch_github_xray_reports
`.trim();

const LOCALHOST_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const LOCALHOST_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

interface ParsedArgs {
  help: boolean;
  version: boolean;
  reportPaths: string[];
  cacheDir?: string;
  httpPort?: number;
}

function parseArgs(argv: string[]): ParsedArgs {
  const result: ParsedArgs = { help: false, version: false, reportPaths: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "-h" || arg === "--help") {
      result.help = true;
    } else if (arg === "-V" || arg === "--version") {
      result.version = true;
    } else if (arg === "--reports") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --reports");
      result.reportPaths.push(val);
    } else if (arg.startsWith("--reports=")) {
      result.reportPaths.push(arg.slice("--reports=".length));
    } else if (arg === "--cache-dir") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --cache-dir");
      result.cacheDir = val;
    } else if (arg.startsWith("--cache-dir=")) {
      result.cacheDir = arg.slice("--cache-dir=".length);
    } else if (arg === "--http") {
      const next = argv[i + 1];
      if (next !== undefined && /^\d+$/.test(next)) {
        result.httpPort = Number.parseInt(next, 10);
        i += 1;
      } else {
        result.httpPort = 3333;
      }
    } else if (arg.startsWith("--http=")) {
      const raw = arg.slice("--http=".length);
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid port for --http: "${raw}"`);
      }
      result.httpPort = parsed;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  const envReports =
    process.env["WARMSTASH_MCP_REPORTS"]?.trim() ||
    process.env["XRAY_MCP_REPORTS"]?.trim();
  if (envReports) {
    for (const part of envReports.split(/[:,]/)) {
      const trimmed = part.trim();
      if (trimmed) result.reportPaths.push(trimmed);
    }
  }
  return result;
}

function preloadReports(store: ReportStore, paths: string[]): void {
  for (const p of paths) {
    try {
      const res = loadReportsFromPath(p);
      for (const item of res.loaded) {
        store.add({ source: item.source, report: item.report });
      }
      process.stderr.write(
        `[${SERVER_NAME}] preloaded ${res.loaded.length} report(s) from ${p}${res.skipped.length > 0 ? ` (${res.skipped.length} skipped)` : ""}\n`,
      );
    } catch (err) {
      process.stderr.write(
        `[${SERVER_NAME}] warning: failed preloading ${p}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
}

function parseClientList(raw: string): InstallClientId[] {
  const parts = raw
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error("Missing client ID in --client");
  }
  const out: InstallClientId[] = [];
  for (const part of parts) {
    if (part === "all") {
      out.push(...ALL_INSTALL_CLIENTS);
      continue;
    }
    if ((ALL_INSTALL_CLIENTS as readonly string[]).includes(part)) {
      out.push(part as InstallClientId);
    } else {
      throw new Error(
        `Unknown client "${part}". Supported: ${ALL_INSTALL_CLIENTS.join(", ")}, all`,
      );
    }
  }
  return out;
}

function runInstallCommand(argv: string[]): void {
  let help = false;
  let scope: InstallScope = "user";
  let local = false;
  let dryRun = false;
  let uninstall = false;
  let json = false;
  let cwd: string | undefined;
  const reportPaths: string[] = [];
  const clientSet = new Set<InstallClientId>();

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--project") {
      scope = "project";
    } else if (arg === "--scope") {
      const val = argv[++i];
      if (val !== "user" && val !== "project") {
        throw new Error(`Invalid --scope "${val ?? ""}" (expected user or project)`);
      }
      scope = val;
    } else if (arg.startsWith("--scope=")) {
      const val = arg.slice("--scope=".length);
      if (val !== "user" && val !== "project") {
        throw new Error(`Invalid --scope "${val}" (expected user or project)`);
      }
      scope = val;
    } else if (arg === "--client") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --client");
      for (const c of parseClientList(val)) clientSet.add(c);
    } else if (arg.startsWith("--client=")) {
      for (const c of parseClientList(arg.slice("--client=".length))) clientSet.add(c);
    } else if (arg === "--reports") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --reports");
      reportPaths.push(val);
    } else if (arg.startsWith("--reports=")) {
      reportPaths.push(arg.slice("--reports=".length));
    } else if (arg === "--cwd") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --cwd");
      cwd = val;
    } else if (arg.startsWith("--cwd=")) {
      cwd = arg.slice("--cwd=".length);
    } else if (arg === "--local") {
      local = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--uninstall") {
      uninstall = true;
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new Error(`Unknown install option: ${arg}`);
    }
  }

  if (help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }

  const res = installMcpConfigs({
    scope,
    local,
    dryRun,
    uninstall,
    cwd,
    reportPaths,
    clients: clientSet.size > 0 ? [...clientSet] : undefined,
  });

  if (json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    if (res.results.some((r) => r.status === "error")) {
      process.exitCode = 1;
    }
    return;
  }

  if (res.results.length === 0) {
    process.stdout.write(
      `No supported MCP clients detected in ${res.scope} scope. Pass --client <name> (e.g. antigravity, claude-code, codex, cursor, vscode, gemini-cli, windsurf, claude-desktop) or --client all.\n`,
    );
    return;
  }

  const modeLabel = res.uninstall ? "Uninstall" : res.dryRun ? "Dry-run install" : "Install";
  process.stdout.write(`${modeLabel} (${res.scope} scope): ${res.command.command} ${res.command.args.join(" ")}\n`);
  for (const r of res.results) {
    const suffix = r.reason ? ` (${r.reason})` : "";
    process.stdout.write(`  [${r.status}] ${r.client}${suffix}\n`);
    for (const f of r.files) {
      const fSuffix = f.reason ? ` (${f.reason})` : "";
      process.stdout.write(`    - ${f.status}: ${f.path}${fSuffix}\n`);
    }
  }
  if (res.results.some((r) => r.status === "error")) {
    process.exitCode = 1;
  }
}

async function runHttp(store: ReportStore, port: number, cacheDir?: string): Promise<void> {
  const sessions = new Map<string, StreamableHTTPServerTransport>();

  // Creating a fresh McpServer per initialized session cleanly handles multiple sequential HTTP clients.
  const httpServer = http.createServer(async (req, res) => {
    try {
      const host = req.headers.host;
      if (host !== undefined && !LOCALHOST_HOST_RE.test(host)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Forbidden Host header (localhost only)" }));
        return;
      }

      const origin = req.headers.origin;
      if (origin !== undefined) {
        if (!LOCALHOST_ORIGIN_RE.test(origin)) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Forbidden Origin header (localhost only)" }));
          return;
        }
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
        res.setHeader(
          "Access-Control-Allow-Headers",
          "Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version",
        );
        res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
      }

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, name: SERVER_NAME, version: SERVER_VERSION, reports: store.size }));
        return;
      }
      if (url.pathname !== "/mcp") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found. Use POST/GET/DELETE /mcp or GET /healthz" }));
        return;
      }

      const sessionId = req.headers["mcp-session-id"];
      const existing = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
      if (existing) {
        await existing.handleRequest(req, res);
        return;
      }

      if (req.method === "POST") {
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            sessions.set(sid, transport);
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) sessions.delete(transport.sessionId);
        };
        const sessionServer = createWarmstashMcpServer({ store, defaultCacheDir: cacheDir }).server;
        await sessionServer.connect(transport);
        await transport.handleRequest(req, res);
        return;
      }

      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Missing or unknown mcp-session-id" }));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
    }
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(port, "127.0.0.1", () => resolve());
  });
  const addr = httpServer.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  process.stderr.write(`[${SERVER_NAME}] listening on http://127.0.0.1:${actualPort}/mcp\n`);

  const shutdown = async () => {
    for (const t of sessions.values()) {
      await t.close().catch(() => {});
    }
    sessions.clear();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

async function runStdio(store: ReportStore, cacheDir?: string): Promise<void> {
  const { server } = createWarmstashMcpServer({ store, defaultCacheDir: cacheDir });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`[${SERVER_NAME}] stdio server ready (${store.size} report(s) preloaded)\n`);

  const shutdown = async () => {
    await server.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

async function main(): Promise<void> {
  const rawArgv = process.argv.slice(2);
  if (rawArgv[0] === "install") {
    runInstallCommand(rawArgv.slice(1));
    return;
  }

  const args = parseArgs(rawArgv);
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (args.version) {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }

  const store = new ReportStore();
  if (args.reportPaths.length > 0) {
    preloadReports(store, args.reportPaths);
  }

  if (args.httpPort !== undefined) {
    await runHttp(store, args.httpPort, args.cacheDir);
  } else {
    await runStdio(store, args.cacheDir);
  }
}

main().catch((err) => {
  process.stderr.write(`[${SERVER_NAME}] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
