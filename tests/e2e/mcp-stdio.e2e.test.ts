import * as assert from "node:assert/strict";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI_PATH = path.join(REPO_ROOT, "dist", "cli.js");
const FIXTURES_DIR = path.join(REPO_ROOT, "tests", "fixtures");

function parseToolJson(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as Record<string, unknown>;
  }
  const text = (result.content as Array<{ type: string; text?: string }>).find((c) => c.type === "text")?.text ?? "";
  const match = /```json\n([\s\S]*?)\n```/.exec(text);
  if (!match?.[1]) {
    throw new Error(`No JSON block found in tool response: ${text.slice(0, 200)}`);
  }
  return JSON.parse(match[1]) as Record<string, unknown>;
}

describe("MCP stdio E2E", () => {
  it("exposes all 12 tools, 4 resources, and 4 prompts and runs full analytical workflows", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI_PATH],
      stderr: "pipe",
    });
    const client = new Client({ name: "xray-mcp-e2e-stdio", version: "1.0.0" });
    await client.connect(transport);

    try {
      const toolsRes = await client.listTools();
      const toolNames = toolsRes.tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        "analyze_build",
        "analyze_cache_opportunity",
        "analyze_fleet",
        "analyze_machine_sizing",
        "analyze_steps",
        "compare_runner_providers",
        "compare_runs",
        "fetch_github_xray_reports",
        "generate_optimization_playbook",
        "get_runner_catalog",
        "list_reports",
        "load_xray_reports",
      ]);

      const resList = await client.listResources();
      assert.ok(resList.resources.some((r) => r.uri === "xray://reports"));
      assert.ok(resList.resources.some((r) => r.uri === "xray://catalog/providers"));
      assert.ok(resList.resources.some((r) => r.uri === "xray://catalog/skus"));

      const promptList = await client.listPrompts();
      assert.equal(promptList.prompts.length, 4);
      const pRes = await client.getPrompt({ name: "cache-roi-audit", arguments: { runsPerMonth: "800" } });
      assert.ok(pRes.messages.length >= 1);

      // Load all fixtures via tool 1.
      const loadOut = parseToolJson(
        await client.callTool({ name: "load_xray_reports", arguments: { path: FIXTURES_DIR } }),
      );
      assert.equal(loadOut["totalInStore"], 10);

      // List reports + filter.
      const listAll = parseToolJson(await client.callTool({ name: "list_reports", arguments: {} }));
      assert.equal(listAll["count"], 10);
      const reports = listAll["reports"] as Array<{ id: string; provider: string; jobName: string | null }>;

      const failedOnly = parseToolJson(
        await client.callTool({ name: "list_reports", arguments: { failedOnly: true } }),
      );
      assert.equal(failedOnly["count"], 1);

      const webRep = reports.find((r) => r.jobName === "Web Build")!;
      const rustGha = reports.find((r) => r.jobName === "Build Tauri (ubuntu-24.04)")!;
      const rustBs = reports.find((r) => r.jobName === "Build Tauri (blacksmith)")!;
      const rustUb = reports.find((r) => r.jobName === "Build Tauri (ubicloud)")!;
      const over16 = reports.find((r) => r.jobName === "Typecheck (16c)")!;
      const oomRep = reports.find((r) => r.jobName === "Link Release")!;

      // Read dynamic resource template xray://report/{reportId}.
      const singleRes = await client.readResource({
        uri: `xray://report/${encodeURIComponent(webRep.id)}`,
      });
      assert.ok(singleRes.contents[0]?.text?.includes("acme/web-monorepo"));

      // Read catalog resources.
      const provRes = await client.readResource({ uri: "xray://catalog/providers" });
      assert.ok(provRes.contents[0]?.text?.includes("blacksmith"));
      const skuRes = await client.readResource({ uri: "xray://catalog/skus" });
      assert.ok(skuRes.contents[0]?.text?.includes("ryzen-9-7950x"));

      // analyze_build.
      const buildOut = parseToolJson(
        await client.callTool({ name: "analyze_build", arguments: { reportId: webRep.id } }),
      );
      assert.equal((buildOut["provider"] as Record<string, unknown>)["provider"], "github-hosted");

      // analyze_steps (list + drill-down).
      const stepsOut = parseToolJson(
        await client.callTool({ name: "analyze_steps", arguments: { reportId: webRep.id, sortBy: "duration" } }),
      );
      assert.ok((stepsOut["returnedSteps"] as number) >= 5);
      const drillOut = parseToolJson(
        await client.callTool({ name: "analyze_steps", arguments: { reportId: webRep.id, stepQuery: "ESLint" } }),
      );
      assert.equal((drillOut["step"] as Record<string, unknown>)["name"], "ESLint");

      // analyze_machine_sizing (downsize + OOM gate).
      const downsizeOut = parseToolJson(
        await client.callTool({ name: "analyze_machine_sizing", arguments: { reportIds: [over16.id], runsPerMonth: 500 } }),
      );
      assert.equal(downsizeOut["verdict"], "DOWNSIZE_RECOMMENDED");
      const oomSizing = parseToolJson(
        await client.callTool({ name: "analyze_machine_sizing", arguments: { reportIds: [oomRep.id] } }),
      );
      assert.equal(oomSizing["verdict"], "UPGRADE_RAM_FOR_OOM_SAFETY");

      // compare_runner_providers.
      const compOut = parseToolJson(
        await client.callTool({
          name: "compare_runner_providers",
          arguments: { reportIds: [rustGha.id, rustBs.id, rustUb.id], runsPerMonth: 500 },
        }),
      );
      assert.equal(compOut["mode"], "hybrid");
      assert.ok(String(compOut["benchmarkWorkflowYaml"]).includes("warmstash/xray@v1"));

      // compare_runs.
      const diffOut = parseToolJson(
        await client.callTool({ name: "compare_runs", arguments: { baseIds: [rustGha.id], headIds: [rustBs.id] } }),
      );
      assert.equal((diffOut["environmentChanges"] as Record<string, unknown>)["providerMismatch"], true);

      // analyze_fleet.
      const fleetOut = parseToolJson(await client.callTool({ name: "analyze_fleet", arguments: {} }));
      assert.equal(fleetOut["reportCount"], 10);

      // analyze_cache_opportunity.
      const cacheOut = parseToolJson(
        await client.callTool({ name: "analyze_cache_opportunity", arguments: { reportIds: [webRep.id], runsPerMonth: 500, devHourlyRateUsd: 75 } }),
      );
      assert.equal(cacheOut["verdict"], "HIGH_IMPACT_WARMSTASH_CANDIDATE");

      // generate_optimization_playbook.
      const pbOut = parseToolJson(
        await client.callTool({ name: "generate_optimization_playbook", arguments: { reportIds: [webRep.id] } }),
      );
      assert.ok((pbOut["items"] as unknown[]).length >= 3);

      // get_runner_catalog.
      const catOut = parseToolJson(
        await client.callTool({ name: "get_runner_catalog", arguments: {} }),
      );
      assert.ok((catOut["providers"] as unknown[]).length >= 8);

      // Error handling returns isError: true without crashing the server.
      const badCall = await client.callTool({
        name: "analyze_build",
        arguments: { reportId: "does-not-exist" },
      });
      assert.equal(badCall.isError, true);

      // Server remains healthy after error.
      const stillAlive = parseToolJson(await client.callTool({ name: "list_reports", arguments: {} }));
      assert.equal(stillAlive["count"], 10);
    } finally {
      await client.close();
    }
  });
});
