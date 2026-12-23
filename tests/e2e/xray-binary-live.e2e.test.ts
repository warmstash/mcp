import * as assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI_PATH = path.join(REPO_ROOT, "dist", "cli.mjs");
const XRAY_BIN = process.env["XRAY_BIN"] || "/home/ubuntu/projects/warmstash/xray/target/release/xray";

describe("Live compiled xray binary -> warmstash-mcp E2E", () => {
  it("records a real Linux workload with xray and analyzes it end-to-end through MCP", async (t) => {
    if (!fs.existsSync(XRAY_BIN)) {
      if (process.env["CI"]) {
        t.skip(`No compiled xray binary at ${XRAY_BIN} (set XRAY_BIN to enable on CI)`);
        return;
      }
      throw new Error(`Expected compiled xray binary at ${XRAY_BIN}`);
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "xray-live-mcp-"));
    const stateDir = path.join(tmp, "state");
    const outJson = path.join(tmp, "xray-report.json");
    const outMd = path.join(tmp, "xray-summary.md");
    const markerFile = path.join(stateDir, "markers.jsonl");
    const annFile = path.join(stateDir, "annotations.jsonl");
    fs.mkdirSync(stateDir, { recursive: true });

    const env = {
      ...process.env,
      XRAY_MARKER_FILE: markerFile,
      XRAY_ANNOTATIONS_FILE: annFile,
      RUNNER_ENVIRONMENT: "self-hosted",
      RUNNER_NAME: "blacksmith-e2e-live-1",
      BLACKSMITH_ENV: "true",
      GITHUB_REPOSITORY: "warmstash/live-e2e",
      GITHUB_WORKFLOW: "Live MCP E2E",
      GITHUB_JOB: "live-workload",
      GITHUB_RUN_ID: "99999",
    };

    try {
      execFileSync(XRAY_BIN, ["init", "--state-dir", stateDir, "--workspace", tmp], { env });
      const daemon = spawn(
        XRAY_BIN,
        ["sample", "--state-dir", stateDir, "--interval-ms", "250"],
        { env, stdio: "ignore" },
      );

      try {
        await new Promise((r) => setTimeout(r, 350));
        execFileSync(XRAY_BIN, ["annotate", "e2e_live=true", "runner_provider=blacksmith"], { env });
        execFileSync(XRAY_BIN, ["mark", "cpu-burn"], { env });

        // Real CPU burn.
        const end = Date.now() + 900;
        let acc = 0;
        while (Date.now() < end) {
          acc += Math.sqrt(acc + 123.456);
        }
        assert.ok(acc > 0);

        execFileSync(XRAY_BIN, ["mark", "disk-write"], { env });
        const blob = path.join(tmp, "scratch.bin");
        fs.writeFileSync(blob, Buffer.alloc(16 * 1024 * 1024, 0x42));
        await new Promise((r) => setTimeout(r, 400));
        fs.rmSync(blob);
        await new Promise((r) => setTimeout(r, 300));
      } finally {
        daemon.kill("SIGTERM");
        await new Promise<void>((r) => {
          daemon.once("exit", () => r());
          setTimeout(r, 2000);
        });
      }

      const reportCliOut = execFileSync(
        XRAY_BIN,
        ["report", "--state-dir", stateDir, "--out-json", outJson, "--out-md", outMd],
        { env, encoding: "utf8" },
      );
      const cliSummary = JSON.parse(reportCliOut.trim()) as { runner_provider?: string };
      assert.equal(cliSummary.runner_provider, "blacksmith");

      // Load live report into real compiled warmstash-mcp over stdio.
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [CLI_PATH, "--reports", outJson],
        stderr: "pipe",
      });
      const client = new Client({ name: "warmstash-mcp-e2e-live-bin", version: "1.0.0" });
      await client.connect(transport);

      try {
        const list = (await client.callTool({ name: "list_reports", arguments: {} }))
          .structuredContent as { count: number; reports: Array<{ id: string; provider: string; sampleCount: number }> };
        assert.equal(list.count, 1);
        const rep = list.reports[0]!;
        assert.equal(rep.provider, "blacksmith");
        assert.ok(rep.sampleCount >= 3);

        const build = (await client.callTool({ name: "analyze_build", arguments: { reportId: rep.id } }))
          .structuredContent as Record<string, unknown>;
        assert.equal((build["provider"] as Record<string, unknown>)["provider"], "blacksmith");
        assert.equal((build["vitalSigns"] as Record<string, unknown>)["hasTimeSeries"], true);

        const steps = (await client.callTool({ name: "analyze_steps", arguments: { reportId: rep.id } }))
          .structuredContent as Record<string, unknown>;
        assert.ok((steps["totalSteps"] as number) >= 1);

        const sizing = (await client.callTool({ name: "analyze_machine_sizing", arguments: { reportIds: [rep.id] } }))
          .structuredContent as Record<string, unknown>;
        assert.ok(sizing["verdict"]);

        const compare = (await client.callTool({ name: "compare_runner_providers", arguments: { reportIds: [rep.id] } }))
          .structuredContent as Record<string, unknown>;
        assert.ok((compare["modeledProjections"] as unknown[]).length >= 5);

        const cache = (await client.callTool({ name: "analyze_cache_opportunity", arguments: { reportIds: [rep.id] } }))
          .structuredContent as Record<string, unknown>;
        assert.ok(cache["verdict"]);

        const playbook = (await client.callTool({ name: "generate_optimization_playbook", arguments: { reportIds: [rep.id] } }))
          .structuredContent as Record<string, unknown>;
        assert.ok(playbook["summary"]);
      } finally {
        await client.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
