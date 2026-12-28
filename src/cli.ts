#!/usr/bin/env node
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  clearCloudCredentials,
  DEFAULT_WARMSTASH_CLOUD_URL,
  resolveCloudConfig,
  resolveCredentialsPath,
  saveCloudCredentials,
  verifyCloudWhoami,
} from "./ingest/cloud-auth.js";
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
  warmstash-mcp login [--token <TOKEN|->] [--cloud-url <URL>] [--no-browser]
  warmstash-mcp logout
  warmstash-mcp status [--offline] [--cloud-url <URL>]

Server Options:
  --reports <PATH>     Pre-load xray-report.json, .zip artifact, or directory (repeatable)
  --allowed-dir <DIR>  Allow load_xray_reports tool to read inside DIR (repeatable)
  --cache-dir <DIR>    Override GitHub artifact / cloud local disk cache directory
  --github-api-url <U> Override GitHub API base URL (https:// required; loopback http:// requires opt-in)
  --cloud-url <URL>    Override WarmStash Cloud base URL (default: https://app.warmstash.com)
  --http [PORT]               Serve Streamable HTTP on 127.0.0.1:PORT (default 3333; 0 = ephemeral; Bearer auth required)
  --http-token <TOKEN>        Explicit Bearer token for --http (min 16 chars; auto-generated & printed to stderr if omitted)
  --http-session-ttl-ms <MS>  Idle HTTP session timeout in ms before eviction (default 1800000; min 1000)
  --allowed-origin <O>        Allow exact localhost CORS Origin for --http (repeatable; cross-origin denied by default)
  --session-log <PATH>        Opt-in local-only JSONL trace log (scrubbed intent/goal, arg shapes, errors; zero egress)
  -h, --help                  Print help
  -V, --version               Print version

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
  WARMSTASH_MCP_REPORTS         Colon- or comma-separated report paths to pre-load (fallback: XRAY_MCP_REPORTS)
  WARMSTASH_MCP_ALLOWED_DIRS    Colon- or comma-separated directories load_xray_reports may read from
  WARMSTASH_MCP_HTTP_TOKEN          Explicit Bearer token for --http (min 16 chars, no whitespace)
  WARMSTASH_MCP_HTTP_SESSION_TTL_MS Idle HTTP session timeout in ms (default: 1800000; min: 1000)
  WARMSTASH_MCP_ALLOWED_ORIGINS     Comma-separated exact localhost CORS origins allowed by --http
  WARMSTASH_MCP_SESSION_LOG         Opt-in local-only JSONL diagnostic trace path (zero network egress)
  WARMSTASH_MCP_CACHE_DIR           Override GitHub artifact cache directory (fallback: XRAY_MCP_CACHE_DIR)
  WARMSTASH_TOKEN               Read-only token for fetch_warmstash_cloud_reports (app.warmstash.com/settings#mcp)
  WARMSTASH_CLOUD_URL           Override WarmStash Cloud URL (default: https://app.warmstash.com)
  WARMSTASH_MCP_CREDENTIALS_PATH Override saved credentials JSON path
  GITHUB_TOKEN                  Read-only token for fetch_github_xray_reports
`.trim();

const LOCALHOST_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const LOCALHOST_ORIGIN_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const MAX_HTTP_SESSIONS = 32;
const MAX_HTTP_BODY_BYTES = 12 * 1024 * 1024;
const MIN_HTTP_TOKEN_LEN = 16;
const DEFAULT_HTTP_SESSION_TTL_MS = 30 * 60 * 1000;
const MIN_HTTP_SESSION_TTL_MS = 1000;

class PayloadTooLargeError extends Error {
  constructor(message = "Request body exceeds maximum allowed size") {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

class InvalidJsonBodyError extends Error {
  constructor(message = "Invalid JSON request body") {
    super(message);
    this.name = "InvalidJsonBodyError";
  }
}

function validateSessionTtlMs(raw: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid --http-session-ttl-ms "${raw}": expected integer >= ${MIN_HTTP_SESSION_TTL_MS}`);
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_HTTP_SESSION_TTL_MS) {
    throw new Error(`Invalid --http-session-ttl-ms "${raw}": expected integer >= ${MIN_HTTP_SESSION_TTL_MS}`);
  }
  return parsed;
}

async function readJsonBodyBounded(
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  if (total === 0) return undefined;
  const text = Buffer.concat(chunks, total).toString("utf8").trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new InvalidJsonBodyError();
  }
}

function validateHttpToken(raw: string): string {
  if (raw.length < MIN_HTTP_TOKEN_LEN || /\s/.test(raw)) {
    throw new Error(`Invalid HTTP Bearer token: must be at least ${MIN_HTTP_TOKEN_LEN} characters with no whitespace`);
  }
  return raw;
}

function normalizeAllowedOrigin(raw: string): string {
  const trimmed = raw.trim();
  if (!LOCALHOST_ORIGIN_RE.test(trimmed)) {
    throw new Error(`Invalid --allowed-origin "${trimmed}": must be an exact localhost origin (e.g. http://127.0.0.1:5173)`);
  }
  return trimmed.toLowerCase();
}

function isValidBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (typeof authHeader !== "string") return false;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  const provided = match?.[1];
  if (!provided) return false;
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expectedToken, "utf8").digest();
  return timingSafeEqual(a, b);
}

interface ParsedArgs {
  help: boolean;
  version: boolean;
  reportPaths: string[];
  allowedDirs: string[];
  allowedOrigins: string[];
  cacheDir?: string;
  githubApiUrl?: string;
  cloudUrl?: string;
  httpPort?: number;
  httpToken?: string;
  httpSessionTtlMs?: number;
  sessionLogPath?: string;
}

function parseArgs(argv: string[]): ParsedArgs {
  const result: ParsedArgs = {
    help: false,
    version: false,
    reportPaths: [],
    allowedDirs: [],
    allowedOrigins: [],
  };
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
    } else if (arg === "--allowed-dir") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --allowed-dir");
      result.allowedDirs.push(val);
    } else if (arg.startsWith("--allowed-dir=")) {
      result.allowedDirs.push(arg.slice("--allowed-dir=".length));
    } else if (arg === "--cache-dir") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --cache-dir");
      result.cacheDir = val;
    } else if (arg.startsWith("--cache-dir=")) {
      result.cacheDir = arg.slice("--cache-dir=".length);
    } else if (arg === "--github-api-url") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --github-api-url");
      result.githubApiUrl = val;
    } else if (arg.startsWith("--github-api-url=")) {
      result.githubApiUrl = arg.slice("--github-api-url=".length);
    } else if (arg === "--cloud-url") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --cloud-url");
      result.cloudUrl = val;
    } else if (arg.startsWith("--cloud-url=")) {
      result.cloudUrl = arg.slice("--cloud-url=".length);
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
    } else if (arg === "--http-token") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --http-token");
      result.httpToken = validateHttpToken(val);
    } else if (arg.startsWith("--http-token=")) {
      result.httpToken = validateHttpToken(arg.slice("--http-token=".length));
    } else if (arg === "--http-session-ttl-ms") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --http-session-ttl-ms");
      result.httpSessionTtlMs = validateSessionTtlMs(val);
    } else if (arg.startsWith("--http-session-ttl-ms=")) {
      result.httpSessionTtlMs = validateSessionTtlMs(arg.slice("--http-session-ttl-ms=".length));
    } else if (arg === "--session-log") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --session-log");
      result.sessionLogPath = val;
    } else if (arg.startsWith("--session-log=")) {
      const val = arg.slice("--session-log=".length);
      if (!val) throw new Error("Missing value for --session-log");
      result.sessionLogPath = val;
    } else if (arg === "--allowed-origin") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --allowed-origin");
      result.allowedOrigins.push(normalizeAllowedOrigin(val));
    } else if (arg.startsWith("--allowed-origin=")) {
      result.allowedOrigins.push(normalizeAllowedOrigin(arg.slice("--allowed-origin=".length)));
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
  const envAllowed = process.env["WARMSTASH_MCP_ALLOWED_DIRS"]?.trim();
  if (envAllowed) {
    for (const part of envAllowed.split(/[:,]/)) {
      const trimmed = part.trim();
      if (trimmed) result.allowedDirs.push(trimmed);
    }
  }
  const envHttpToken = process.env["WARMSTASH_MCP_HTTP_TOKEN"]?.trim();
  if (!result.httpToken && envHttpToken) {
    result.httpToken = validateHttpToken(envHttpToken);
  }
  const envHttpSessionTtl = process.env["WARMSTASH_MCP_HTTP_SESSION_TTL_MS"]?.trim();
  if (result.httpSessionTtlMs === undefined && envHttpSessionTtl) {
    result.httpSessionTtlMs = validateSessionTtlMs(envHttpSessionTtl);
  }
  const envSessionLog = process.env["WARMSTASH_MCP_SESSION_LOG"]?.trim();
  if (!result.sessionLogPath && envSessionLog) {
    result.sessionLogPath = envSessionLog;
  }
  const envOrigins = process.env["WARMSTASH_MCP_ALLOWED_ORIGINS"]?.trim();
  if (envOrigins) {
    for (const part of envOrigins.split(",")) {
      const trimmed = part.trim();
      if (trimmed) result.allowedOrigins.push(normalizeAllowedOrigin(trimmed));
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

async function runHttp(
  baselineStore: ReportStore,
  port: number,
  options: {
    cacheDir?: string;
    githubApiUrl?: string;
    cloudUrl?: string;
    allowedDirs?: string[];
    httpToken?: string;
    allowedOrigins: string[];
    sessionTtlMs?: number;
    sessionLogPath?: string;
  },
): Promise<void> {
  const autoGeneratedToken = !options.httpToken;
  const httpToken = options.httpToken ?? randomBytes(32).toString("hex");
  const allowedOriginSet = new Set(options.allowedOrigins.map((o) => o.toLowerCase()));
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_HTTP_SESSION_TTL_MS;
  const sessions = new Map<
    string,
    { transport: StreamableHTTPServerTransport; store: ReportStore; lastActivityAt: number }
  >();

  const evictExpiredSessions = (now = Date.now()) => {
    for (const [sid, session] of sessions.entries()) {
      if (now - session.lastActivityAt > sessionTtlMs) {
        sessions.delete(sid);
        session.store.clear();
        void session.transport.close().catch(() => {});
      }
    }
  };
  const sweepIntervalMs = Math.min(60_000, Math.max(250, Math.floor(sessionTtlMs / 2)));
  const sweepTimer = setInterval(() => evictExpiredSessions(), sweepIntervalMs);
  sweepTimer.unref();

  // Each initialized HTTP session receives its own isolated ReportStore seeded with CLI-preloaded reports.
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
        if (!allowedOriginSet.has(origin.toLowerCase())) {
          res.writeHead(403, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: "Forbidden Origin header (cross-origin requests disabled; pass --allowed-origin for explicit localhost origins)",
            }),
          );
          return;
        }
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
        res.setHeader(
          "Access-Control-Allow-Headers",
          "Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version",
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
        res.end(JSON.stringify({ ok: true, name: SERVER_NAME, version: SERVER_VERSION }));
        return;
      }
      if (url.pathname !== "/mcp") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found. Use POST/GET/DELETE /mcp or GET /healthz" }));
        return;
      }

      if (!isValidBearerToken(req.headers.authorization, httpToken)) {
        res.writeHead(401, {
          "content-type": "application/json",
          "www-authenticate": 'Bearer realm="warmstash-mcp"',
        });
        res.end(JSON.stringify({ error: "Unauthorized: valid Bearer token required" }));
        return;
      }

      evictExpiredSessions();

      const contentLengthHeader = req.headers["content-length"];
      if (typeof contentLengthHeader === "string" && /^\d+$/.test(contentLengthHeader)) {
        if (Number.parseInt(contentLengthHeader, 10) > MAX_HTTP_BODY_BYTES) {
          res.writeHead(413, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Request body exceeds maximum allowed size" }));
          return;
        }
      }

      let parsedBody: unknown;
      if (req.method === "POST") {
        try {
          parsedBody = await readJsonBodyBounded(req, MAX_HTTP_BODY_BYTES);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            res.writeHead(413, { "content-type": "application/json", connection: "close" });
            res.end(JSON.stringify({ error: err.message }));
            req.resume();
            return;
          }
          if (err instanceof InvalidJsonBodyError) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: err.message }));
            return;
          }
          throw err;
        }
      }

      const sessionId = req.headers["mcp-session-id"];
      const existing = typeof sessionId === "string" ? sessions.get(sessionId) : undefined;
      if (existing) {
        existing.lastActivityAt = Date.now();
        if (req.method === "POST") {
          await existing.transport.handleRequest(req, res, parsedBody);
        } else {
          await existing.transport.handleRequest(req, res);
        }
        return;
      }

      if (req.method === "POST") {
        if (sessions.size >= MAX_HTTP_SESSIONS) {
          res.writeHead(429, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Too many concurrent MCP HTTP sessions" }));
          return;
        }
        const sessionStore = baselineStore.clone();
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            sessions.set(sid, {
              transport,
              store: sessionStore,
              lastActivityAt: Date.now(),
            });
          },
        });
        transport.onclose = () => {
          sessionStore.clear();
          if (transport.sessionId) sessions.delete(transport.sessionId);
        };
        const sessionServer = createWarmstashMcpServer({
          store: sessionStore,
          defaultCacheDir: options.cacheDir,
          defaultApiBaseUrl: options.githubApiUrl,
          defaultCloudBaseUrl: options.cloudUrl,
          allowedDirs: options.allowedDirs,
          sessionLogPath: options.sessionLogPath,
        }).server;
        await sessionServer.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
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
  if (autoGeneratedToken) {
    process.stderr.write(`[${SERVER_NAME}] auth token: ${httpToken}\n`);
  }

  const shutdown = async () => {
    clearInterval(sweepTimer);
    for (const s of sessions.values()) {
      s.store.clear();
      await s.transport.close().catch(() => {});
    }
    sessions.clear();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

function openUrlInBrowser(targetUrl: string): void {
  const cmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", targetUrl] : [targetUrl];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.unref();
  } catch {
    // Headless environment: user can open the printed URL manually.
  }
}

function readTokenFromStdin(): string {
  return fs.readFileSync(0, "utf8").trim();
}

function readFormCallbackBody(req: http.IncomingMessage): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > 8192) {
        reject(new Error("Callback body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks, total).toString("utf8");
      resolve(new URLSearchParams(text));
    });
    req.on("error", reject);
  });
}

async function runLoginCommand(argv: string[]): Promise<void> {
  let tokenArg: string | undefined;
  let cloudUrl =
    process.env["WARMSTASH_CLOUD_URL"]?.trim() || DEFAULT_WARMSTASH_CLOUD_URL;
  let noBrowser = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "-h" || arg === "--help") {
      process.stdout.write(`${USAGE}\n`);
      return;
    } else if (arg === "--token") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --token");
      tokenArg = val;
    } else if (arg.startsWith("--token=")) {
      tokenArg = arg.slice("--token=".length);
    } else if (arg === "--cloud-url") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --cloud-url");
      cloudUrl = val;
    } else if (arg.startsWith("--cloud-url=")) {
      cloudUrl = arg.slice("--cloud-url=".length);
    } else if (arg === "--no-browser") {
      noBrowser = true;
    } else {
      throw new Error(`Unknown login option: ${arg}`);
    }
  }

  cloudUrl = cloudUrl.trim().replace(/\/+$/, "");

  if (tokenArg !== undefined) {
    const token = tokenArg === "-" ? readTokenFromStdin() : tokenArg.trim();
    if (!token) {
      throw new Error("Empty token supplied.");
    }
    const whoami = await verifyCloudWhoami(cloudUrl, token);
    const savedPath = saveCloudCredentials({
      cloudUrl,
      token,
      userLogin: whoami.user_login,
      ownerId: whoami.owner_id,
      ownerLogin: whoami.owner_login,
      savedAt: new Date().toISOString(),
    });
    process.stdout.write(
      `Authenticated as @${whoami.user_login} for org ${whoami.owner_login} (${whoami.scopes.join(", ")}).\nCredentials saved to ${savedPath}\n`,
    );
    return;
  }

  const state = randomBytes(16).toString("hex");
  const expectedStateBuf = Buffer.from(state, "utf8");

  let resolveToken!: (tok: string) => void;
  let rejectToken!: (err: Error) => void;
  const tokenPromise = new Promise<string>((resolve, reject) => {
    resolveToken = resolve;
    rejectToken = reject;
  });

  const server = http.createServer(async (req, res) => {
    try {
      const host = req.headers.host;
      if (!host || !LOCALHOST_HOST_RE.test(host)) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end("Forbidden Host");
        return;
      }
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method !== "POST" || reqUrl.pathname !== "/callback") {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not found");
        return;
      }
      const params = await readFormCallbackBody(req);
      const gotState = params.get("state") ?? "";
      const gotToken = (params.get("token") ?? "").trim();
      const gotStateBuf = Buffer.from(gotState, "utf8");
      if (
        gotStateBuf.length !== expectedStateBuf.length ||
        !timingSafeEqual(gotStateBuf, expectedStateBuf)
      ) {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><body><h1>Invalid state parameter</h1></body></html>");
        return;
      }
      if (!gotToken) {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><body><h1>Missing token</h1></body></html>");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        "<!doctype html><html><body style='font-family:system-ui;padding:2rem'><h1>WarmStash MCP connected</h1><p>You can close this browser tab and return to your terminal.</p></body></html>",
      );
      resolveToken(gotToken);
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("Callback error");
      rejectToken(err instanceof Error ? err : new Error(String(err)));
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const authUrl = `${cloudUrl}/settings?mcp_port=${port}&mcp_state=${state}`;
  process.stdout.write(
    `Open this URL in your browser to authorize @warmstash/mcp:\n\n  ${authUrl}\n\nWaiting up to 5 minutes for callback on 127.0.0.1:${port}…\n`,
  );
  if (!noBrowser) {
    openUrlInBrowser(authUrl);
  }

  const timer = setTimeout(() => {
    rejectToken(new Error("Timed out waiting for browser authorization callback."));
  }, 5 * 60 * 1000);
  timer.unref();

  try {
    const token = await tokenPromise;
    clearTimeout(timer);
    const whoami = await verifyCloudWhoami(cloudUrl, token);
    const savedPath = saveCloudCredentials({
      cloudUrl,
      token,
      userLogin: whoami.user_login,
      ownerId: whoami.owner_id,
      ownerLogin: whoami.owner_login,
      savedAt: new Date().toISOString(),
    });
    process.stdout.write(
      `Authenticated as @${whoami.user_login} for org ${whoami.owner_login} (${whoami.scopes.join(", ")}).\nCredentials saved to ${savedPath}\n`,
    );
  } finally {
    clearTimeout(timer);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function runLogoutCommand(): void {
  const res = clearCloudCredentials();
  if (res.removed) {
    process.stdout.write(`Removed saved credentials from ${res.path}\n`);
  } else {
    process.stdout.write(`No saved credentials found at ${res.path}\n`);
  }
}

async function runStatusCommand(argv: string[]): Promise<void> {
  let offline = false;
  let cloudUrlOverride: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--offline") {
      offline = true;
    } else if (arg === "--cloud-url") {
      const val = argv[++i];
      if (!val) throw new Error("Missing value for --cloud-url");
      cloudUrlOverride = val;
    } else if (arg.startsWith("--cloud-url=")) {
      cloudUrlOverride = arg.slice("--cloud-url=".length);
    } else if (arg === "-h" || arg === "--help") {
      process.stdout.write(`${USAGE}\n`);
      return;
    } else {
      throw new Error(`Unknown status option: ${arg}`);
    }
  }

  const cfg = resolveCloudConfig({ cloudUrl: cloudUrlOverride });
  const credPath = resolveCredentialsPath();
  if (!cfg.token) {
    process.stdout.write(
      `Not logged in to WarmStash Cloud (${cfg.cloudUrl}).\nRun "npx @warmstash/mcp login" or set WARMSTASH_TOKEN.\nCredentials path: ${credPath}\n`,
    );
    process.exitCode = 1;
    return;
  }

  if (offline) {
    process.stdout.write(
      `Token configured via ${cfg.tokenSource} for ${cfg.cloudUrl} (offline check skipped).\nCredentials path: ${credPath}\n`,
    );
    return;
  }

  const whoami = await verifyCloudWhoami(cfg.cloudUrl, cfg.token);
  const expText = whoami.expires_at
    ? new Date(whoami.expires_at * 1000).toISOString()
    : "unknown";
  process.stdout.write(
    `Connected to ${cfg.cloudUrl} (source: ${cfg.tokenSource})\nUser: @${whoami.user_login}\nOrg: ${whoami.owner_login} (${whoami.owner_id})\nScopes: ${whoami.scopes.join(", ")}\nExpires: ${expText}\n`,
  );
}

async function runStdio(
  store: ReportStore,
  cacheDir?: string,
  githubApiUrl?: string,
  cloudUrl?: string,
  allowedDirs?: string[],
  sessionLogPath?: string,
): Promise<void> {
  const { server } = createWarmstashMcpServer({
    store,
    defaultCacheDir: cacheDir,
    defaultApiBaseUrl: githubApiUrl,
    defaultCloudBaseUrl: cloudUrl,
    allowedDirs,
    sessionLogPath,
  });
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
  if (rawArgv[0] === "login") {
    await runLoginCommand(rawArgv.slice(1));
    return;
  }
  if (rawArgv[0] === "logout") {
    runLogoutCommand();
    return;
  }
  if (rawArgv[0] === "status") {
    await runStatusCommand(rawArgv.slice(1));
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

  const effectiveAllowedDirs = [
    process.cwd(),
    ...(args.cacheDir ? [args.cacheDir] : []),
    ...args.reportPaths,
    ...args.allowedDirs,
  ];

  if (args.httpPort !== undefined) {
    await runHttp(store, args.httpPort, {
      cacheDir: args.cacheDir,
      githubApiUrl: args.githubApiUrl,
      cloudUrl: args.cloudUrl,
      allowedDirs: effectiveAllowedDirs,
      httpToken: args.httpToken,
      allowedOrigins: args.allowedOrigins,
      sessionTtlMs: args.httpSessionTtlMs,
      sessionLogPath: args.sessionLogPath,
    });
  } else {
    await runStdio(
      store,
      args.cacheDir,
      args.githubApiUrl,
      args.cloudUrl,
      effectiveAllowedDirs,
      args.sessionLogPath,
    );
  }
}

main().catch((err) => {
  process.stderr.write(`[${SERVER_NAME}] fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
