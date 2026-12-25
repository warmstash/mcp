import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { analyzeBuild } from "./analysis/build-analyzer.js";
import { analyzeCacheOpportunity } from "./analysis/cache-advisor.js";
import { CPU_SKU_CATALOG } from "./analysis/cpu-skus.js";
import { analyzeFleet } from "./analysis/fleet-analyzer.js";
import { formatToolError, formatToolResponse } from "./analysis/format.js";
import { generateOptimizationPlaybook } from "./analysis/optimization-playbook.js";
import {
  detectProviderFromReport,
  PRICING_AS_OF,
  RUNNER_PROVIDER_CATALOG,
} from "./analysis/provider-catalog.js";
import { compareRunnerProviders } from "./analysis/provider-comparator.js";
import { compareRuns } from "./analysis/report-diff.js";
import { analyzeMachineSizing } from "./analysis/rightsizing-engine.js";
import { inspectStep, listAnalyzedSteps } from "./analysis/step-analyzer.js";
import { fetchGithubXrayReports, resolveDefaultCacheDir } from "./ingest/github.js";
import { loadReportFromInlineJson, loadReportsFromPath } from "./ingest/loader.js";
import { isReportFailed, ReportStore } from "./ingest/store.js";
import {
  BottleneckBadgeSchema,
  PhaseBucketSchema,
} from "./schema/xray.js";

export const SERVER_NAME = "warmstash-mcp";
export const SERVER_VERSION = "0.1.0";

export interface CreateServerOptions {
  store?: ReportStore;
  defaultCacheDir?: string;
  defaultApiBaseUrl?: string;
  allowedDirs?: string[];
}

export function createWarmstashMcpServer(options: CreateServerOptions = {}) {
  const store = options.store ?? new ReportStore();
  const defaultCacheDir = options.defaultCacheDir ?? resolveDefaultCacheDir();
  const defaultApiBaseUrl = options.defaultApiBaseUrl;
  const allowedDirs = options.allowedDirs ?? [process.cwd(), defaultCacheDir];

  const server = new McpServer(
    {
      name: SERVER_NAME,
      title: "WarmStash",
      version: SERVER_VERSION,
      description:
        "Local MCP server for WarmStash CI forensics, runner comparison, rightsizing, and cache ROI.",
      websiteUrl: "https://warmstash.com/mcp/",
      icons: [
        {
          src: "https://warmstash.com/logo/warmstash-mark.svg",
          mimeType: "image/svg+xml",
          theme: "light",
        },
        {
          src: "https://warmstash.com/logo/warmstash-mark-dark.svg",
          mimeType: "image/svg+xml",
          theme: "dark",
        },
      ],
    },
    {
      instructions:
        "WarmStash X-Ray MCP server for deep GitHub Actions build telemetry analysis, multi-provider runner comparison (GitHub-hosted, Blacksmith, Namespace, WarpBuild, Ubicloud, RunsOn, Depot, Tenki, Self-Hosted), step bottleneck forensics, Amdahl-bounded machine rightsizing, and honest cache/WarmStash ROI evaluation.",
    },
  );

  const summarizeEntry = (entry: ReturnType<ReportStore["list"]>[number]) => {
    const r = entry.report;
    const det = detectProviderFromReport(r, entry.enrichment);
    return {
      id: entry.id,
      alias: entry.alias ?? null,
      source: entry.source,
      repository: r.run_context.repository,
      workflow: r.run_context.workflow,
      jobName: r.run_context.job_name,
      runId: r.run_context.run_id,
      provider: det.provider,
      providerConfidence: det.confidence,
      cpuModel: r.hardware.cpu_model,
      cpuSkuKey: r.hardware.cpu_sku_key,
      logicalCpus: r.hardware.logical_cpus,
      memTotalMib: r.hardware.mem_total_mib,
      arch: r.hardware.arch,
      kernelRelease: r.hardware.kernel_release,
      jobDurationMs: r.run_context.job_duration_ms,
      stepCount: r.steps.length,
      sampleCount: r.samples.length,
      findingsCount: r.findings.length,
      failed: isReportFailed(r, entry.enrichment),
    };
  };

  // --- Tool 1: load_xray_reports ---
  server.registerTool(
    "load_xray_reports",
    {
      title: "Load X-Ray Reports",
      description:
        "Load one or more xray-report.json files, GitHub artifact .zip files, directories, or inline JSON payloads into the session store.",
      annotations: {
        title: "Load X-Ray Reports",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        path: z.string().optional().describe("Local file path (.json or .zip) or directory within allowed directories."),
        inlineJson: z.string().max(10 * 1024 * 1024).optional().describe("Raw xray-report.json string payload (max 10 MiB)."),
        alias: z.string().optional().describe("Optional short alias when loading a single report."),
      },
    },
    async ({ path: targetPath, inlineJson, alias }) => {
      try {
        if (!targetPath && !inlineJson) {
          throw new Error("Provide either 'path' or 'inlineJson'.");
        }
        const added: Array<{ id: string; alias: string | null; deduplicated: boolean; provider: string; source: string }> = [];
        const skipped: Array<{ source: string; reason: string }> = [];

        if (targetPath) {
          const result = loadReportsFromPath(targetPath, { allowedDirs });
          skipped.push(...result.skipped);
          for (const item of result.loaded) {
            const { entry, deduplicated } = store.add({
              source: item.source,
              report: item.report,
              alias: result.loaded.length === 1 ? alias : undefined,
            });
            added.push({
              id: entry.id,
              alias: entry.alias ?? null,
              deduplicated,
              provider: detectProviderFromReport(entry.report, entry.enrichment).provider,
              source: entry.source,
            });
          }
        }
        if (inlineJson !== undefined) {
          const item = loadReportFromInlineJson(inlineJson, alias ?? "inline");
          const { entry, deduplicated } = store.add({
            source: item.source,
            report: item.report,
            alias,
          });
          added.push({
            id: entry.id,
            alias: entry.alias ?? null,
            deduplicated,
            provider: detectProviderFromReport(entry.report, entry.enrichment).provider,
            source: entry.source,
          });
        }

        return formatToolResponse(
          "Loaded X-Ray Reports",
          [
            `Loaded ${added.length} report(s) (${skipped.length} skipped).`,
            `Total reports in store: ${store.size}.`,
          ],
          { loaded: added, skipped, totalInStore: store.size },
        );
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // --- Tool 2: fetch_github_xray_reports ---
  server.registerTool(
    "fetch_github_xray_reports",
    {
      title: "Fetch GitHub X-Ray Reports",
      description:
        "Download X-Ray report artifacts from GitHub Actions runs, enrich them with Jobs API runner labels/group/queue times, cache them locally, and load them into the store.",
      annotations: {
        title: "Fetch GitHub X-Ray Reports",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        repository: z.string().describe("GitHub repository in 'owner/repo' format."),
        workflow: z.string().optional().describe("Optional workflow name or path filter."),
        branch: z.string().optional().describe("Optional branch filter."),
        event: z.string().optional().describe("Optional event filter (e.g. push, pull_request)."),
        runId: z.number().int().positive().optional().describe("Fetch a specific workflow run ID."),
        maxRuns: z.number().int().min(1).max(50).optional().default(10).describe("Maximum recent completed runs to inspect."),
        artifactNamePattern: z.string().max(128).optional().describe("Case-insensitive wildcard/substring pattern ('*', '?', '|' branches) to match artifact names (default: 'xray')."),
        useCache: z.boolean().optional().default(true).describe("Reuse cached artifact downloads when present."),
      },
    },
    async (args) => {
      try {
        const res = await fetchGithubXrayReports({
          repository: args.repository,
          workflow: args.workflow,
          branch: args.branch,
          event: args.event,
          runId: args.runId,
          maxRuns: args.maxRuns,
          artifactNamePattern: args.artifactNamePattern,
          apiBaseUrl: defaultApiBaseUrl,
          cacheDir: defaultCacheDir,
          useCache: args.useCache,
        });
        const loadedSummaries = res.reports.map((item) => {
          const { entry, deduplicated } = store.add({
            source: item.source,
            report: item.report,
            enrichment: item.enrichment,
          });
          return {
            ...summarizeEntry(entry),
            fromCache: item.fromCache,
            deduplicated,
            queueDurationMs: item.enrichment.queueDurationMs ?? null,
          };
        });
        return formatToolResponse(
          `Fetched GitHub X-Ray Reports (${res.repository})`,
          [
            `Inspected ${res.runsInspected} run(s), downloaded ${res.artifactsDownloaded} artifact(s), ${res.cacheHits} cache hit(s).`,
            `Loaded ${loadedSummaries.length} report(s) into store (total: ${store.size}).`,
            ...res.warnings.slice(0, 5).map((w) => `Warning: ${w}`),
          ],
          {
            repository: res.repository,
            runsInspected: res.runsInspected,
            artifactsDownloaded: res.artifactsDownloaded,
            cacheHits: res.cacheHits,
            reports: loadedSummaries,
            warnings: res.warnings,
            totalInStore: store.size,
          },
        );
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // --- Tool 3: list_reports ---
  server.registerTool(
    "list_reports",
    {
      title: "List Loaded X-Ray Reports",
      description:
        "List and filter all X-Ray reports currently loaded in the MCP session store.",
      annotations: {
        title: "List Loaded X-Ray Reports",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        provider: z.string().optional(),
        repository: z.string().optional(),
        workflow: z.string().optional(),
        job: z.string().optional(),
        sku: z.string().optional(),
        failedOnly: z.boolean().optional(),
      },
    },
    async (filter) => {
      try {
        const list = store.list(filter).map(summarizeEntry);
        return formatToolResponse(
          "Loaded X-Ray Reports",
          [
            `Matched ${list.length} of ${store.size} loaded report(s).`,
            ...list.slice(0, 8).map(
              (r) =>
                `\`${r.id}\`: ${r.provider} · ${r.logicalCpus}c ${r.cpuSkuKey ?? r.cpuModel} · ${(r.jobDurationMs / 1000).toFixed(1)}s${r.failed ? " [FAILED]" : ""}`,
            ),
          ],
          { count: list.length, totalInStore: store.size, reports: list },
        );
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // --- Tool 4: analyze_build ---
  server.registerTool(
    "analyze_build",
    {
      title: "Analyze Build Metadata",
      description:
        "Perform an in-depth dissection of one X-Ray report: hardware & CPU SKU profile, runner provider identity, storage topology, vital signs, Amdahl ceiling, workspace forensics, failure autopsy, findings, and collector self-overhead.",
      annotations: {
        title: "Analyze Build Metadata",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        reportId: z.string().describe("Report ID or alias from list_reports."),
        customRatePerMin: z.number().nonnegative().optional().describe("Optional custom $/min rate override for cost estimate."),
      },
    },
    async ({ reportId, customRatePerMin }) => {
      try {
        const entry = store.require(reportId);
        const analysis = analyzeBuild(entry, customRatePerMin);
        return formatToolResponse(
          `Build Analysis · ${analysis.identity.jobName ?? analysis.reportId}`,
          analysis.highlights,
          analysis,
        );
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // --- Tool 5: analyze_steps ---
  server.registerTool(
    "analyze_steps",
    {
      title: "Analyze Build Steps",
      description:
        "Rank and filter steps in a build report, or pass stepQuery (index or name substring) for a full 1 Hz concurrency histogram, memory trajectory, tool rollups, process spans, and remediation advice.",
      annotations: {
        title: "Analyze Build Steps",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        reportId: z.string().describe("Report ID or alias."),
        stepQuery: z.string().optional().describe("Optional 0-based step index as string (e.g. '2') or case-insensitive step name substring for deep drill-down."),
        bucket: PhaseBucketSchema.optional(),
        badge: BottleneckBadgeSchema.optional(),
        namePattern: z.string().max(128).optional().describe("Case-insensitive wildcard/substring pattern ('*', '?', '|' branches)."),
        minDurationMs: z.number().nonnegative().optional(),
        includeSkipped: z.boolean().optional().default(false),
        sortBy: z
          .enum(["duration", "cpu", "ram", "ram_delta", "disk_write", "disk_space_delta", "net", "steal", "psi"])
          .optional()
          .default("duration"),
        limit: z.number().int().min(1).max(200).optional().default(50),
      },
    },
    async (args) => {
      try {
        const entry = store.require(args.reportId);
        if (args.stepQuery !== undefined) {
          const drilldown = inspectStep(entry, args.stepQuery);
          return formatToolResponse(
            `Step Deep Dive · ${drilldown.step.name}`,
            [
              `Duration: ${(drilldown.step.duration_ms / 1000).toFixed(1)}s · Badge: \`${drilldown.step.bottleneck_badge}\` · Avg ${drilldown.step.avg_active_cores}c (p95 ${drilldown.step.p95_active_cores}c).`,
              `Memory: ${drilldown.memoryTrajectory.startUsedMib} → ${drilldown.memoryTrajectory.peakUsedMib} MiB peak (min avail ${drilldown.memoryTrajectory.minAvailMib} MiB).`,
              ...drilldown.recommendations,
            ],
            drilldown,
          );
        }
        const list = listAnalyzedSteps(entry, args);
        return formatToolResponse(
          `Build Steps (${list.returnedSteps}/${list.totalSteps})`,
          list.topBottlenecks.length > 0 ? list.topBottlenecks : ["No matching steps found."],
          list,
        );
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // --- Tool 6: analyze_machine_sizing ---
  server.registerTool(
    "analyze_machine_sizing",
    {
      title: "Analyze Machine Sizing (Smaller / Larger Runner)",
      description:
        "Simulate downsizing or upsizing runner vCPU/RAM tiers using 1 Hz concurrency traces, Amdahl scaling bounds, and hard OOM/disk safety gates.",
      annotations: {
        title: "Analyze Machine Sizing (Smaller / Larger Runner)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        reportIds: z.array(z.string()).optional().describe("Report IDs to analyze (defaults to all loaded reports)."),
        targetProvider: z.string().optional().describe("Simulate sizes on a specific provider (defaults to current)."),
        runsPerMonth: z.number().int().min(1).optional().default(500),
        devHourlyRateUsd: z.number().nonnegative().optional().describe("Optional blended engineer hourly rate for TCO delta."),
        customRatePerMin: z.number().nonnegative().optional(),
      },
    },
    async (args) => {
      try {
        const reports = store.resolveMany(args.reportIds);
        const result = analyzeMachineSizing(reports, args);
        return formatToolResponse(
          `Machine Sizing Verdict · ${result.verdict}`,
          [
            result.verdictSummary,
            `Workload profile: ${Math.round(result.parallelizableWallFraction * 100)}% parallel · ${Math.round(result.singleCoreWallFraction * 100)}% single-core · ${Math.round(result.fixedNonCpuWallFraction * 100)}% fixed/I/O.`,
            `Safety floor: >= ${result.requiredRamMib} MiB RAM (peak ${result.peakMemObservedMib} MiB, swap ${result.peakSwapObservedMib} MiB).`,
          ],
          result,
        );
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // --- Tool 7: compare_runner_providers ---
  server.registerTool(
    "compare_runner_providers",
    {
      title: "Compare GitHub Runner Providers",
      description:
        "Empirically compare loaded runs across providers/SKUs and/or project what-if cost & latency across GitHub-hosted, Blacksmith, Namespace, WarpBuild, Ubicloud, RunsOn, Depot, Tenki, plus staying on GitHub-hosted with WarmStash Cache. Generates a matrix bake-off YAML workflow.",
      annotations: {
        title: "Compare GitHub Runner Providers",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        reportIds: z.array(z.string()).optional().describe("Report IDs to compare (defaults to all loaded reports)."),
        providers: z.array(z.string()).optional().describe("Optional subset of provider IDs to model."),
        runsPerMonth: z.number().int().min(1).optional().default(500),
        targetVcpus: z.number().int().min(1).max(64).optional(),
        devHourlyRateUsd: z.number().nonnegative().optional(),
        customRatesPerMin: z
          .array(
            z.object({
              provider: z.string().describe("Runner provider ID (e.g. github-hosted, blacksmith, namespace)."),
              ratePerMin: z.number().nonnegative().describe("Negotiated USD per-minute rate."),
            }),
          )
          .optional()
          .describe("Optional negotiated per-provider $/min rate overrides."),
        includeBenchmarkWorkflow: z.boolean().optional().default(true),
      },
    },
    async (args) => {
      try {
        const reports = store.resolveMany(args.reportIds);
        const customRatesMap = args.customRatesPerMin
          ? Object.fromEntries(args.customRatesPerMin.map((item) => [item.provider, item.ratePerMin]))
          : undefined;
        const result = compareRunnerProviders(reports, {
          ...args,
          customRatesPerMin: customRatesMap,
        });
        return formatToolResponse(
          `Runner Provider Comparison (${result.mode})`,
          [result.summary, result.recommendation],
          result,
        );
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // --- Tool 8: compare_runs ---
  server.registerTool(
    "compare_runs",
    {
      title: "Compare Runs (SKU-Normalized Diff)",
      description:
        "Compare two individual reports or two cohorts (base vs head) with CPU SKU normalization, runner provider mismatch checks, root-cause attribution, step deltas, tool deltas, and finding changes.",
      annotations: {
        title: "Compare Runs (SKU-Normalized Diff)",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        baseIds: z.array(z.string()).min(1).describe("Baseline report ID(s)."),
        headIds: z.array(z.string()).min(1).describe("Head/candidate report ID(s)."),
      },
    },
    async ({ baseIds, headIds }) => {
      try {
        const baseReports = store.resolveMany(baseIds);
        const headReports = store.resolveMany(headIds);
        const diff = compareRuns(baseReports, headReports);
        return formatToolResponse(
          `Run Comparison (${diff.mode})`,
          [
            diff.summary,
            `Attribution: SKU shift ${(diff.attribution.hardwareSkuShiftEstMs / 1000).toFixed(1)}s · OS setup ${(diff.attribution.osToolchainDeltaMs / 1000).toFixed(1)}s · Cache ${(diff.attribution.cacheLifecycleDeltaMs / 1000).toFixed(1)}s · Core work ${(diff.attribution.coreWorkDeltaMs / 1000).toFixed(1)}s.`,
          ],
          diff,
        );
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // --- Tool 9: analyze_fleet ---
  server.registerTool(
    "analyze_fleet",
    {
      title: "Analyze Runner Fleet & Hardware Lottery",
      description:
        "Aggregate multiple X-Ray reports to quantify CPU SKU lottery variance, provider/kernel/storage distributions, steal/OOM/failure rates, and chronic bottleneck steps.",
      annotations: {
        title: "Analyze Runner Fleet & Hardware Lottery",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        reportIds: z.array(z.string()).optional(),
      },
    },
    async ({ reportIds }) => {
      try {
        const reports = store.resolveMany(reportIds);
        const fleet = analyzeFleet(reports);
        return formatToolResponse(
          `Fleet Analysis (${fleet.reportCount} runs)`,
          [
            fleet.summary,
            `Total analyzed wall time: ${fleet.totalWallMinutes} min (~$${fleet.estimatedTotalCostUsd.toFixed(2)} est. compute).`,
          ],
          fleet,
        );
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // --- Tool 10: analyze_cache_opportunity ---
  server.registerTool(
    "analyze_cache_opportunity",
    {
      title: "Analyze Cache Forensics & WarmStash ROI",
      description:
        "Honestly evaluate cache bottlenecks (restore/save overhead, uncached tool dirs, mtime resets, disk unpack tax, 10 GB repo cap), compute Amdahl-bounded savings and WarmStash tier ROI, and emit ready-to-paste migration YAML & CLI commands.",
      annotations: {
        title: "Analyze Cache Forensics & WarmStash ROI",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        reportIds: z.array(z.string()).optional(),
        runsPerMonth: z.number().int().min(1).optional().default(500),
        devHourlyRateUsd: z.number().nonnegative().optional(),
        customRatePerMin: z.number().nonnegative().optional(),
        activeBranches: z.number().int().min(1).optional().default(4),
      },
    },
    async (args) => {
      try {
        const reports = store.resolveMany(args.reportIds);
        const advice = analyzeCacheOpportunity(reports, args);
        return formatToolResponse(
          `Cache Opportunity · ${advice.verdict}`,
          [
            advice.verdictSummary,
            `Ecosystems: ${advice.detectedEcosystems.join(", ") || "unknown"} · Current cache: ${advice.currentCacheSolution}.`,
            `Recommended tier: ${advice.recommendedWarmstashTier.name} ($${advice.recommendedWarmstashTier.monthlyPriceUsd}/mo, net ROI ~$${advice.netMonthlyRoiUsd.toFixed(2)}/mo).`,
          ],
          advice,
        );
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // --- Tool 11: generate_optimization_playbook ---
  server.registerTool(
    "generate_optimization_playbook",
    {
      title: "Generate Ranked Optimization Playbook",
      description:
        "Synthesize build telemetry, sizing simulations, provider comparisons, and cache forensics into a single deduplicated, impact-ranked optimization plan.",
      annotations: {
        title: "Generate Ranked Optimization Playbook",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        reportIds: z.array(z.string()).optional(),
        runsPerMonth: z.number().int().min(1).optional().default(500),
        devHourlyRateUsd: z.number().nonnegative().optional(),
        customRatePerMin: z.number().nonnegative().optional(),
      },
    },
    async (args) => {
      try {
        const reports = store.resolveMany(args.reportIds);
        const playbook = generateOptimizationPlaybook(reports, args);
        return formatToolResponse(
          "Optimization Playbook",
          [
            playbook.summary,
            ...playbook.items.slice(0, 5).map(
              (it) =>
                `#${it.rank} [${it.category}] ${it.title} — ${it.wallSecondsSavedPerRun}s/run, ~$${it.monthlyComputeSavingsUsd.toFixed(2)}/mo compute (${it.effort} effort)`,
            ),
          ],
          playbook,
        );
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // --- Tool 12: get_runner_catalog ---
  server.registerTool(
    "get_runner_catalog",
    {
      title: "Get Runner Provider & CPU SKU Catalog",
      description:
        "Inspect the embedded catalog of GitHub Actions runner providers, pricing tiers, billing granularities, and relative CPU SKU profiles.",
      annotations: {
        title: "Get Runner Provider & CPU SKU Catalog",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        provider: z.string().optional(),
        includeDeprecated: z.boolean().optional().default(false),
        includeSkus: z.boolean().optional().default(true),
      },
    },
    async ({ provider, includeDeprecated, includeSkus }) => {
      try {
        const providers = RUNNER_PROVIDER_CATALOG.filter((p) => {
          if (!includeDeprecated && p.status === "deprecated") return false;
          if (provider && p.id !== provider) return false;
          return true;
        });
        const payload = {
          pricingAsOf: PRICING_AS_OF,
          providers,
          ...(includeSkus ? { cpuSkus: CPU_SKU_CATALOG } : {}),
        };
        return formatToolResponse(
          "Runner Provider & SKU Catalog",
          [
            `Returned ${providers.length} provider(s) (pricing snapshot ${PRICING_AS_OF})${includeSkus ? ` and ${CPU_SKU_CATALOG.length} CPU SKU profile(s)` : ""}.`,
          ],
          payload,
        );
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // --- Resources ---
  server.registerResource(
    "loaded-reports",
    "xray://reports",
    {
      title: "Loaded X-Ray Reports",
      description: "JSON index of all X-Ray reports loaded in the current session.",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(store.list().map(summarizeEntry), null, 2),
        },
      ],
    }),
  );

  server.registerResource(
    "single-report",
    new ResourceTemplate("xray://report/{reportId}", {
      list: async () => ({
        resources: store.list().map((entry) => ({
          uri: `xray://report/${encodeURIComponent(entry.id)}`,
          name: entry.id,
          description: entry.report.run_context.job_name ?? entry.source,
          mimeType: "application/json",
        })),
      }),
    }),
    {
      title: "X-Ray Report Payload",
      description: "Full canonical xray-report.json payload for a loaded report ID or alias.",
      mimeType: "application/json",
    },
    async (uri, { reportId }) => {
      const id = decodeURIComponent(String(reportId));
      const entry = store.require(id);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(entry.report, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    "provider-catalog",
    "xray://catalog/providers",
    {
      title: "Runner Provider Catalog",
      description: "Embedded catalog of GitHub Actions runner providers, tiers, and pricing.",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify({ pricingAsOf: PRICING_AS_OF, providers: RUNNER_PROVIDER_CATALOG }, null, 2),
        },
      ],
    }),
  );

  server.registerResource(
    "sku-catalog",
    "xray://catalog/skus",
    {
      title: "CPU SKU Catalog",
      description: "Embedded catalog of CI runner CPU SKUs and relative single/multi-thread indices.",
      mimeType: "application/json",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify({ skus: CPU_SKU_CATALOG }, null, 2),
        },
      ],
    }),
  );

  // --- Prompts ---
  server.registerPrompt(
    "ci-deep-dive",
    {
      title: "CI Build Deep Dive",
      description: "Walk through a full metadata, step bottleneck, and optimization audit for an X-Ray report.",
      argsSchema: {
        reportId: z.string().describe("ID or alias of the loaded X-Ray report."),
      },
    },
    async ({ reportId }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Run a thorough CI build deep dive on X-Ray report "${reportId}". Use analyze_build, analyze_steps (sorted by duration and drilled into the top 2 slowest steps), analyze_machine_sizing, analyze_cache_opportunity, and generate_optimization_playbook. Summarize the root bottlenecks honestly, quantify Amdahl ceilings, and present a prioritized action table.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "runner-provider-bakeoff",
    {
      title: "Runner Provider Bake-Off",
      description: "Compare GitHub-hosted vs third-party runner providers and keeping GitHub + WarmStash Cache.",
      argsSchema: {
        runsPerMonth: z.string().optional().describe("Monthly run volume (default 500)."),
      },
    },
    async ({ runsPerMonth }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Compare GitHub runner providers for the loaded X-Ray reports assuming ${runsPerMonth || "500"} runs/month. Call compare_runner_providers and analyze_fleet. Highlight empirical vs modeled numbers clearly, compare total monthly spend (including staying on GitHub-hosted + warmstash/cache@v1), note security/OIDC migration trade-offs, and provide the ready-to-paste matrix bake-off YAML workflow.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "rightsize-ci-runners",
    {
      title: "Right-Size CI Runners",
      description: "Determine whether moving to a smaller or larger runner improves cost and latency safely.",
      argsSchema: {
        reportId: z.string().describe("Report ID or alias to size."),
        runsPerMonth: z.string().optional().describe("Monthly run volume (default 500)."),
      },
    },
    async ({ reportId, runsPerMonth }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Analyze whether report "${reportId}" should move to a smaller or larger runner at ${runsPerMonth || "500"} runs/month. Call analyze_machine_sizing and analyze_steps on any CPU-saturated or memory-pressured steps. Explicitly verify RAM/swap OOM safety gates and explain why single-core or I/O-bound steps do not scale with extra cores.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "cache-roi-audit",
    {
      title: "Cache Forensics & WarmStash ROI Audit",
      description: "Audit cache restore/save overhead, uncached outputs, mtime resets, and 10 GB cap risk.",
      argsSchema: {
        runsPerMonth: z.string().optional().describe("Monthly run volume (default 500)."),
      },
    },
    async ({ runsPerMonth }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Audit caching effectiveness across the loaded X-Ray reports assuming ${runsPerMonth || "500"} runs/month. Call analyze_cache_opportunity. Be strictly honest about Amdahl ceilings (tell me if caching will NOT help much). When cache upside is real, include the WarmStash tier ROI calculation, drop-in YAML snippet, and \`npx @warmstash/init --benchmark-pr --wait\` validation steps.`,
          },
        },
      ],
    }),
  );

  return { server, store };
}

export const createXrayMcpServer = createWarmstashMcpServer;
