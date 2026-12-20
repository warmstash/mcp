#!/usr/bin/env node
import * as http from "node:http";
import { randomUUID } from "node:crypto";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadReportsFromPath } from "./ingest/loader.js";
import { ReportStore } from "./ingest/store.js";
import { createXrayMcpServer, SERVER_NAME, SERVER_VERSION } from "./server.js";

const USAGE = `
${SERVER_NAME} v${SERVER_VERSION}
MCP server for deep WarmStash X-Ray CI build analysis, runner provider comparison,
machine rightsizing, and cache ROI.

Usage:
  warmstash-xray-mcp [OPTIONS]

Options:
  --reports <PATH>     Pre-load xray-report.json, .zip artifact, or directory (repeatable)
  --cache-dir <DIR>    Override GitHub artifact local disk cache directory
  --http [PORT]        Serve Streamable HTTP on 127.0.0.1:PORT (default 3333; 0 = ephemeral)
  -h, --help           Print help
  -V, --version        Print version

Environment:
  XRAY_MCP_REPORTS     Colon- or comma-separated report paths to pre-load
  XRAY_MCP_CACHE_DIR   Override GitHub artifact cache directory
  GITHUB_TOKEN         Read-only token for fetch_github_xray_reports
`.trim();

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

  const envReports = process.env["XRAY_MCP_REPORTS"]?.trim();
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

async function runHttp(store: ReportStore, port: number, cacheDir?: string): Promise<void> {
  const { server } = createXrayMcpServer({ store, defaultCacheDir: cacheDir });
  const sessions = new Map<string, StreamableHTTPServerTransport>();

  // Keep a single stateless-friendly transport or per-session transport.
  // Creating a fresh McpServer per initialized session cleanly handles multiple sequential HTTP clients.
  const httpServer = http.createServer(async (req, res) => {
    try {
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
        const sessionServer = createXrayMcpServer({ store, defaultCacheDir: cacheDir }).server;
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

  // Dispose unused default server reference.
  void server;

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
  const { server } = createXrayMcpServer({ store, defaultCacheDir: cacheDir });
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
  const args = parseArgs(process.argv.slice(2));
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
