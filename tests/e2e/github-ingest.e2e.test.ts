import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildTestZip } from "../helpers/zip-builder.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI_PATH = path.join(REPO_ROOT, "dist", "cli.mjs");
const FIXTURES_DIR = path.join(REPO_ROOT, "tests", "fixtures");

describe("GitHub artifact ingestion E2E", () => {
  it("downloads multi-provider ZIP artifacts, enriches via Jobs API, and reuses local disk cache", async () => {
    const ghaRaw = fs.readFileSync(path.join(FIXTURES_DIR, "rust-tauri-gha-4c-slow-sku.json"));
    const bsRaw = fs.readFileSync(path.join(FIXTURES_DIR, "rust-tauri-blacksmith-4c.json"));
    const ghaZip = buildTestZip([{ name: "xray-report.json", data: ghaRaw }]);
    const bsZip = buildTestZip([{ name: "xray-report.json", data: bsRaw }]);

    let zipDownloads = 0;
    const server = http.createServer((req, res) => {
      const url = req.url ?? "";
      if (url.startsWith("/repos/acme/desktop-app/actions/runs?")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ workflow_runs: [{ id: 9001, name: "Rust CI", status: "completed", conclusion: "success" }] }));
      } else if (url.startsWith("/repos/acme/desktop-app/actions/runs/9001/artifacts")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            artifacts: [
              { id: 101, name: "xray-github", expired: false },
              { id: 102, name: "xray-blacksmith", expired: false },
              { id: 103, name: "unrelated-logs", expired: false },
            ],
          }),
        );
      } else if (url.startsWith("/repos/acme/desktop-app/actions/runs/9001/jobs")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jobs: [
              {
                id: 501,
                name: "Build Tauri (ubuntu-24.04)",
                runner_name: "GitHub Actions 100002001",
                runner_group_name: "GitHub Actions",
                labels: ["ubuntu-24.04"],
                conclusion: "success",
                created_at: "2026-12-19T12:59:45.000Z",
                started_at: "2026-12-19T13:00:00.000Z",
              },
              {
                id: 502,
                name: "Build Tauri (blacksmith)",
                runner_name: "blacksmith-0123",
                runner_group_name: "Blacksmith",
                labels: ["blacksmith-4vcpu-ubuntu-2404"],
                conclusion: "success",
                created_at: "2026-12-19T13:09:57.000Z",
                started_at: "2026-12-19T13:10:00.000Z",
              },
            ],
          }),
        );
      } else if (url === "/repos/acme/desktop-app/actions/artifacts/101/zip") {
        zipDownloads += 1;
        res.writeHead(200, { "content-type": "application/zip" });
        res.end(ghaZip);
      } else if (url === "/repos/acme/desktop-app/actions/artifacts/102/zip") {
        zipDownloads += 1;
        res.writeHead(200, { "content-type": "application/zip" });
        res.end(bsZip);
      } else {
        res.writeHead(404);
        res.end("not found");
      }
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected address");
    const apiBaseUrl = `http://127.0.0.1:${addr.port}`;
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "warmstash-mcp-gh-cache-"));

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI_PATH, "--cache-dir", cacheDir, "--github-api-url", apiBaseUrl],
      env: {
        ...process.env,
        GITHUB_TOKEN: "test_token",
        WARMSTASH_MCP_ALLOW_INSECURE_HTTP: "1",
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "warmstash-mcp-e2e-gh", version: "1.0.0" });
    await client.connect(transport);

    try {
      const progressEvents: Array<{ progress: number; total?: number; message?: string }> = [];
      const first = (await client.callTool(
        {
          name: "fetch_github_xray_reports",
          arguments: { repository: "acme/desktop-app", maxRuns: 5 },
        },
        undefined,
        {
          onprogress: (p) => progressEvents.push(p),
        },
      )).structuredContent as Record<string, unknown>;
      assert.ok(progressEvents.length >= 1, "Expected at least one progress notification");
      assert.equal(typeof progressEvents[0]?.progress, "number");
      assert.equal(typeof progressEvents[0]?.total, "number");
      assert.equal(first["artifactsDownloaded"], 2);
      assert.equal(first["cacheHits"], 0);
      assert.equal(zipDownloads, 2);
      const reps = first["reports"] as Array<{ provider: string; queueDurationMs: number | null }>;
      assert.ok(reps.some((r) => r.provider === "github-hosted" && r.queueDurationMs === 15_000));
      assert.ok(reps.some((r) => r.provider === "blacksmith" && r.queueDurationMs === 3_000));

      // Second fetch hits local disk cache cleanly.
      const second = (await client.callTool({
        name: "fetch_github_xray_reports",
        arguments: { repository: "acme/desktop-app", maxRuns: 5 },
      })).structuredContent as Record<string, unknown>;
      assert.equal(second["artifactsDownloaded"], 0);
      assert.equal(second["cacheHits"], 2);
      assert.equal(zipDownloads, 2);

      // Compare fetched providers directly.
      const comp = (await client.callTool({
        name: "compare_runner_providers",
        arguments: { runsPerMonth: 500 },
      })).structuredContent as Record<string, unknown>;
      assert.equal(comp["mode"], "hybrid");
      assert.equal((comp["empiricalGroups"] as unknown[]).length, 2);
    } finally {
      await client.close();
      await new Promise<void>((r) => server.close(() => r()));
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
