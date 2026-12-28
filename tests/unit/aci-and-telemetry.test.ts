import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { formatToolResponse } from "../../src/analysis/format.js";
import { generateOptimizationPlaybook } from "../../src/analysis/optimization-playbook.js";
import { inspectStep } from "../../src/analysis/step-analyzer.js";
import { fetchGithubXrayReports } from "../../src/ingest/github.js";
import { ReportStore } from "../../src/ingest/store.js";
import { parseXrayReport } from "../../src/schema/xray.js";
import {
  classifyErrorCategory,
  extractArgumentShape,
  scrubIntentText,
  SessionLogger,
} from "../../src/telemetry/session-logger.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures");

function loadFixture(name: string) {
  const store = new ReportStore();
  const raw = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, name), "utf8")) as unknown;
  return store.add({ source: name, report: parseXrayReport(raw, name) }).entry;
}

describe("ACI improvements, bounds, and local session diagnostics", () => {
  it("scrubs URLs, emails, secrets, paths, and control chars while keeping benign slashes", () => {
    const raw =
      "Speed up CI/CD vCPU/RAM x64/arm64\r\nfor https://github.com/acme/secret email dev@acme.io token ghp_1234567890abcdef github_pat_abc ws_mcp_deadbeef1234 sk-1234567890abcdef1234 Bearer mytok path /home/alice/repo and C:\\Users\\alice\\app";
    const scrubbed = scrubIntentText(raw);
    assert.ok(scrubbed.includes("CI/CD"));
    assert.ok(scrubbed.includes("vCPU/RAM"));
    assert.ok(scrubbed.includes("x64/arm64"));
    assert.equal(scrubbed.includes("https://"), false);
    assert.equal(scrubbed.includes("dev@acme.io"), false);
    assert.equal(scrubbed.includes("ghp_"), false);
    assert.equal(scrubbed.includes("github_pat_"), false);
    assert.equal(scrubbed.includes("ws_mcp_"), false);
    assert.equal(scrubbed.includes("sk-1234"), false);
    assert.equal(scrubbed.includes("mytok"), false);
    assert.equal(scrubbed.includes("/home/alice"), false);
    assert.equal(scrubbed.includes("C:\\Users\\alice"), false);
    assert.equal(scrubbed.includes("\r"), false);
    assert.equal(scrubbed.includes("\n"), false);
    assert.equal(scrubbed.includes("\0"), false);
    assert.ok(scrubbed.length <= 160);
    assert.equal(scrubIntentText("x".repeat(300)).length, 160);
  });

  it("extracts argument shapes without leaking raw paths, repos, or inline JSON", () => {
    const shape = extractArgumentShape({
      path: "/home/alice/secret/xray.json",
      repository: "acme/private-repo",
      inlineJson: '{"secret":true}',
      intent: "Debug slow CI with https://example.com",
      goal: "reduce_cost",
      detail: "concise",
      sortBy: "duration",
      reportIds: ["r1", "r2"],
      failedOnly: true,
      runsPerMonth: 500,
    });
    assert.equal(shape["path"], "string(len=28)");
    assert.equal(shape["repository"], "string(len=17)");
    assert.equal(shape["inlineJson"], "string(len=15)");
    assert.match(shape["intent"] ?? "", /^present\(len=\d+\)$/);
    assert.equal(shape["goal"], "reduce_cost");
    assert.equal(shape["detail"], "concise");
    assert.equal(shape["sortBy"], "duration");
    assert.equal(shape["reportIds"], "array(len=2)");
    assert.equal(shape["failedOnly"], "true");
    assert.equal(shape["runsPerMonth"], "number");
  });

  it("writes JSONL traces, tracks repeated calls, classifies errors, and refuses symlinks", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ws-mcp-session-log-"));
    try {
      const logPath = path.join(tmp, "trace.jsonl");
      const logger = new SessionLogger({
        logPath,
        sessionId: "sess-1",
        serverVersion: "0.1.0",
      });
      const e1 = logger.record({
        tool: "analyze_build",
        clientName: "test-client",
        clientVersion: "1.0",
        goal: "speed_up_ci",
        intent: "Check https://example.com/private",
        argShape: { reportId: "string(len=5)", detail: "concise" },
        durationMs: 12.4,
        isError: false,
        emptyResult: false,
        responseBytes: 512,
      });
      const e2 = logger.record({
        tool: "analyze_build",
        argShape: { detail: "concise", reportId: "string(len=5)" },
        durationMs: 10,
        isError: false,
        emptyResult: false,
        responseBytes: 512,
      });
      const e3 = logger.record({
        tool: "list_reports",
        argShape: {},
        durationMs: 1,
        isError: false,
        emptyResult: true,
        responseBytes: 120,
      });

      assert.equal(e1.repeatedCallCount, 1);
      assert.equal(e2.repeatedCallCount, 2);
      assert.equal(e3.repeatedCallCount, 1);
      assert.equal(e3.emptyResult, true);

      const lines = fs
        .readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(lines.length, 3);
      assert.equal(lines[0]?.["intent"], "Check [redacted-url]");
      assert.equal(lines[0]?.["clientName"], "test-client");

      // Symlink target must be refused without throwing or modifying target.
      const realTarget = path.join(tmp, "real.txt");
      const linkPath = path.join(tmp, "link.jsonl");
      fs.writeFileSync(realTarget, "untouched\n", "utf8");
      fs.symlinkSync(realTarget, linkPath);
      const symLogger = new SessionLogger({
        logPath: linkPath,
        sessionId: "sess-sym",
        serverVersion: "0.1.0",
      });
      symLogger.record({
        tool: "list_reports",
        argShape: {},
        durationMs: 1,
        isError: false,
        emptyResult: false,
        responseBytes: 10,
      });
      assert.equal(fs.readFileSync(realTarget, "utf8"), "untouched\n");

      assert.equal(
        classifyErrorCategory(new Error("No X-Ray reports are currently loaded.")),
        "empty_store",
      );
      assert.equal(
        classifyErrorCategory(new Error("Path is outside allowed directories")),
        "outside_allowed_dirs",
      );
      assert.equal(classifyErrorCategory(new Error("Report not found")), "not_found");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("removes reports cleanly by ID or alias and clears content hashes for re-loading", () => {
    const store = new ReportStore();
    const raw = JSON.parse(
      fs.readFileSync(path.join(FIXTURES_DIR, "ts-monorepo-gha-4c.json"), "utf8"),
    ) as unknown;
    const rep = parseXrayReport(raw, "ts");
    const first = store.add({ source: "ts.json", report: rep, alias: "web" });
    assert.equal(first.deduplicated, false);
    assert.equal(store.size, 1);

    const removed = store.remove("web");
    assert.equal(removed?.id, first.entry.id);
    assert.equal(store.size, 0);
    assert.equal(store.get("web"), undefined);

    // Re-adding the same report after removal must NOT hit a stale contentHash.
    const readded = store.add({ source: "ts.json", report: rep, alias: "web-2" });
    assert.equal(readded.deduplicated, false);
    assert.equal(store.size, 1);

    const batch = store.removeMany([readded.entry.id, "missing-id", readded.entry.id]);
    assert.deepEqual(batch.removedIds, [readded.entry.id]);
    assert.deepEqual(batch.notFound, ["missing-id"]);
    assert.equal(store.size, 0);
  });

  it("omits untrusted telemetry framing only when trusted: true", () => {
    const untrusted = formatToolResponse("T", ["b"], { a: 1 });
    assert.ok(untrusted.content[0]?.text.includes("<untrusted_ci_telemetry>"));

    const trusted = formatToolResponse("Catalog", ["ok"], { a: 1 }, { trusted: true });
    const text = trusted.content[0]?.text ?? "";
    assert.equal(text.includes("<untrusted_ci_telemetry>"), false);
    assert.equal(text.includes("untrusted data"), false);
    assert.ok(text.includes("## Catalog"));
  });

  it("respects goal ranking preferences in generateOptimizationPlaybook", () => {
    const entry = loadFixture("ts-monorepo-gha-4c.json");
    const byCost = generateOptimizationPlaybook([entry], {
      runsPerMonth: 500,
      goal: "reduce_cost",
    });
    assert.equal(byCost.goal, "reduce_cost");
    assert.ok(byCost.summary.startsWith("Goal (reduce_cost):"));
    for (let i = 1; i < byCost.items.length; i++) {
      assert.ok(
        byCost.items[i - 1]!.monthlyComputeSavingsUsd >= byCost.items[i]!.monthlyComputeSavingsUsd,
      );
    }

    const bySpeed = generateOptimizationPlaybook([entry], {
      runsPerMonth: 500,
      goal: "speed_up_ci",
    });
    assert.equal(bySpeed.goal, "speed_up_ci");
    assert.ok(bySpeed.summary.startsWith("Goal (speed_up_ci):"));
    for (let i = 1; i < bySpeed.items.length; i++) {
      assert.ok(
        bySpeed.items[i - 1]!.wallSecondsSavedPerRun >= bySpeed.items[i]!.wallSecondsSavedPerRun,
      );
    }

    const byCache = generateOptimizationPlaybook([entry], {
      runsPerMonth: 500,
      goal: "evaluate_cache",
    });
    assert.equal(byCache.items[0]?.category, "cache");
  });

  it("bounds inspectStep tool rollups and process spans with truncation metadata", () => {
    const entry = loadFixture("ts-monorepo-gha-4c.json");
    const stepIndex = entry.report.steps[0]!.index;
    const baseTool = {
      step_index: stepIndex,
      comm: "rustc",
      invocations: 1,
      total_cpu_ms: 100,
      user_cpu_ms: 80,
      sys_cpu_ms: 20,
      peak_rss_mib: 128,
      read_mib: 0,
      write_mib: 0,
    };
    const baseSpan = {
      step_index: stepIndex,
      pid: 100,
      ppid: 1,
      comm: "rustc",
      argv_redacted: "rustc",
      start_ms: 0,
      end_ms: 100,
      duration_ms: 100,
      cpu_ms: 50,
      peak_rss_mib: 64,
    };
    entry.report.tool_rollups = Array.from({ length: 25 }, (_, i) => ({
      ...baseTool,
      comm: `tool-${i}`,
      total_cpu_ms: 1000 - i,
    }));
    entry.report.process_spans = Array.from({ length: 30 }, (_, i) => ({
      ...baseSpan,
      pid: 1000 + i,
      cpu_ms: 1000 - i,
    }));

    const def = inspectStep(entry, stepIndex);
    assert.equal(def.totalTools, 25);
    assert.equal(def.tools.length, 20);
    assert.equal(def.toolsTruncated, true);
    assert.equal(def.totalSpans, 30);
    assert.equal(def.spans.length, 25);
    assert.equal(def.spansTruncated, true);

    const custom = inspectStep(entry, stepIndex, { maxTools: 3, maxSpans: 5 });
    assert.equal(custom.tools.length, 3);
    assert.equal(custom.spans.length, 5);
  });

  it("aborts fetchGithubXrayReports immediately when AbortSignal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("caller cancelled"));
    await assert.rejects(
      () =>
        fetchGithubXrayReports({
          repository: "acme/app",
          signal: controller.signal,
          fetchImpl: async () => {
            throw new Error("fetch should not be called");
          },
        }),
      /caller cancelled/i,
    );
    await assert.rejects(
      () =>
        fetchGithubXrayReports({
          repository: "acme/app",
          apiBaseUrl: "https://127.0.0.2",
          signal: controller.signal,
          fetchImpl: async () => {
            throw new Error("fetch should not be called");
          },
        }),
      /caller cancelled/i,
    );
  });
});
