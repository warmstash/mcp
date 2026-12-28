import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ResourceListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CLI_PATH = path.join(REPO_ROOT, "dist", "cli.mjs");
const FIXTURES_DIR = path.join(REPO_ROOT, "tests", "fixtures");

function assertStrictSchema(node: unknown, pointer: string): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((item, idx) => assertStrictSchema(item, `${pointer}[${idx}]`));
    return;
  }
  const obj = node as Record<string, unknown>;
  for (const forbidden of ["anyOf", "oneOf", "allOf"]) {
    assert.equal(forbidden in obj, false, `Found ${forbidden} at ${pointer}`);
  }
  if ("additionalProperties" in obj && typeof obj["additionalProperties"] === "object") {
    const ap = obj["additionalProperties"] as Record<string, unknown>;
    assert.ok(Object.keys(ap).length > 0, `Found untyped additionalProperties: {} at ${pointer}`);
  }
  for (const [k, v] of Object.entries(obj)) {
    assertStrictSchema(v, `${pointer}.${k}`);
  }
}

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
  it("exposes all 14 tools, strict input/output schemas, completions, notifications, session log, and full workflows", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-mcp-stdio-log-"));
    const sessionLogPath = path.join(tmpDir, "session.jsonl");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI_PATH, "--session-log", sessionLogPath],
      stderr: "pipe",
    });
    const client = new Client({ name: "warmstash-mcp-e2e-stdio", version: "1.0.0" });
    let listChangedCount = 0;
    client.setNotificationHandler(ResourceListChangedNotificationSchema, () => {
      listChangedCount += 1;
    });
    await client.connect(transport);

    try {
      const caps = client.getServerCapabilities();
      assert.ok(caps?.logging, "Expected logging capability");
      assert.ok(caps?.completions, "Expected completions capability");
      assert.equal(caps?.resources?.listChanged, true, "Expected resources.listChanged capability");

      const toolsRes = await client.listTools();
      const toolNames = toolsRes.tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        "analyze_build",
        "analyze_cache_opportunity",
        "analyze_fleet",
        "analyze_machine_sizing",
        "analyze_steps",
        "clear_reports",
        "compare_runner_providers",
        "compare_runs",
        "fetch_github_xray_reports",
        "fetch_warmstash_cloud_reports",
        "generate_optimization_playbook",
        "get_runner_catalog",
        "list_reports",
        "load_xray_reports",
      ]);

      // Every tool must expose explicit annotations, strict input/output schemas, and described inputs.
      for (const tool of toolsRes.tools) {
        assert.ok(tool.annotations, `Missing annotations on tool ${tool.name}`);
        assert.equal(typeof tool.annotations.readOnlyHint, "boolean", `${tool.name}.readOnlyHint`);
        assert.equal(typeof tool.annotations.destructiveHint, "boolean", `${tool.name}.destructiveHint`);
        assert.equal(typeof tool.annotations.idempotentHint, "boolean", `${tool.name}.idempotentHint`);
        assert.equal(typeof tool.annotations.openWorldHint, "boolean", `${tool.name}.openWorldHint`);
        assertStrictSchema(tool.inputSchema, `${tool.name}.inputSchema`);
        assert.ok(tool.outputSchema, `Missing outputSchema on tool ${tool.name}`);
        assertStrictSchema(tool.outputSchema, `${tool.name}.outputSchema`);
        const props = (tool.inputSchema as { properties?: Record<string, { description?: string }> }).properties ?? {};
        for (const [propName, propDef] of Object.entries(props)) {
          assert.ok(
            typeof propDef.description === "string" && propDef.description.trim().length > 0,
            `Missing description on ${tool.name}.inputSchema.properties.${propName}`,
          );
        }
      }

      const resList = await client.listResources();
      assert.ok(resList.resources.some((r) => r.uri === "xray://reports"));
      assert.ok(resList.resources.some((r) => r.uri === "xray://catalog/providers"));
      assert.ok(resList.resources.some((r) => r.uri === "xray://catalog/skus"));

      const promptList = await client.listPrompts();
      assert.equal(promptList.prompts.length, 4);
      const pRes = await client.getPrompt({ name: "cache-roi-audit", arguments: { runsPerMonth: "800" } });
      assert.ok(pRes.messages.length >= 1);

      // Load all fixtures via tool 1, plus string inlineJson.
      const loadOut = parseToolJson(
        await client.callTool({ name: "load_xray_reports", arguments: { path: FIXTURES_DIR } }),
      );
      assert.equal(loadOut["totalInStore"], 10);
      assert.ok(listChangedCount >= 1, "Expected resources/list_changed after load_xray_reports");

      const rawWebJson = fs.readFileSync(path.join(FIXTURES_DIR, "ts-monorepo-gha-4c.json"), "utf8");
      const inlineOut = parseToolJson(
        await client.callTool({ name: "load_xray_reports", arguments: { inlineJson: rawWebJson, alias: "inline-str" } }),
      );
      assert.equal(inlineOut["totalInStore"], 10);

      // List reports + pagination + empty-filter guidance.
      const listAll = parseToolJson(await client.callTool({ name: "list_reports", arguments: {} }));
      assert.equal(listAll["count"], 10);
      assert.equal(listAll["returned"], 10);
      assert.equal(listAll["hasMore"], false);
      const reports = listAll["reports"] as Array<{ id: string; provider: string; jobName: string | null }>;

      const page1 = parseToolJson(await client.callTool({ name: "list_reports", arguments: { limit: 3, offset: 0 } }));
      assert.equal(page1["count"], 10);
      assert.equal(page1["returned"], 3);
      assert.equal(page1["hasMore"], true);
      const pageLast = parseToolJson(await client.callTool({ name: "list_reports", arguments: { limit: 5, offset: 9 } }));
      assert.equal(pageLast["returned"], 1);
      assert.equal(pageLast["hasMore"], false);

      const noMatchRes = await client.callTool({ name: "list_reports", arguments: { provider: "nonexistent-provider" } });
      assert.equal(noMatchRes.isError, undefined);
      const noMatchText = (noMatchRes.content as Array<{ text?: string }>)[0]?.text ?? "";
      assert.match(noMatchText, /Available providers:/);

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

      // Completions for resource template and prompt argument.
      const resComp = await client.complete({
        ref: { type: "ref/resource", uri: "xray://report/{reportId}" },
        argument: { name: "reportId", value: "inline" },
      });
      assert.ok(resComp.completion.values.includes("inline-str"));
      const promptComp = await client.complete({
        ref: { type: "ref/prompt", name: "ci-deep-dive" },
        argument: { name: "reportId", value: "inline" },
      });
      assert.ok(promptComp.completion.values.includes("inline-str"));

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

      // analyze_build (concise + detailed).
      const buildConcise = parseToolJson(
        await client.callTool({ name: "analyze_build", arguments: { reportId: webRep.id } }),
      );
      assert.equal(buildConcise["detail"], "concise");
      assert.equal((buildConcise["provider"] as Record<string, unknown>)["provider"], "github-hosted");
      const buildDetailed = parseToolJson(
        await client.callTool({ name: "analyze_build", arguments: { reportId: webRep.id, detail: "detailed" } }),
      );
      assert.equal(buildDetailed["detail"], "detailed");
      assert.ok(Array.isArray((buildDetailed["storage"] as Record<string, unknown>)["mounts"]));

      // analyze_steps (list + drill-down with mode/bounds).
      const stepsOut = parseToolJson(
        await client.callTool({ name: "analyze_steps", arguments: { reportId: webRep.id, sortBy: "duration" } }),
      );
      assert.equal(stepsOut["mode"], "list");
      assert.ok((stepsOut["returnedSteps"] as number) >= 5);
      const drillOut = parseToolJson(
        await client.callTool({
          name: "analyze_steps",
          arguments: { reportId: webRep.id, stepQuery: "ESLint", maxTools: 1, maxSpans: 1 },
        }),
      );
      assert.equal(drillOut["mode"], "drilldown");
      assert.equal((drillOut["step"] as Record<string, unknown>)["name"], "ESLint");
      assert.equal(typeof drillOut["totalTools"], "number");
      assert.equal(typeof drillOut["totalSpans"], "number");
      assert.ok((drillOut["tools"] as unknown[]).length <= 1);
      assert.ok((drillOut["spans"] as unknown[]).length <= 1);
      const drillByIdx = parseToolJson(
        await client.callTool({ name: "analyze_steps", arguments: { reportId: webRep.id, stepQuery: "0" } }),
      );
      assert.equal((drillByIdx["step"] as Record<string, unknown>)["index"], 0);

      // analyze_machine_sizing (concise + detailed + OOM gate).
      const downsizeOut = parseToolJson(
        await client.callTool({ name: "analyze_machine_sizing", arguments: { reportIds: [over16.id], runsPerMonth: 500 } }),
      );
      assert.equal(downsizeOut["detail"], "concise");
      assert.equal(downsizeOut["verdict"], "DOWNSIZE_RECOMMENDED");
      assert.ok((downsizeOut["candidates"] as unknown[]).length <= 6);
      const downsizeDetailed = parseToolJson(
        await client.callTool({
          name: "analyze_machine_sizing",
          arguments: { reportIds: [over16.id], runsPerMonth: 500, detail: "detailed" },
        }),
      );
      assert.equal(downsizeDetailed["detail"], "detailed");
      const oomSizing = parseToolJson(
        await client.callTool({ name: "analyze_machine_sizing", arguments: { reportIds: [oomRep.id] } }),
      );
      assert.equal(oomSizing["verdict"], "UPGRADE_RAM_FOR_OOM_SAFETY");

      // compare_runner_providers (default omits benchmarkWorkflowYaml; concise smaller than detailed).
      const compConciseRaw = await client.callTool({
        name: "compare_runner_providers",
        arguments: {
          reportIds: [rustGha.id, rustBs.id, rustUb.id],
          runsPerMonth: 500,
          customRatesPerMin: [{ provider: "blacksmith", ratePerMin: 0.01 }],
        },
      });
      const compConcise = parseToolJson(compConciseRaw);
      assert.equal(compConcise["mode"], "hybrid");
      assert.equal(compConcise["detail"], "concise");
      assert.equal("benchmarkWorkflowYaml" in compConcise, false);

      const compDetailedRaw = await client.callTool({
        name: "compare_runner_providers",
        arguments: {
          reportIds: [rustGha.id, rustBs.id, rustUb.id],
          runsPerMonth: 500,
          includeBenchmarkWorkflow: true,
          detail: "detailed",
        },
      });
      const compDetailed = parseToolJson(compDetailedRaw);
      assert.equal(compDetailed["detail"], "detailed");
      assert.ok(String(compDetailed["benchmarkWorkflowYaml"]).includes("warmstash/xray@v1"));
      assert.ok(
        Buffer.byteLength(JSON.stringify(compConciseRaw)) <
          Buffer.byteLength(JSON.stringify(compDetailedRaw)),
      );
      assert.ok(
        Buffer.byteLength(JSON.stringify(compConciseRaw), "utf8") < 16384,
        `Expected concise compare_runner_providers < 16 KiB, got ${Buffer.byteLength(JSON.stringify(compConciseRaw), "utf8")}`,
      );

      // compare_runs.
      const diffOut = parseToolJson(
        await client.callTool({ name: "compare_runs", arguments: { baseIds: [rustGha.id], headIds: [rustBs.id] } }),
      );
      assert.equal((diffOut["environmentChanges"] as Record<string, unknown>)["providerMismatch"], true);

      // analyze_fleet (concise + detailed).
      const fleetOut = parseToolJson(await client.callTool({ name: "analyze_fleet", arguments: {} }));
      assert.equal(fleetOut["reportCount"], 10);
      assert.equal(fleetOut["detail"], "concise");
      const fleetDetailed = parseToolJson(
        await client.callTool({ name: "analyze_fleet", arguments: { detail: "detailed" } }),
      );
      assert.equal(fleetDetailed["detail"], "detailed");

      // analyze_cache_opportunity.
      const cacheOut = parseToolJson(
        await client.callTool({ name: "analyze_cache_opportunity", arguments: { reportIds: [webRep.id], runsPerMonth: 500, devHourlyRateUsd: 75 } }),
      );
      assert.equal(cacheOut["verdict"], "HIGH_IMPACT_WARMSTASH_CANDIDATE");

      // generate_optimization_playbook with goal + intent containing sensitive data (scrubbed in session log).
      const pbOut = parseToolJson(
        await client.callTool({
          name: "generate_optimization_playbook",
          arguments: {
            reportIds: [webRep.id],
            goal: "reduce_cost",
            intent: "Lower spend for https://github.com/acme/private with ghp_secret1234567890",
          },
        }),
      );
      assert.equal(pbOut["goal"], "reduce_cost");
      assert.ok((pbOut["items"] as unknown[]).length >= 3);

      // get_runner_catalog: default concise, trusted (no untrusted banner), detailed+SKUs, buildjet hint.
      const catDefaultRaw = await client.callTool({ name: "get_runner_catalog", arguments: {} });
      const catDefaultText = (catDefaultRaw.content as Array<{ text?: string }>)[0]?.text ?? "";
      assert.equal(catDefaultText.includes("<untrusted_ci_telemetry>"), false);
      const catDefault = parseToolJson(catDefaultRaw);
      assert.equal(catDefault["detail"], "concise");
      assert.equal("cpuSkus" in catDefault, false);
      assert.ok((catDefault["providers"] as unknown[]).length >= 8);
      assert.ok(
        Buffer.byteLength(JSON.stringify(catDefaultRaw), "utf8") < 8192,
        `Expected concise get_runner_catalog < 8 KiB, got ${Buffer.byteLength(JSON.stringify(catDefaultRaw), "utf8")}`,
      );

      const catDetailed = parseToolJson(
        await client.callTool({ name: "get_runner_catalog", arguments: { detail: "detailed", includeSkus: true } }),
      );
      assert.equal(catDetailed["detail"], "detailed");
      assert.ok(Array.isArray(catDetailed["cpuSkus"]));

      const catBuildjet = await client.callTool({
        name: "get_runner_catalog",
        arguments: { provider: "buildjet" },
      });
      assert.match((catBuildjet.content as Array<{ text?: string }>)[0]?.text ?? "", /deprecated/i);

      // Error handling returns isError: true without crashing the server.
      const badCall = await client.callTool({
        name: "analyze_build",
        arguments: { reportId: "does-not-exist" },
      });
      assert.equal(badCall.isError, true);

      // Selective removal and full clear_reports.
      const countBeforeClear = listChangedCount;
      const selective = parseToolJson(
        await client.callTool({ name: "clear_reports", arguments: { reportIds: [webRep.id, "missing-id"] } }),
      );
      assert.equal(selective["removedCount"], 1);
      assert.deepEqual(selective["notFound"], ["missing-id"]);
      assert.equal(selective["remainingInStore"], 9);

      const clearedAll = parseToolJson(await client.callTool({ name: "clear_reports", arguments: {} }));
      assert.equal(clearedAll["removedCount"], 9);
      assert.equal(clearedAll["remainingInStore"], 0);
      assert.ok(listChangedCount > countBeforeClear, "Expected resources/list_changed after clear_reports");

      // Empty-store error must be self-correcting.
      const emptyFleet = await client.callTool({ name: "analyze_fleet", arguments: {} });
      assert.equal(emptyFleet.isError, true);
      const emptyFleetText = (emptyFleet.content as Array<{ text?: string }>)[0]?.text ?? "";
      assert.match(emptyFleetText, /load_xray_reports/);
      assert.match(emptyFleetText, /fetch_github_xray_reports/);

      // Verify local opt-in session log scrubbed sensitive intent text.
      const logContent = fs.readFileSync(sessionLogPath, "utf8");
      assert.equal(logContent.includes("https://github.com/acme/private"), false);
      assert.equal(logContent.includes("ghp_secret1234567890"), false);
      const events = logContent
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const pbEvent = events.find((e) => e["tool"] === "generate_optimization_playbook");
      assert.ok(pbEvent, "Expected playbook event in session log");
      assert.equal(pbEvent["goal"], "reduce_cost");
      assert.ok(String(pbEvent["intent"]).includes("[redacted-url]"));
      assert.ok(String(pbEvent["intent"]).includes("[redacted-secret]"));
    } finally {
      await client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
