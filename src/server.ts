import { randomUUID } from "node:crypto";
import { completable } from "@modelcontextprotocol/sdk/server/completable.js";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type {
  CallToolResult,
  ServerNotification,
  ServerRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { analyzeBuild, type BuildAnalysis } from "./analysis/build-analyzer.js";
import {
  analyzeCacheOpportunity,
  type CacheOpportunityAnalysis,
} from "./analysis/cache-advisor.js";
import { CPU_SKU_CATALOG } from "./analysis/cpu-skus.js";
import { analyzeFleet, type FleetAnalysis } from "./analysis/fleet-analyzer.js";
import { formatToolError, formatToolResponse } from "./analysis/format.js";
import { generateOptimizationPlaybook } from "./analysis/optimization-playbook.js";
import {
  CATALOG_PROVIDER_IDS,
  detectProviderFromReport,
  PRICING_AS_OF,
  RUNNER_PROVIDER_CATALOG,
  type RunnerProviderSpec,
} from "./analysis/provider-catalog.js";
import {
  compareRunnerProviders,
  type ProviderComparisonResult,
} from "./analysis/provider-comparator.js";
import { compareRuns } from "./analysis/report-diff.js";
import {
  analyzeMachineSizing,
  type CandidateTierProjection,
  type SizingAnalysis,
} from "./analysis/rightsizing-engine.js";
import { inspectStep, listAnalyzedSteps } from "./analysis/step-analyzer.js";
import { fetchGithubXrayReports, resolveDefaultCacheDir } from "./ingest/github.js";
import { loadReportFromInlineJson, loadReportsFromPath } from "./ingest/loader.js";
import { isReportFailed, ReportStore } from "./ingest/store.js";
import { fetchWarmstashCloudReports } from "./ingest/warmstash-cloud.js";
import {
  AnalyzeBuildOutputSchema,
  AnalyzeCacheOpportunityOutputSchema,
  AnalyzeFleetOutputSchema,
  AnalyzeMachineSizingOutputSchema,
  AnalyzeStepsOutputSchema,
  ClearReportsOutputSchema,
  CompareRunnerProvidersOutputSchema,
  CompareRunsOutputSchema,
  FetchGithubXrayReportsOutputSchema,
  FetchWarmstashCloudReportsOutputSchema,
  GenerateOptimizationPlaybookOutputSchema,
  GetRunnerCatalogOutputSchema,
  ListReportsOutputSchema,
  LoadXrayReportsOutputSchema,
} from "./schema/outputs.js";
import {
  BottleneckBadgeSchema,
  PhaseBucketSchema,
  type LoadedReport,
} from "./schema/xray.js";
import {
  AgentIntentSchema,
  AnalysisGoalSchema,
  classifyErrorCategory,
  extractArgumentShape,
  SessionLogger,
  type AnalysisGoal,
} from "./telemetry/session-logger.js";

export const SERVER_NAME = "warmstash-mcp";
export const SERVER_VERSION = "0.3.1";

const CatalogProviderIdSchema = z.enum(CATALOG_PROVIDER_IDS);
const DetailLevelSchema = z
  .enum(["concise", "detailed"])
  .optional()
  .default("concise")
  .describe("Verbosity: 'concise' (default) or 'detailed'.");

type DetailLevel = "concise" | "detailed";
type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

const SERVER_INSTRUCTIONS = [
  "WarmStash X-Ray MCP server for GitHub Actions build telemetry analysis, runner comparison, rightsizing, and cache ROI.",
  "Workflow:",
  "1. Check loaded data with `list_reports`, or ingest via `fetch_warmstash_cloud_reports` (recommended: 90-day org history directly from app.warmstash.com with zero GitHub Artifacts; run `npx @warmstash/mcp login` first), `fetch_github_xray_reports` (artifact fallback for repository: 'owner/repo'), or `load_xray_reports` (local .json/.zip/dir or inlineJson).",
  "2. Triage with `analyze_fleet` (multi-run) or `analyze_build` (single run), then `analyze_steps` (list/rank first, then pass `stepQuery` for 1 Hz drill-down).",
  "3. Evaluate decisions with `analyze_machine_sizing`, `compare_runner_providers`, `compare_runs`, `analyze_cache_opportunity`, and `generate_optimization_playbook`. Call `clear_reports` when switching repositories.",
  "Guardrails: Separate empirical measurements from modeled what-if projections. Honor Amdahl ceilings and hard RAM/disk OOM safety gates: never recommend adding vCPUs for single-core or I/O-bound steps, never recommend downsizing into an OOM tier, and say honestly when caching will not meaningfully help.",
].join("\n");

export interface CreateServerOptions {
  store?: ReportStore;
  defaultCacheDir?: string;
  defaultApiBaseUrl?: string;
  defaultCloudBaseUrl?: string;
  defaultCloudToken?: string;
  allowedDirs?: string[];
  sessionLogPath?: string;
  sessionId?: string;
  maxToolInputElements?: number;
}

function projectBuildAnalysis(analysis: BuildAnalysis, detail: DetailLevel) {
  const {
    placement,
    cgroup,
    networkHealth,
    linkerSummary,
    toolTraces,
    failureAutopsy,
    ...core
  } = analysis;
  const optionalSections = {
    ...(placement !== null ? { placement } : {}),
    ...(cgroup !== null ? { cgroup } : {}),
    ...(networkHealth !== null ? { networkHealth } : {}),
    ...(linkerSummary !== null ? { linkerSummary } : {}),
    ...(toolTraces !== null ? { toolTraces } : {}),
    ...(failureAutopsy !== null ? { failureAutopsy } : {}),
  };

  if (detail === "detailed") {
    return {
      ...core,
      ...optionalSections,
      detail: "detailed" as const,
      totalFindings: analysis.findings.length,
    };
  }
  const compactSkuProfile = analysis.hardware.skuProfile
    ? {
        skuKey: analysis.hardware.skuProfile.skuKey,
        label: analysis.hardware.skuProfile.label,
        tier: analysis.hardware.skuProfile.tier,
        singleThreadIndex: analysis.hardware.skuProfile.singleThreadIndex,
        multiThreadIndex: analysis.hardware.skuProfile.multiThreadIndex,
      }
    : null;
  return {
    detail: "concise" as const,
    reportId: analysis.reportId,
    ...(analysis.alias !== undefined ? { alias: analysis.alias } : {}),
    source: analysis.source,
    identity: analysis.identity,
    ...optionalSections,
    provider: analysis.provider,
    hardware: {
      ...analysis.hardware,
      skuProfile: compactSkuProfile,
    },
    storage: {
      workspaceMountPath: analysis.storage.workspaceMountPath,
      crossDeviceWorkspaceTmp: analysis.storage.crossDeviceWorkspaceTmp,
      hasUnusedEphemeralNvme: analysis.storage.hasUnusedEphemeralNvme,
      minRootAvailMib: analysis.storage.minRootAvailMib,
      mountCount: analysis.storage.mounts.length,
    },
    vitalSigns: analysis.vitalSigns,
    amdahl: {
      ...analysis.amdahl,
      buckets: analysis.amdahl.buckets.slice(0, 6),
    },
    forensics: analysis.forensics,
    totalFindings: analysis.findings.length,
    findings: analysis.findings.slice(0, 10),
    highlights: analysis.highlights,
  };
}

function selectKeySizingCandidates(
  candidates: CandidateTierProjection[],
  currentVcpus: number,
  recommendedTierId: string | undefined,
): CandidateTierProjection[] {
  if (candidates.length <= 6) return candidates;
  const keep = new Set<string>();
  for (const c of candidates) {
    if (c.isCurrentSize || (recommendedTierId && c.tierId === recommendedTierId)) {
      keep.add(c.tierId);
    }
  }
  const smaller = [...candidates]
    .filter((c) => c.vcpus < currentVcpus && !keep.has(c.tierId))
    .sort((a, b) => b.vcpus - a.vcpus || b.ramGib - a.ramGib);
  const larger = [...candidates]
    .filter((c) => c.vcpus > currentVcpus && !keep.has(c.tierId))
    .sort((a, b) => a.vcpus - b.vcpus || a.ramGib - b.ramGib);
  const sameSize = candidates.filter((c) => c.vcpus === currentVcpus && !keep.has(c.tierId));

  const interleaved: CandidateTierProjection[] = [];
  const maxLen = Math.max(smaller.length, larger.length, sameSize.length);
  for (let i = 0; i < maxLen; i++) {
    if (smaller[i]) interleaved.push(smaller[i]!);
    if (larger[i]) interleaved.push(larger[i]!);
    if (sameSize[i]) interleaved.push(sameSize[i]!);
  }
  for (const c of interleaved) {
    if (keep.size >= 6) break;
    keep.add(c.tierId);
  }
  return candidates.filter((c) => keep.has(c.tierId)).slice(0, 6);
}

function projectSizingAnalysis(result: SizingAnalysis, detail: DetailLevel) {
  const { recommendedTier, ...rest } = result;
  const optionalRecommended = recommendedTier !== null ? { recommendedTier } : {};
  if (detail === "detailed") {
    return {
      ...rest,
      ...optionalRecommended,
      detail: "detailed" as const,
      totalCandidates: result.candidates.length,
      totalStepImpacts: result.stepImpacts.length,
    };
  }
  return {
    ...rest,
    ...optionalRecommended,
    detail: "concise" as const,
    totalCandidates: result.candidates.length,
    candidates: selectKeySizingCandidates(
      result.candidates,
      result.currentVcpus,
      recommendedTier?.tierId,
    ),
    totalStepImpacts: result.stepImpacts.length,
    stepImpacts: result.stepImpacts.slice(0, 6),
    assumptions: result.assumptions.slice(0, 2),
  };
}

function projectProviderComparison(result: ProviderComparisonResult, detail: DetailLevel) {
  if (detail === "detailed") {
    return {
      ...result,
      detail: "detailed" as const,
      ...(result.benchmarkWorkflowYaml
        ? { benchmarkWorkflowYaml: result.benchmarkWorkflowYaml }
        : {}),
    };
  }
  const empiricalGroups = result.empiricalGroups.map((g) => ({
    provider: g.provider,
    cpuSkuKey: g.cpuSkuKey,
    vcpus: g.vcpus,
    arch: g.arch,
    runCount: g.runCount,
    p50WallMs: g.wallMs.p50,
    p90WallMs: g.wallMs.p90,
    cvPct: g.wallMs.cvPct,
    costPerRunUsd: g.costPerRunUsd,
    monthlyComputeUsd: g.monthlyComputeUsd,
    speedupVsBaseline: g.speedupVsBaseline,
    perfPerDollarVsBaseline: g.perfPerDollarVsBaseline,
  }));
  const stepComparison = result.stepComparison.slice(0, 5).map((s) => ({
    stepName: s.stepName,
    fastestProvider: s.fastestProvider,
    fastestMs: s.fastestMs,
    slowestProvider: s.slowestProvider,
    slowestMs: s.slowestMs,
    deltaMs: s.deltaMs,
    deltaPct: s.deltaPct,
  }));
  const modeledProjections = result.modeledProjections.map((p) => ({
    provider: p.provider,
    providerName: p.providerName,
    tierLabel: p.tierLabel,
    vcpus: p.vcpus,
    ramGib: p.ramGib,
    expectedWallMs: p.projectedWallMs.expected,
    deltaPctVsCurrent: p.deltaPctVsCurrent,
    totalMonthlyUsd: p.totalMonthlyUsd,
    monthlyDeltaVsCurrentUsd: p.monthlyDeltaVsCurrentUsd,
    ...(p.isHybridStayOnGithub ? { isHybridStayOnGithub: true } : {}),
  }));
  return {
    detail: "concise" as const,
    mode: result.mode,
    runsPerMonth: result.runsPerMonth,
    baselineProvider: result.baselineProvider,
    baselineWallMs: result.baselineWallMs,
    baselineMonthlyCostUsd: result.baselineMonthlyCostUsd,
    empiricalGroups,
    stepComparison,
    modeledProjections,
    summary: result.summary,
    recommendation: result.recommendation,
    assumptions: result.assumptions.slice(0, 2),
    ...(result.benchmarkWorkflowYaml
      ? { benchmarkWorkflowYaml: result.benchmarkWorkflowYaml }
      : {}),
  };
}

function stripUnknownOnlyMix<T extends { key: string }>(items: T[]): T[] {
  if (items.length === 1 && items[0]?.key === "unknown") {
    return [];
  }
  return items;
}

function projectFleetAnalysis(fleet: FleetAnalysis, detail: DetailLevel) {
  if (detail === "detailed") {
    return {
      ...fleet,
      detail: "detailed" as const,
    };
  }
  return {
    ...fleet,
    detail: "concise" as const,
    cloudProviderMix: stripUnknownOnlyMix(fleet.cloudProviderMix),
    regionMix: stripUnknownOnlyMix(fleet.regionMix),
    zoneMix: stripUnknownOnlyMix(fleet.zoneMix),
    cfColoMix: stripUnknownOnlyMix(fleet.cfColoMix),
    chronicBottlenecks: fleet.chronicBottlenecks.slice(0, 8),
    recurringFindings: fleet.recurringFindings.slice(0, 10),
  };
}

function projectCacheAnalysis(advice: CacheOpportunityAnalysis, detail: DetailLevel) {
  if (detail === "detailed") {
    return {
      ...advice,
      detail: "detailed" as const,
    };
  }
  const suppressSnippet =
    advice.verdict === "LOW_CACHE_IMPACT_FIX_OTHER_FIRST" ||
    advice.verdict === "ALREADY_OPTIMIZED_WITH_WARMSTASH";
  return {
    ...advice,
    detail: "concise" as const,
    migrationKit: suppressSnippet
      ? { yamlSnippet: "", cliCommands: [], links: advice.migrationKit.links }
      : advice.migrationKit,
  };
}

function projectCatalogProviders(
  providers: RunnerProviderSpec[],
  options: { detail: DetailLevel; singleProvider: boolean },
) {
  if (options.detail === "detailed" || options.singleProvider) {
    return providers;
  }
  return providers.map((p) => {
    const rates = p.tiers.map((t) => t.ratePerMinUsd);
    const vcpus = p.tiers.map((t) => t.vcpus);
    return {
      id: p.id,
      name: p.name,
      status: p.status,
      hostingModel: p.hostingModel,
      billingGranularity: p.billingGranularity,
      pricingAsOf: p.pricingAsOf,
      hasNativeCache: p.hasNativeCache,
      tierCount: p.tiers.length,
      minVcpus: vcpus.length > 0 ? Math.min(...vcpus) : 0,
      maxVcpus: vcpus.length > 0 ? Math.max(...vcpus) : 0,
      minRatePerMinUsd: rates.length > 0 ? Math.min(...rates) : 0,
      maxRatePerMinUsd: rates.length > 0 ? Math.max(...rates) : 0,
    };
  });
}

function isEmptyToolResult(toolName: string, result: CallToolResult): boolean {
  if (result.isError || !result.structuredContent) return false;
  const sc = result.structuredContent;
  switch (toolName) {
    case "list_reports":
      return sc["count"] === 0;
    case "analyze_steps":
      return sc["mode"] === "list" && sc["returnedSteps"] === 0;
    case "get_runner_catalog":
      return Array.isArray(sc["providers"]) && sc["providers"].length === 0;
    case "load_xray_reports":
      return Array.isArray(sc["loaded"]) && sc["loaded"].length === 0;
    case "fetch_github_xray_reports":
    case "fetch_warmstash_cloud_reports":
      return Array.isArray(sc["reports"]) && sc["reports"].length === 0;
    case "clear_reports":
      return sc["removedCount"] === 0;
    default:
      return false;
  }
}

export function createWarmstashMcpServer(options: CreateServerOptions = {}) {
  const store = options.store ?? new ReportStore();
  const defaultCacheDir = options.defaultCacheDir ?? resolveDefaultCacheDir();
  const defaultApiBaseUrl = options.defaultApiBaseUrl;
  const defaultCloudBaseUrl = options.defaultCloudBaseUrl;
  const defaultCloudToken = options.defaultCloudToken;
  const allowedDirs = options.allowedDirs ?? [process.cwd(), defaultCacheDir];
  const sessionLogger = options.sessionLogPath
    ? new SessionLogger({
        logPath: options.sessionLogPath,
        sessionId: options.sessionId ?? randomUUID(),
        serverVersion: SERVER_VERSION,
      })
    : null;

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
      instructions: SERVER_INSTRUCTIONS,
      capabilities: {
        logging: {},
      },
      maxToolInputElements: options.maxToolInputElements ?? 1000,
    },
  );

  const safeLog = (
    level: "debug" | "info" | "warning" | "error",
    logger: string,
    data: unknown,
  ): void => {
    if (!server.isConnected()) return;
    void server.sendLoggingMessage({ level, logger, data }).catch(() => {});
  };

  const notifyResourcesChanged = (): void => {
    try {
      server.sendResourceListChanged();
    } catch {
      // Ignore notification errors when transport is closing.
    }
  };

  const completeReportId = (value: string): string[] => {
    const needle = value.trim().toLowerCase();
    const candidates = new Set<string>();
    for (const entry of store.list()) {
      candidates.add(entry.id);
      if (entry.alias) candidates.add(entry.alias);
    }
    const matched = Array.from(candidates).filter(
      (id) => !needle || id.toLowerCase().includes(needle),
    );
    matched.sort((a, b) => {
      const aPrefix = a.toLowerCase().startsWith(needle);
      const bPrefix = b.toLowerCase().startsWith(needle);
      if (aPrefix !== bPrefix) return aPrefix ? -1 : 1;
      return a.localeCompare(b);
    });
    return matched.slice(0, 20);
  };

  const requireLoadedReports = (reportIds?: string[]): LoadedReport[] => {
    if (store.size === 0) {
      throw new Error(
        "No X-Ray reports are currently loaded in the session store. Call fetch_warmstash_cloud_reports (after 'npx @warmstash/mcp login'), fetch_github_xray_reports (repository: 'owner/repo'), or load_xray_reports (local .json/.zip/directory path or inlineJson) first.",
      );
    }
    return store.resolveMany(reportIds);
  };

  const wrapToolHandler = <TArgs extends Record<string, unknown>>(
    toolName: string,
    fn: (args: TArgs, extra: ToolExtra) => Promise<CallToolResult>,
  ) => {
    return async (args: TArgs, extra: ToolExtra): Promise<CallToolResult> => {
      const t0 = Date.now();
      let result: CallToolResult;
      let errorCategory: string | null = null;
      try {
        result = await fn(args, extra);
      } catch (err) {
        errorCategory = classifyErrorCategory(err);
        result = formatToolError(err);
      }
      if (sessionLogger) {
        const clientInfo = server.server.getClientVersion();
        const goal = typeof args["goal"] === "string" ? (args["goal"] as AnalysisGoal) : null;
        const intent = typeof args["intent"] === "string" ? args["intent"] : null;
        const responseBytes = Buffer.byteLength(JSON.stringify(result), "utf8");
        sessionLogger.record({
          tool: toolName,
          clientName: clientInfo?.name ?? null,
          clientVersion: clientInfo?.version ?? null,
          goal,
          intent,
          argShape: extractArgumentShape(args),
          durationMs: Date.now() - t0,
          isError: Boolean(result.isError),
          errorCategory,
          emptyResult: isEmptyToolResult(toolName, result),
          responseBytes,
        });
      }
      return result;
    };
  };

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
      outputSchema: LoadXrayReportsOutputSchema,
    },
    wrapToolHandler("load_xray_reports", async ({ path: targetPath, inlineJson, alias }) => {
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

      if (added.some((a) => !a.deduplicated)) {
        notifyResourcesChanged();
      }
      safeLog(
        skipped.length > 0 ? "warning" : "info",
        "warmstash.ingest",
        `Loaded ${added.length} report(s), skipped ${skipped.length} (total in store: ${store.size}).`,
      );

      return formatToolResponse(
        "Loaded X-Ray Reports",
        [
          `Loaded ${added.length} report(s) (${skipped.length} skipped).`,
          `Total reports in store: ${store.size}.`,
        ],
        { loaded: added, skipped, totalInStore: store.size },
      );
    }),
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
      outputSchema: FetchGithubXrayReportsOutputSchema,
    },
    wrapToolHandler("fetch_github_xray_reports", async (args, extra) => {
      const progressToken = extra._meta?.progressToken;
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
        signal: extra.signal,
        onProgress:
          progressToken !== undefined
            ? async ({ completed, total, message }) => {
                await extra
                  .sendNotification({
                    method: "notifications/progress",
                    params: { progressToken, progress: completed, total, message },
                  })
                  .catch(() => {});
              }
            : undefined,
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
      if (loadedSummaries.some((s) => !s.deduplicated)) {
        notifyResourcesChanged();
      }
      safeLog(
        res.warnings.length > 0 ? "warning" : "info",
        "warmstash.github",
        `Fetched ${res.repository}: ${res.runsInspected} run(s), ${res.artifactsDownloaded} downloaded, ${res.cacheHits} cache hit(s), ${res.warnings.length} warning(s).`,
      );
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
    }),
  );

  // --- Tool 2b: fetch_warmstash_cloud_reports ---
  server.registerTool(
    "fetch_warmstash_cloud_reports",
    {
      title: "Fetch WarmStash Cloud X-Ray Reports",
      description:
        "Fetch verified X-Ray reports and Metadata-only repository instrumentation coverage directly from WarmStash Cloud (app.warmstash.com) with zero GitHub Artifacts required. Authenticate first with `npx @warmstash/mcp login` or `WARMSTASH_TOKEN`.",
      annotations: {
        title: "Fetch WarmStash Cloud X-Ray Reports",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      inputSchema: {
        repository: z.string().optional().describe("Optional case-insensitive repository substring filter (e.g. 'owner/repo')."),
        workflow: z.string().optional().describe("Optional case-insensitive workflow name filter."),
        job: z.string().optional().describe("Optional case-insensitive job name filter."),
        days: z.number().int().min(1).max(90).optional().default(30).describe("Lookback window in days (1..=90, default: 30)."),
        maxReports: z.number().int().min(1).max(50).optional().default(15).describe("Maximum recent verified reports to fetch (1..=50, default: 15)."),
        useCache: z.boolean().optional().default(true).describe("Reuse locally cached raw cloud reports when present."),
      },
      outputSchema: FetchWarmstashCloudReportsOutputSchema,
    },
    wrapToolHandler("fetch_warmstash_cloud_reports", async (args, extra) => {
      const progressToken = extra._meta?.progressToken;
      const res = await fetchWarmstashCloudReports({
        repository: args.repository,
        workflow: args.workflow,
        job: args.job,
        days: args.days,
        maxReports: args.maxReports,
        useCache: args.useCache,
        cloudBaseUrl: defaultCloudBaseUrl,
        token: defaultCloudToken,
        cacheDir: defaultCacheDir,
        signal: extra.signal,
        onProgress:
          progressToken !== undefined
            ? async ({ completed, total, message }) => {
                await extra
                  .sendNotification({
                    method: "notifications/progress",
                    params: { progressToken, progress: completed, total, message },
                  })
                  .catch(() => {});
              }
            : undefined,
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
          cloudJobId: item.cloudJobId,
          queueDurationMs: item.enrichment.queueDurationMs ?? null,
        };
      });
      if (loadedSummaries.some((s) => !s.deduplicated)) {
        notifyResourcesChanged();
      }
      const bullets = [
        `Matched ${res.matchedJobs} verified cloud job(s) across ${res.days}d; downloaded ${res.reportsDownloaded}, cache hits ${res.cacheHits}.`,
        `Loaded ${loadedSummaries.length} report(s) into store (total: ${store.size}).`,
      ];
      if (res.repoCoverage) {
        bullets.push(
          `Repo coverage: ${res.repoCoverage.monitoredRepos}/${res.repoCoverage.installedRepos} installed repo(s) instrumented (${res.repoCoverage.unmonitoredRepos} unmonitored).`,
        );
        if (res.repoCoverage.unmonitoredRepoSlugs.length > 0) {
          bullets.push(
            `Unmonitored repos: ${res.repoCoverage.unmonitoredRepoSlugs.slice(0, 8).join(", ")}.`,
          );
        }
      }
      for (const w of res.warnings.slice(0, 5)) {
        bullets.push(`Warning: ${w}`);
      }
      safeLog(
        res.warnings.length > 0 ? "warning" : "info",
        "warmstash.cloud",
        `Fetched WarmStash Cloud: ${res.matchedJobs} matched, ${loadedSummaries.length} loaded, ${res.warnings.length} warning(s).`,
      );
      return formatToolResponse(
        `Fetched WarmStash Cloud X-Ray Reports (${res.days}d)`,
        bullets,
        {
          cloudUrl: res.cloudUrl,
          days: res.days,
          matchedJobs: res.matchedJobs,
          reportsDownloaded: res.reportsDownloaded,
          cacheHits: res.cacheHits,
          reports: loadedSummaries,
          ...(res.repoCoverage ? { repoCoverage: res.repoCoverage } : {}),
          warnings: res.warnings,
          totalInStore: store.size,
        },
      );
    }),
  );

  // --- Tool 3: list_reports ---
  server.registerTool(
    "list_reports",
    {
      title: "List Loaded X-Ray Reports",
      description:
        "List and filter X-Ray reports currently loaded in the MCP session store with pagination.",
      annotations: {
        title: "List Loaded X-Ray Reports",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        provider: z.string().optional().describe(`Filter by detected runner provider ID (e.g. ${CATALOG_PROVIDER_IDS.slice(0, 6).join(", ")}, self-hosted-aws).`),
        repository: z.string().optional().describe("Case-insensitive repository substring filter (e.g. 'owner/repo')."),
        workflow: z.string().optional().describe("Case-insensitive workflow name or path substring filter."),
        job: z.string().optional().describe("Case-insensitive job name or ID hint substring filter."),
        sku: z.string().optional().describe("Case-insensitive CPU SKU key or CPU model substring filter."),
        failedOnly: z.boolean().optional().describe("When true, return only failed jobs or reports with a failure autopsy."),
        limit: z.number().int().min(1).max(200).optional().default(25).describe("Maximum number of reports to return in one page (default: 25)."),
        offset: z.number().int().min(0).optional().default(0).describe("Zero-based pagination offset (default: 0)."),
      },
      outputSchema: ListReportsOutputSchema,
    },
    wrapToolHandler("list_reports", async ({ limit, offset, ...filter }) => {
      const matched = store.list(filter).map(summarizeEntry);
      const page = matched.slice(offset, offset + limit);
      const hasMore = offset + page.length < matched.length;
      const bullets: string[] = [];

      if (store.size === 0) {
        bullets.push(
          "No reports are currently loaded. Call `fetch_warmstash_cloud_reports` (after `npx @warmstash/mcp login`), `fetch_github_xray_reports` (repository: 'owner/repo'), or `load_xray_reports` (local .json/.zip/dir or inlineJson) first.",
        );
      } else if (matched.length === 0) {
        const allSummaries = store.list().map(summarizeEntry);
        const availProviders = Array.from(new Set(allSummaries.map((r) => r.provider))).sort();
        const availRepos = Array.from(
          new Set(allSummaries.map((r) => r.repository).filter((v): v is string => Boolean(v))),
        ).sort();
        bullets.push(`Matched 0 of ${store.size} loaded report(s).`);
        bullets.push(`Available providers: ${availProviders.join(", ") || "none"}.`);
        if (availRepos.length > 0) {
          bullets.push(`Available repositories: ${availRepos.slice(0, 8).join(", ")}.`);
        }
      } else {
        bullets.push(
          `Matched ${matched.length} of ${store.size} loaded report(s) (showing ${page.length} from offset ${offset}${hasMore ? "; pass higher offset for more" : ""}).`,
        );
        bullets.push(
          ...page.slice(0, 8).map(
            (r) =>
              `\`${r.id}\`: ${r.provider} · ${r.logicalCpus}c ${r.cpuSkuKey ?? r.cpuModel} · ${(r.jobDurationMs / 1000).toFixed(1)}s${r.failed ? " [FAILED]" : ""}`,
          ),
        );
      }

      return formatToolResponse("Loaded X-Ray Reports", bullets, {
        count: matched.length,
        returned: page.length,
        offset,
        limit,
        hasMore,
        totalInStore: store.size,
        reports: page,
      });
    }),
  );

  // --- Tool 4: clear_reports ---
  server.registerTool(
    "clear_reports",
    {
      title: "Clear Loaded X-Ray Reports",
      description:
        "Remove specific X-Ray reports by ID/alias or clear the entire session store when switching repositories or freeing capacity.",
      annotations: {
        title: "Clear Loaded X-Ray Reports",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        reportIds: z
          .array(z.string())
          .optional()
          .describe("Optional specific report IDs or aliases to remove. Omit to clear all loaded reports from the session store."),
      },
      outputSchema: ClearReportsOutputSchema,
    },
    wrapToolHandler("clear_reports", async ({ reportIds }) => {
      const { removedIds, notFound } = store.removeMany(reportIds);
      if (removedIds.length > 0) {
        notifyResourcesChanged();
      }
      safeLog(
        "info",
        "warmstash.store",
        `Removed ${removedIds.length} report(s) (${notFound.length} not found); remaining: ${store.size}.`,
      );
      const bullets = [
        `Removed ${removedIds.length} report(s). Remaining in store: ${store.size}.`,
        ...(notFound.length > 0 ? [`Not found: ${notFound.join(", ")}`] : []),
      ];
      return formatToolResponse(
        "Cleared X-Ray Reports",
        bullets,
        {
          removedCount: removedIds.length,
          removedIds,
          notFound,
          remainingInStore: store.size,
        },
        { trusted: true },
      );
    }),
  );

  // --- Tool 5: analyze_build ---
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
        detail: DetailLevelSchema,
        goal: AnalysisGoalSchema.optional(),
        intent: AgentIntentSchema.optional(),
      },
      outputSchema: AnalyzeBuildOutputSchema,
    },
    wrapToolHandler("analyze_build", async ({ reportId, customRatePerMin, detail, goal }) => {
      const entry = store.require(reportId);
      const analysis = analyzeBuild(entry, customRatePerMin);
      const payload = projectBuildAnalysis(analysis, detail);
      const bullets = goal
        ? [`Goal: ${goal}`, ...analysis.highlights]
        : analysis.highlights;
      return formatToolResponse(
        `Build Analysis · ${analysis.identity.jobName ?? analysis.reportId}`,
        bullets,
        payload,
      );
    }),
  );

  // --- Tool 6: analyze_steps ---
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
        reportId: z.string().describe("Report ID or alias from list_reports."),
        stepQuery: z.string().optional().describe("Optional 0-based step index as string (e.g. '2') or case-insensitive step name substring for deep drill-down."),
        bucket: PhaseBucketSchema.optional().describe("Filter step list to a specific CI phase bucket (ignored when stepQuery is set)."),
        badge: BottleneckBadgeSchema.optional().describe("Filter step list by bottleneck badge (ignored when stepQuery is set)."),
        namePattern: z.string().max(128).optional().describe("Case-insensitive wildcard/substring pattern ('*', '?', '|' branches) to match step names."),
        minDurationMs: z.number().nonnegative().optional().describe("Minimum step duration in milliseconds (list mode only)."),
        includeSkipped: z.boolean().optional().default(false).describe("Include skipped steps in list mode (default: false)."),
        sortBy: z
          .enum(["duration", "cpu", "ram", "ram_delta", "disk_write", "disk_space_delta", "net", "steal", "psi"])
          .optional()
          .default("duration")
          .describe("Sort metric in list mode (default: 'duration')."),
        limit: z.number().int().min(1).max(200).optional().default(25).describe("Maximum number of steps to return in list mode (default: 25)."),
        maxTools: z.number().int().min(1).max(200).optional().default(20).describe("Maximum tool rollups returned in drill-down mode (default: 20)."),
        maxSpans: z.number().int().min(1).max(500).optional().default(25).describe("Maximum process spans returned in drill-down mode (default: 25)."),
      },
      outputSchema: AnalyzeStepsOutputSchema,
    },
    wrapToolHandler("analyze_steps", async (args) => {
      const entry = store.require(args.reportId);
      if (args.stepQuery !== undefined) {
        const drilldown = inspectStep(entry, args.stepQuery, {
          maxTools: args.maxTools,
          maxSpans: args.maxSpans,
        });
        return formatToolResponse(
          `Step Deep Dive · ${drilldown.step.name}`,
          [
            `Duration: ${(drilldown.step.duration_ms / 1000).toFixed(1)}s · Badge: \`${drilldown.step.bottleneck_badge}\` · Avg ${drilldown.step.avg_active_cores}c (p95 ${drilldown.step.p95_active_cores}c).`,
            `Memory: ${drilldown.memoryTrajectory.startUsedMib} → ${drilldown.memoryTrajectory.peakUsedMib} MiB peak (min avail ${drilldown.memoryTrajectory.minAvailMib} MiB).`,
            `Rollups: ${drilldown.tools.length}/${drilldown.totalTools} tool(s), ${drilldown.spans.length}/${drilldown.totalSpans} span(s).`,
            ...drilldown.recommendations,
          ],
          { mode: "drilldown" as const, ...drilldown },
        );
      }
      const list = listAnalyzedSteps(entry, args);
      return formatToolResponse(
        `Build Steps (${list.returnedSteps}/${list.totalSteps})`,
        list.topBottlenecks.length > 0 ? list.topBottlenecks : ["No matching steps found."],
        { mode: "list" as const, ...list },
      );
    }),
  );

  // --- Tool 7: analyze_machine_sizing ---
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
        targetProvider: CatalogProviderIdSchema.optional().describe("Simulate sizes on a specific runner provider ID (defaults to current)."),
        runsPerMonth: z.number().int().min(1).optional().default(500).describe("Estimated monthly run volume for cost projections (default: 500)."),
        devHourlyRateUsd: z.number().nonnegative().optional().describe("Optional blended engineer hourly rate for TCO delta."),
        customRatePerMin: z.number().nonnegative().optional().describe("Optional custom $/min compute rate override."),
        detail: DetailLevelSchema,
        goal: AnalysisGoalSchema.optional(),
        intent: AgentIntentSchema.optional(),
      },
      outputSchema: AnalyzeMachineSizingOutputSchema,
    },
    wrapToolHandler("analyze_machine_sizing", async ({ detail, goal, intent: _intent, ...args }) => {
      const reports = requireLoadedReports(args.reportIds);
      const result = analyzeMachineSizing(reports, args);
      const payload = projectSizingAnalysis(result, detail);
      const bullets = [
        ...(goal ? [`Goal: ${goal}`] : []),
        result.verdictSummary,
        `Workload profile: ${Math.round(result.parallelizableWallFraction * 100)}% parallel · ${Math.round(result.singleCoreWallFraction * 100)}% single-core · ${Math.round(result.fixedNonCpuWallFraction * 100)}% fixed/I/O.`,
        `Safety floor: >= ${result.requiredRamMib} MiB RAM (peak ${result.peakMemObservedMib} MiB, swap ${result.peakSwapObservedMib} MiB).`,
      ];
      return formatToolResponse(`Machine Sizing Verdict · ${result.verdict}`, bullets, payload);
    }),
  );

  // --- Tool 8: compare_runner_providers ---
  server.registerTool(
    "compare_runner_providers",
    {
      title: "Compare GitHub Runner Providers",
      description:
        "Empirically compare loaded runs across providers/SKUs and/or project what-if cost & latency across GitHub-hosted, Blacksmith, Namespace, WarpBuild, Ubicloud, RunsOn, Depot, Tenki, plus staying on GitHub-hosted with WarmStash Cache.",
      annotations: {
        title: "Compare GitHub Runner Providers",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      inputSchema: {
        reportIds: z.array(z.string()).optional().describe("Report IDs to compare (defaults to all loaded reports)."),
        providers: z.array(CatalogProviderIdSchema).optional().describe("Optional subset of catalog runner provider IDs to model."),
        runsPerMonth: z.number().int().min(1).optional().default(500).describe("Estimated monthly run volume for spend projections (default: 500)."),
        targetVcpus: z.number().int().min(1).max(64).optional().describe("Optional target vCPU tier override for what-if provider projections."),
        devHourlyRateUsd: z.number().nonnegative().optional().describe("Optional blended engineer hourly rate for developer-time value."),
        customRatesPerMin: z
          .array(
            z.object({
              provider: CatalogProviderIdSchema.describe("Runner provider ID (e.g. github-hosted, blacksmith, namespace)."),
              ratePerMin: z.number().nonnegative().describe("Negotiated USD per-minute rate."),
            }),
          )
          .optional()
          .describe("Optional negotiated per-provider $/min rate overrides."),
        includeBenchmarkWorkflow: z.boolean().optional().default(false).describe("Include a ready-to-paste matrix bake-off YAML workflow (default: false to save context tokens)."),
        detail: DetailLevelSchema,
        goal: AnalysisGoalSchema.optional(),
        intent: AgentIntentSchema.optional(),
      },
      outputSchema: CompareRunnerProvidersOutputSchema,
    },
    wrapToolHandler("compare_runner_providers", async ({ detail, goal, intent: _intent, ...args }) => {
      const reports = requireLoadedReports(args.reportIds);
      const customRatesMap = args.customRatesPerMin
        ? Object.fromEntries(args.customRatesPerMin.map((item) => [item.provider, item.ratePerMin]))
        : undefined;
      const result = compareRunnerProviders(reports, {
        ...args,
        customRatesPerMin: customRatesMap,
      });
      const payload = projectProviderComparison(result, detail);
      const bullets = [
        ...(goal ? [`Goal: ${goal}`] : []),
        result.summary,
        result.recommendation,
      ];
      return formatToolResponse(`Runner Provider Comparison (${result.mode})`, bullets, payload);
    }),
  );

  // --- Tool 9: compare_runs ---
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
        baseIds: z.array(z.string()).min(1).describe("Baseline report ID(s) or alias(es)."),
        headIds: z.array(z.string()).min(1).describe("Head/candidate report ID(s) or alias(es)."),
        goal: AnalysisGoalSchema.optional(),
        intent: AgentIntentSchema.optional(),
      },
      outputSchema: CompareRunsOutputSchema,
    },
    wrapToolHandler("compare_runs", async ({ baseIds, headIds, goal }) => {
      const baseReports = requireLoadedReports(baseIds);
      const headReports = requireLoadedReports(headIds);
      const diff = compareRuns(baseReports, headReports);
      const bullets = [
        ...(goal ? [`Goal: ${goal}`] : []),
        diff.summary,
        `Attribution: SKU shift ${(diff.attribution.hardwareSkuShiftEstMs / 1000).toFixed(1)}s · OS setup ${(diff.attribution.osToolchainDeltaMs / 1000).toFixed(1)}s · Cache ${(diff.attribution.cacheLifecycleDeltaMs / 1000).toFixed(1)}s · Core work ${(diff.attribution.coreWorkDeltaMs / 1000).toFixed(1)}s.`,
      ];
      return formatToolResponse(`Run Comparison (${diff.mode})`, bullets, diff);
    }),
  );

  // --- Tool 10: analyze_fleet ---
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
        reportIds: z.array(z.string()).optional().describe("Report IDs to aggregate (defaults to all loaded reports)."),
        detail: DetailLevelSchema,
        goal: AnalysisGoalSchema.optional(),
        intent: AgentIntentSchema.optional(),
      },
      outputSchema: AnalyzeFleetOutputSchema,
    },
    wrapToolHandler("analyze_fleet", async ({ reportIds, detail, goal }) => {
      const reports = requireLoadedReports(reportIds);
      const fleet = analyzeFleet(reports);
      const payload = projectFleetAnalysis(fleet, detail);
      const bullets = [
        ...(goal ? [`Goal: ${goal}`] : []),
        fleet.summary,
        `Total analyzed wall time: ${fleet.totalWallMinutes} min (~$${fleet.estimatedTotalCostUsd.toFixed(2)} est. compute).`,
      ];
      return formatToolResponse(`Fleet Analysis (${fleet.reportCount} runs)`, bullets, payload);
    }),
  );

  // --- Tool 11: analyze_cache_opportunity ---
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
        reportIds: z.array(z.string()).optional().describe("Report IDs to evaluate (defaults to all loaded reports)."),
        runsPerMonth: z.number().int().min(1).optional().default(500).describe("Estimated monthly run volume for ROI calculations (default: 500)."),
        devHourlyRateUsd: z.number().nonnegative().optional().describe("Optional blended engineer hourly rate for developer-time savings."),
        customRatePerMin: z.number().nonnegative().optional().describe("Optional custom $/min compute rate override."),
        activeBranches: z.number().int().min(1).optional().default(4).describe("Estimated concurrent active branches for 10 GB repo cap projection (default: 4)."),
        detail: DetailLevelSchema,
        goal: AnalysisGoalSchema.optional(),
        intent: AgentIntentSchema.optional(),
      },
      outputSchema: AnalyzeCacheOpportunityOutputSchema,
    },
    wrapToolHandler("analyze_cache_opportunity", async ({ detail, goal, intent: _intent, ...args }) => {
      const reports = requireLoadedReports(args.reportIds);
      const advice = analyzeCacheOpportunity(reports, args);
      const payload = projectCacheAnalysis(advice, detail);
      const bullets = [
        ...(goal ? [`Goal: ${goal}`] : []),
        advice.verdictSummary,
        `Ecosystems: ${advice.detectedEcosystems.join(", ") || "unknown"} · Current cache: ${advice.currentCacheSolution}.`,
        `Recommended tier: ${advice.recommendedWarmstashTier.name} ($${advice.recommendedWarmstashTier.monthlyPriceUsd}/mo, net ROI ~$${advice.netMonthlyRoiUsd.toFixed(2)}/mo).`,
      ];
      return formatToolResponse(`Cache Opportunity · ${advice.verdict}`, bullets, payload);
    }),
  );

  // --- Tool 12: generate_optimization_playbook ---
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
        reportIds: z.array(z.string()).optional().describe("Report IDs to synthesize (defaults to all loaded reports)."),
        runsPerMonth: z.number().int().min(1).optional().default(500).describe("Estimated monthly run volume for savings rankings (default: 500)."),
        devHourlyRateUsd: z.number().nonnegative().optional().describe("Optional blended engineer hourly rate for developer-time scoring."),
        customRatePerMin: z.number().nonnegative().optional().describe("Optional custom $/min compute rate override."),
        goal: AnalysisGoalSchema.optional(),
        intent: AgentIntentSchema.optional(),
      },
      outputSchema: GenerateOptimizationPlaybookOutputSchema,
    },
    wrapToolHandler("generate_optimization_playbook", async ({ goal, intent: _intent, ...args }) => {
      const reports = requireLoadedReports(args.reportIds);
      const playbook = generateOptimizationPlaybook(reports, { ...args, goal });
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
    }),
  );

  // --- Tool 13: get_runner_catalog ---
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
        provider: CatalogProviderIdSchema.optional().describe("Optional runner provider ID to inspect full tier pricing details."),
        includeDeprecated: z.boolean().optional().default(false).describe("Include deprecated providers such as historical 'buildjet' (default: false)."),
        includeSkus: z.boolean().optional().default(false).describe("Include the full CPU SKU relative performance catalog (default: false to save context tokens)."),
        detail: DetailLevelSchema,
      },
      outputSchema: GetRunnerCatalogOutputSchema,
    },
    wrapToolHandler("get_runner_catalog", async ({ provider, includeDeprecated, includeSkus, detail }) => {
      const filteredProviders = RUNNER_PROVIDER_CATALOG.filter((p) => {
        if (!includeDeprecated && p.status === "deprecated") return false;
        if (provider && p.id !== provider) return false;
        return true;
      });
      const projectedProviders = projectCatalogProviders(filteredProviders, {
        detail,
        singleProvider: Boolean(provider),
      });
      const payload = {
        detail,
        pricingAsOf: PRICING_AS_OF,
        providers: projectedProviders,
        ...(includeSkus ? { cpuSkus: CPU_SKU_CATALOG } : {}),
      };
      const bullets: string[] = [
        `Returned ${filteredProviders.length} provider(s) (pricing snapshot ${PRICING_AS_OF})${includeSkus ? ` and ${CPU_SKU_CATALOG.length} CPU SKU profile(s)` : ""}.`,
      ];
      if (provider === "buildjet" && !includeDeprecated) {
        bullets.push(
          "Provider 'buildjet' is deprecated; pass includeDeprecated: true to inspect historical pricing.",
        );
      } else if (detail === "concise" && !provider) {
        bullets.push(
          "Showing concise provider summaries; pass a specific `provider` ID or `detail: 'detailed'` for full tier pricing tables, or `includeSkus: true` for CPU SKU profiles.",
        );
      }
      return formatToolResponse("Runner Provider & SKU Catalog", bullets, payload, {
        trusted: true,
      });
    }),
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
      complete: {
        reportId: (value) => completeReportId(value),
      },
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

  const completeRunsPerMonth = (value: string | undefined) =>
    ["100", "250", "500", "1000", "2500", "5000"].filter((v) =>
      v.startsWith((value ?? "").trim()),
    );

  // --- Prompts ---
  server.registerPrompt(
    "ci-deep-dive",
    {
      title: "CI Build Deep Dive",
      description: "Walk through a full metadata, step bottleneck, and optimization audit for an X-Ray report.",
      argsSchema: {
        reportId: completable(
          z.string().describe("ID or alias of the loaded X-Ray report."),
          (value) => completeReportId(value),
        ),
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
        runsPerMonth: completable(
          z.string().optional().describe("Monthly run volume (default 500)."),
          completeRunsPerMonth,
        ),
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
        reportId: completable(
          z.string().describe("Report ID or alias to size."),
          (value) => completeReportId(value),
        ),
        runsPerMonth: completable(
          z.string().optional().describe("Monthly run volume (default 500)."),
          completeRunsPerMonth,
        ),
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
        runsPerMonth: completable(
          z.string().optional().describe("Monthly run volume (default 500)."),
          completeRunsPerMonth,
        ),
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
