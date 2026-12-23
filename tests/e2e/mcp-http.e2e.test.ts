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

function rawRequest(urlStr: string, method: string, headers: Record<string, string>): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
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

describe("MCP Streamable HTTP E2E", () => {
  it("starts on ephemeral localhost port, serves /healthz and /mcp, and shuts down cleanly", async () => {
    const child = spawn(process.execPath, [CLI_PATH, "--http", "0", "--reports", FIXTURES_DIR], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    try {
      const mcpUrl = await new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("Timed out waiting for HTTP server URL")), 5000);
        let stderrBuf = "";
        child.stderr.on("data", (chunk: Buffer) => {
          stderrBuf += chunk.toString("utf8");
          const m = /listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)/.exec(stderrBuf);
          if (m?.[1]) {
            clearTimeout(timeout);
            resolve(m[1]);
          }
        });
        child.on("exit", (code) => {
          clearTimeout(timeout);
          reject(new Error(`Server exited early (${code}): ${stderrBuf}`));
        });
      });

      const healthUrl = mcpUrl.replace("/mcp", "/healthz");
      const health = (await (await fetch(healthUrl)).json()) as { ok: boolean; reports: number };
      assert.equal(health.ok, true);
      assert.equal(health.reports, 10);

      // DNS rebinding & Origin protections.
      const badHost = await rawRequest(mcpUrl, "POST", { Host: "evil.example.com" });
      assert.equal(badHost.status, 403);
      const badOrigin = await rawRequest(mcpUrl, "POST", { Origin: "https://evil.example.com" });
      assert.equal(badOrigin.status, 403);
      const preflight = await rawRequest(mcpUrl, "OPTIONS", { Origin: "http://127.0.0.1:5173" });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers["access-control-allow-origin"], "http://127.0.0.1:5173");

      const transport = new StreamableHTTPClientTransport(new URL(mcpUrl));
      const client = new Client({ name: "warmstash-mcp-e2e-http", version: "1.0.0" });
      await client.connect(transport);
      try {
        const tools = await client.listTools();
        assert.equal(tools.tools.length, 12);

        const fleetRes = await client.callTool({ name: "analyze_fleet", arguments: {} });
        assert.ok(!fleetRes.isError);
        const content = (fleetRes.structuredContent ?? {}) as Record<string, unknown>;
        assert.equal(content["reportCount"], 10);

        const catRes = await client.readResource({ uri: "xray://catalog/providers" });
        assert.ok(catRes.contents[0]?.text?.includes("ubicloud"));
      } finally {
        await client.close();
      }
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        setTimeout(resolve, 1000);
      });
    }
  });
});
