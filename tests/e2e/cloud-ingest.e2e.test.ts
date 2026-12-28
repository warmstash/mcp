import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI_PATH = path.join(REPO_ROOT, "dist", "cli.mjs");
const FIXTURES_DIR = path.join(REPO_ROOT, "tests", "fixtures");

function parseToolJson(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as Record<string, unknown>;
  }
  const text =
    (result.content as Array<{ type: string; text?: string }>).find((c) => c.type === "text")
      ?.text ?? "";
  const match = /```json\n([\s\S]*?)\n```/.exec(text);
  if (!match?.[1]) {
    throw new Error(`No JSON block found in tool response: ${text.slice(0, 200)}`);
  }
  return JSON.parse(match[1]) as Record<string, unknown>;
}

describe("WarmStash Cloud ingestion & CLI auth E2E", () => {
  it("supports login/status/logout, rejects unauthenticated fetches, loads cloud reports + coverage, caches, and blocks redirects", async () => {
    const sampleReport = fs.readFileSync(
      path.join(FIXTURES_DIR, "rust-tauri-gha-4c-slow-sku.json"),
      "utf8",
    );
    const validToken = `ws_mcp_${"a1b2".repeat(16)}`;
    let rawDownloads = 0;
    let redirectSawAuth = false;

    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname === "/redirect-target") {
        if (req.headers.authorization) redirectSawAuth = true;
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }

      if (req.headers.authorization !== `Bearer ${validToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid token" }));
        return;
      }

      if (reqUrl.pathname === "/api/mcp/whoami") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            user_id: 42,
            user_login: "octocat",
            owner_id: "99",
            owner_login: "acme",
            is_org_admin: true,
            scopes: ["xray:read"],
            token_id: "mcp-1234567890ab",
            expires_at: Math.floor(Date.now() / 1000) + 86_400,
          }),
        );
        return;
      }

      if (reqUrl.pathname === "/api/org/xray/fleet") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            days: Number(reqUrl.searchParams.get("days") ?? "30"),
            jobs: [
              {
                id: "xr-job-1",
                repo_slug: "acme/desktop",
                workflow: "Rust CI",
                job_name: "Build Tauri",
                queue_wait_ms: 4200,
                runner_provider: "github-hosted",
              },
              {
                id: "xr-job-redir",
                repo_slug: "acme/desktop",
                workflow: "Rust CI",
                job_name: "Redirect Job",
                queue_wait_ms: 100,
                runner_provider: "github-hosted",
              },
            ],
            repo_coverage: {
              installed_repos: 2,
              monitored_repos: 1,
              unmonitored_repos: 1,
              repos: [
                { repo_slug: "acme/api", instrumented: false },
                { repo_slug: "acme/desktop", instrumented: true },
              ],
            },
          }),
        );
        return;
      }

      if (reqUrl.pathname === "/api/org/xray/jobs/xr-job-1/raw") {
        rawDownloads += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(sampleReport);
        return;
      }

      if (reqUrl.pathname === "/api/org/xray/jobs/xr-job-redir/raw") {
        res.writeHead(302, { Location: "/redirect-target" });
        res.end();
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected server address");
    const cloudBaseUrl = `http://127.0.0.1:${addr.port}`;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-mcp-cloud-e2e-"));
    const credPath = path.join(tmpDir, "credentials.json");
    const cacheDir = path.join(tmpDir, "cache");
    const baseEnv = {
      ...process.env,
      WARMSTASH_MCP_CREDENTIALS_PATH: credPath,
      WARMSTASH_MCP_ALLOW_INSECURE_HTTP: "1",
    };

    try {
      // 1. Unauthenticated MCP call yields actionable login guidance.
      const unauthTransport = new StdioClientTransport({
        command: process.execPath,
        args: [CLI_PATH, "--cloud-url", cloudBaseUrl, "--cache-dir", cacheDir],
        env: { ...baseEnv, WARMSTASH_TOKEN: "" },
        stderr: "pipe",
      });
      const unauthClient = new Client({ name: "cloud-e2e-unauth", version: "1.0.0" });
      await unauthClient.connect(unauthTransport);
      try {
        const res = await unauthClient.callTool({
          name: "fetch_warmstash_cloud_reports",
          arguments: { days: 30 },
        });
        assert.equal(res.isError, true);
        const msg = (res.content as Array<{ text?: string }>)[0]?.text ?? "";
        assert.match(msg, /npx @warmstash\/mcp login/);
        assert.match(msg, /app\.warmstash\.com\/settings/);
      } finally {
        await unauthClient.close();
      }

      // 2. CLI login --token, status, and authenticated fetch with coverage + caching + redirect refusal.
      const { stdout: loginOut } = await execFileAsync(
        process.execPath,
        [CLI_PATH, "login", "--token", validToken, "--cloud-url", cloudBaseUrl],
        { env: baseEnv, encoding: "utf8" },
      );
      assert.match(loginOut, /@octocat/);
      assert.match(loginOut, /acme/);
      const stat = fs.statSync(credPath);
      assert.equal(stat.mode & 0o777, 0o600);

      const { stdout: statusOut } = await execFileAsync(
        process.execPath,
        [CLI_PATH, "status", "--cloud-url", cloudBaseUrl],
        { env: baseEnv, encoding: "utf8" },
      );
      assert.match(statusOut, /Connected to/);
      assert.match(statusOut, /xray:read/);

      const authTransport = new StdioClientTransport({
        command: process.execPath,
        args: [CLI_PATH, "--cloud-url", cloudBaseUrl, "--cache-dir", cacheDir],
        env: { ...baseEnv, WARMSTASH_TOKEN: "" },
        stderr: "pipe",
      });
      const authClient = new Client({ name: "cloud-e2e-auth", version: "1.0.0" });
      await authClient.connect(authTransport);
      try {
        const first = parseToolJson(
          await authClient.callTool({
            name: "fetch_warmstash_cloud_reports",
            arguments: { days: 30, maxReports: 5 },
          }),
        );
        assert.equal(first["matchedJobs"], 2);
        assert.equal(first["reportsDownloaded"], 1);
        assert.equal(first["cacheHits"], 0);
        const cov = first["repoCoverage"] as Record<string, unknown>;
        assert.equal(cov["installedRepos"], 2);
        assert.equal(cov["monitoredRepos"], 1);
        assert.equal(cov["unmonitoredRepos"], 1);
        assert.deepEqual(cov["unmonitoredRepoSlugs"], ["acme/api"]);
        assert.equal((first["warnings"] as string[]).length, 1);
        assert.equal(redirectSawAuth, false);

        const second = parseToolJson(
          await authClient.callTool({
            name: "fetch_warmstash_cloud_reports",
            arguments: { days: 30, maxReports: 5 },
          }),
        );
        assert.equal(second["reportsDownloaded"], 0);
        assert.equal(second["cacheHits"], 1);
        assert.equal(rawDownloads, 1);
      } finally {
        await authClient.close();
      }

      // 3. CLI logout removes saved credentials.
      const { stdout: logoutOut } = await execFileAsync(process.execPath, [CLI_PATH, "logout"], {
        env: baseEnv,
        encoding: "utf8",
      });
      assert.match(logoutOut, /Removed saved credentials/);
      assert.equal(fs.existsSync(credPath), false);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
