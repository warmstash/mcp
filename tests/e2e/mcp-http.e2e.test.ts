import * as assert from "node:assert/strict";
import * as http from "node:http";
import { spawn } from "node:child_process";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI_PATH = path.join(REPO_ROOT, "dist", "cli.mjs");
const FIXTURES_DIR = path.join(REPO_ROOT, "tests", "fixtures");

function rawRequest(
  urlStr: string,
  method: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method,
        headers,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function waitForServer(child: ReturnType<typeof spawn>, expectAutoToken: boolean): Promise<{ mcpUrl: string; token?: string }> {
  return await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Timed out waiting for HTTP server URL")), 5000);
    let stderrBuf = "";
    const check = () => {
      const urlMatch = /listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)/.exec(stderrBuf);
      const tokenMatch = /auth token: ([0-9a-f]{64})/.exec(stderrBuf);
      if (urlMatch?.[1] && (!expectAutoToken || tokenMatch?.[1])) {
        clearTimeout(timeout);
        resolve({ mcpUrl: urlMatch[1], token: tokenMatch?.[1] });
      }
    };
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
      check();
    });
    child.on("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`Server exited early (${code}): ${stderrBuf}`));
    });
  });
}

async function stopServer(child: ReturnType<typeof spawn>): Promise<void> {
  child.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    setTimeout(resolve, 1000);
  });
}

describe("MCP Streamable HTTP E2E", () => {
  it("enforces Bearer auth, drops broad localhost CORS, hides /healthz count, and isolates session stores", async () => {
    const child = spawn(process.execPath, [CLI_PATH, "--http", "0", "--reports", FIXTURES_DIR], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    try {
      const { mcpUrl, token } = await waitForServer(child, true);
      assert.ok(token && /^[0-9a-f]{64}$/.test(token));

      const healthUrl = mcpUrl.replace("/mcp", "/healthz");
      const health = (await (await fetch(healthUrl)).json()) as Record<string, unknown>;
      assert.equal(health["ok"], true);
      assert.equal("reports" in health, false);

      // DNS rebinding, default cross-origin denial, and mandatory Bearer auth.
      const badHost = await rawRequest(mcpUrl, "POST", { Host: "evil.example.com" });
      assert.equal(badHost.status, 403);
      const badOrigin = await rawRequest(mcpUrl, "POST", { Origin: "https://evil.example.com" });
      assert.equal(badOrigin.status, 403);
      const defaultLocalOrigin = await rawRequest(mcpUrl, "OPTIONS", { Origin: "http://127.0.0.1:5173" });
      assert.equal(defaultLocalOrigin.status, 403);

      const unauth = await rawRequest(mcpUrl, "POST", {});
      assert.equal(unauth.status, 401);
      assert.match(String(unauth.headers["www-authenticate"] ?? ""), /^Bearer\b/i);

      const wrongAuth = await rawRequest(mcpUrl, "POST", { Authorization: "Bearer wrong-token-value-123456" });
      assert.equal(wrongAuth.status, 401);

      const authHeaders = { Authorization: `Bearer ${token}` };
      const clientA = new Client({ name: "warmstash-mcp-e2e-a", version: "1.0.0" });
      const clientB = new Client({ name: "warmstash-mcp-e2e-b", version: "1.0.0" });
      const transportA = new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: authHeaders } });
      const transportB = new StreamableHTTPClientTransport(new URL(mcpUrl), { requestInit: { headers: authHeaders } });
      await Promise.all([clientA.connect(transportA), clientB.connect(transportB)]);

      try {
        const tools = await clientA.listTools();
        assert.equal(tools.tools.length, 14);

        const fleetA0 = (await clientA.callTool({ name: "analyze_fleet", arguments: {} })).structuredContent as Record<string, unknown>;
        const fleetB0 = (await clientB.callTool({ name: "analyze_fleet", arguments: {} })).structuredContent as Record<string, unknown>;
        assert.equal(fleetA0["reportCount"], 10);
        assert.equal(fleetB0["reportCount"], 10);

        // Mutate Session A store; Session B must remain isolated at 10 reports.
        const loadRes = await clientA.callTool({
          name: "load_xray_reports",
          arguments: {
            alias: "session-a-only",
            inlineJson: JSON.stringify({
              schema_version: "1.0",
              run_context: { repository: "acme/iso", run_id: 999999, job_name: "isolated", job_duration_ms: 1000 },
              hardware: { cpu_model: "Test", logical_cpus: 2, mem_total_mib: 4096 },
            }),
          },
        });
        assert.ok(!loadRes.isError);

        const listA1 = (await clientA.callTool({ name: "list_reports", arguments: {} })).structuredContent as Record<string, unknown>;
        const listB1 = (await clientB.callTool({ name: "list_reports", arguments: {} })).structuredContent as Record<string, unknown>;
        assert.equal(listA1["totalInStore"], 11);
        assert.equal(listB1["totalInStore"], 10);

        const catRes = await clientB.readResource({ uri: "xray://catalog/providers" });
        assert.ok(catRes.contents[0]?.text?.includes("ubicloud"));
      } finally {
        await Promise.all([clientA.close(), clientB.close()]);
      }
    } finally {
      await stopServer(child);
    }
  });

  it("supports explicit --http-token and --allowed-origin exact localhost CORS allowlist", async () => {
    const explicitToken = "explicit-test-token-0123456789abcdef";
    const allowedOrigin = "http://127.0.0.1:5173";
    const child = spawn(
      process.execPath,
      [CLI_PATH, "--http", "0", "--http-token", explicitToken, "--allowed-origin", allowedOrigin, "--reports", FIXTURES_DIR],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    try {
      const { mcpUrl } = await waitForServer(child, false);

      const allowedPreflight = await rawRequest(mcpUrl, "OPTIONS", { Origin: allowedOrigin });
      assert.equal(allowedPreflight.status, 204);
      assert.equal(allowedPreflight.headers["access-control-allow-origin"], allowedOrigin);

      const otherLocalPreflight = await rawRequest(mcpUrl, "OPTIONS", { Origin: "http://127.0.0.1:9999" });
      assert.equal(otherLocalPreflight.status, 403);

      const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
        requestInit: { headers: { Authorization: `Bearer ${explicitToken}` } },
      });
      const client = new Client({ name: "warmstash-mcp-e2e-explicit", version: "1.0.0" });
      await client.connect(transport);
      try {
        const res = (await client.callTool({ name: "list_reports", arguments: {} })).structuredContent as Record<string, unknown>;
        assert.equal(res["totalInStore"], 10);
      } finally {
        await client.close();
      }
    } finally {
      await stopServer(child);
    }
  });

  it("evicts idle HTTP sessions after --http-session-ttl-ms and rejects oversized chunked bodies with 413", async () => {
    const token = "ttl-chunk-test-token-0123456789ab";
    const child = spawn(
      process.execPath,
      [CLI_PATH, "--http", "0", "--http-token", token, "--http-session-ttl-ms", "1000"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    try {
      const { mcpUrl } = await waitForServer(child, false);

      // Test idle TTL eviction.
      const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      });
      const client = new Client({ name: "warmstash-mcp-e2e-ttl", version: "1.0.0" });
      await client.connect(transport);
      const sid = transport.sessionId;
      assert.ok(sid && sid.length > 0, "Expected initialized mcp-session-id");

      await new Promise((r) => setTimeout(r, 1400));

      const staleStatus = await new Promise<number>((resolve, reject) => {
        const u = new URL(mcpUrl);
        const req = http.request(
          {
            hostname: u.hostname,
            port: u.port,
            path: u.pathname,
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              "Mcp-Session-Id": sid,
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
      });
      assert.equal(staleStatus, 400);

      // Test oversized chunked body (no Content-Length header) -> 413.
      const chunkStatus = await new Promise<number>((resolve, reject) => {
        const u = new URL(mcpUrl);
        let settled = false;
        const finish = (code: number) => {
          if (!settled) {
            settled = true;
            resolve(code);
          }
        };
        const req = http.request(
          {
            hostname: u.hostname,
            port: u.port,
            path: u.pathname,
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
              "Transfer-Encoding": "chunked",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => finish(res.statusCode ?? 0));
          },
        );
        req.on("error", (err) => {
          const code = (err as NodeJS.ErrnoException).code;
          if (!settled && code !== "EPIPE" && code !== "ECONNRESET") {
            reject(err);
          }
        });
        const chunk = Buffer.alloc(1024 * 1024, 0x61); // 1 MiB
        for (let i = 0; i < 13; i++) {
          if (settled || req.destroyed) break;
          req.write(chunk);
        }
        if (!settled && !req.destroyed) req.end();
      });
      assert.equal(chunkStatus, 413);
    } finally {
      await stopServer(child);
    }
  });
});
