import { z } from "zod";
import { ANALYSIS_GOALS } from "../telemetry/session-logger.js";

const DetailLevelOutputSchema = z.enum(["concise", "detailed"]);

const ReportSummaryOutputSchema = z
  .object({
    id: z.string(),
    alias: z.string().nullable(),
    source: z.string(),
    repository: z.string().nullable(),
    workflow: z.string().nullable(),
    jobName: z.string().nullable(),
    runId: z.number().nullable(),
    provider: z.string(),
    providerConfidence: z.string(),
    cpuModel: z.string(),
    cpuSkuKey: z.string().nullable(),
    logicalCpus: z.number(),
    memTotalMib: z.number(),
    arch: z.string(),
    kernelRelease: z.string(),
    jobDurationMs: z.number(),
    stepCount: z.number(),
    sampleCount: z.number(),
    findingsCount: z.number(),
    failed: z.boolean(),
  })
  .passthrough();

export const LoadXrayReportsOutputSchema = {
  loaded: z.array(
    z
      .object({
        id: z.string(),
        alias: z.string().nullable(),
        deduplicated: z.boolean(),
        provider: z.string(),
        source: z.string(),
      })
      .passthrough(),
  ),
  skipped: z.array(
    z
      .object({
        source: z.string(),
        reason: z.string(),
      })
      .passthrough(),
  ),
  totalInStore: z.number().int().nonnegative(),
};

export const FetchGithubXrayReportsOutputSchema = {
  repository: z.string(),
  runsInspected: z.number().int().nonnegative(),
  artifactsDownloaded: z.number().int().nonnegative(),
  cacheHits: z.number().int().nonnegative(),
  reports: z.array(
    ReportSummaryOutputSchema.extend({
      fromCache: z.boolean(),
      deduplicated: z.boolean(),
      queueDurationMs: z.number().nullable(),
    }).passthrough(),
  ),
  warnings: z.array(z.string()),
  totalInStore: z.number().int().nonnegative(),
};

export const FetchWarmstashCloudReportsOutputSchema = {
  cloudUrl: z.string(),
  days: z.number().int().positive(),
  matchedJobs: z.number().int().nonnegative(),
  reportsDownloaded: z.number().int().nonnegative(),
  cacheHits: z.number().int().nonnegative(),
  reports: z.array(
    ReportSummaryOutputSchema.extend({
      fromCache: z.boolean(),
      deduplicated: z.boolean(),
      cloudJobId: z.string(),
      queueDurationMs: z.number().nullable(),
    }).passthrough(),
  ),
  repoCoverage: z
    .object({
      installedRepos: z.number().int().nonnegative(),
      monitoredRepos: z.number().int().nonnegative(),
      unmonitoredRepos: z.number().int().nonnegative(),
      unmonitoredRepoSlugs: z.array(z.string()),
    })
    .optional(),
  warnings: z.array(z.string()),
  totalInStore: z.number().int().nonnegative(),
};

export const ListReportsOutputSchema = {
  count: z.number().int().nonnegative(),
  returned: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  hasMore: z.boolean(),
  totalInStore: z.number().int().nonnegative(),
  reports: z.array(ReportSummaryOutputSchema),
};

export const ClearReportsOutputSchema = {
  removedCount: z.number().int().nonnegative(),
  removedIds: z.array(z.string()),
  notFound: z.array(z.string()),
  remainingInStore: z.number().int().nonnegative(),
};

export const AnalyzeBuildOutputSchema = {
  detail: DetailLevelOutputSchema,
  reportId: z.string(),
  alias: z.string().optional(),
  source: z.string(),
  identity: z
    .object({
      repository: z.string().nullable(),
      workflow: z.string().nullable(),
      jobName: z.string().nullable(),
      jobDurationMs: z.number(),
      queueDurationMs: z.number().nullable(),
      conclusion: z.string(),
    })
    .passthrough(),
  placement: z.object({}).passthrough().optional(),
  cgroup: z.object({}).passthrough().optional(),
  networkHealth: z.object({}).passthrough().optional(),
  linkerSummary: z.object({}).passthrough().optional(),
  toolTraces: z.object({}).passthrough().optional(),
  provider: z
    .object({
      provider: z.string(),
      confidence: z.string(),
      estimatedTierLabel: z.string(),
      estimatedCostUsd: z.number(),
      ratePerMinUsd: z.number(),
    })
    .passthrough(),
  hardware: z
    .object({
      osFamily: z.string(),
      arch: z.string(),
      cpuModel: z.string(),
      cpuSkuKey: z.string().nullable(),
      logicalCpus: z.number(),
      memTotalMib: z.number(),
      kernelRelease: z.string(),
    })
    .passthrough(),
  storage: z
    .object({
      workspaceMountPath: z.string().nullable(),
      crossDeviceWorkspaceTmp: z.boolean(),
      hasUnusedEphemeralNvme: z.boolean(),
      minRootAvailMib: z.number().nullable(),
    })
    .passthrough(),
  vitalSigns: z
    .object({
      hasTimeSeries: z.boolean(),
      sampleCount: z.number(),
      wallMs: z.number(),
      coreSeconds: z.number(),
      avgActiveCores: z.number(),
      peakMemUsedMib: z.number(),
    })
    .passthrough(),
  amdahl: z
    .object({
      totalWallMs: z.number(),
      cacheLifecycleMs: z.number(),
      cacheLifecycleFraction: z.number(),
      cacheZeroCeilingSpeedup: z.number().nullable(),
      buckets: z.array(z.object({}).passthrough()),
    })
    .passthrough(),
  forensics: z.object({}).passthrough(),
  failureAutopsy: z.object({}).passthrough().optional(),
  annotations: z.record(z.string()).optional(),
  totalFindings: z.number().int().nonnegative(),
  findings: z.array(z.object({}).passthrough()),
  collectorHealth: z.object({}).passthrough().optional(),
  highlights: z.array(z.string()),
};

export const AnalyzeStepsOutputSchema = {
  mode: z.enum(["list", "drilldown"]),
  reportId: z.string(),
  totalSteps: z.number().int().nonnegative().optional(),
  returnedSteps: z.number().int().nonnegative().optional(),
  sortBy: z.string().optional(),
  steps: z
    .array(
      z
        .object({
          index: z.number(),
          name: z.string(),
          bucket: z.string(),
          durationMs: z.number(),
          bottleneckBadge: z.string(),
        })
        .passthrough(),
    )
    .optional(),
  topBottlenecks: z.array(z.string()).optional(),
  step: z
    .object({
      index: z.number(),
      name: z.string(),
      duration_ms: z.number(),
      bottleneck_badge: z.string(),
    })
    .passthrough()
    .optional(),
  concurrencyHistogram: z.object({}).passthrough().optional(),
  memoryTrajectory: z.object({}).passthrough().optional(),
  networkRates: z.object({}).passthrough().optional(),
  totalTools: z.number().int().nonnegative().optional(),
  tools: z.array(z.object({}).passthrough()).optional(),
  toolsTruncated: z.boolean().optional(),
  totalSpans: z.number().int().nonnegative().optional(),
  spans: z.array(z.object({}).passthrough()).optional(),
  spansTruncated: z.boolean().optional(),
  recommendations: z.array(z.string()).optional(),
};

export const AnalyzeMachineSizingOutputSchema = {
  detail: DetailLevelOutputSchema,
  reportsAnalyzed: z.number().int().positive(),
  currentProvider: z.string(),
  currentVcpus: z.number(),
  currentRamGib: z.number(),
  currentWallMs: z.number(),
  currentCostPerRunUsd: z.number(),
  currentMonthlyComputeUsd: z.number(),
  runsPerMonth: z.number().int().positive(),
  requiredRamMib: z.number(),
  requiredDiskMib: z.number(),
  peakMemObservedMib: z.number(),
  peakSwapObservedMib: z.number(),
  avgActiveCores: z.number(),
  p95ActiveCores: z.number(),
  parallelizableWallFraction: z.number(),
  singleCoreWallFraction: z.number(),
  fixedNonCpuWallFraction: z.number(),
  verdict: z.string(),
  verdictSummary: z.string(),
  recommendedTier: z.object({}).passthrough().optional(),
  totalCandidates: z.number().int().nonnegative(),
  candidates: z.array(z.object({}).passthrough()),
  totalStepImpacts: z.number().int().nonnegative(),
  stepImpacts: z.array(z.object({}).passthrough()),
  assumptions: z.array(z.string()),
};

export const CompareRunnerProvidersOutputSchema = {
  detail: DetailLevelOutputSchema,
  mode: z.enum(["empirical", "modeled", "hybrid"]),
  runsPerMonth: z.number().int().positive(),
  baselineProvider: z.string(),
  baselineWallMs: z.number(),
  baselineMonthlyCostUsd: z.number(),
  empiricalGroups: z.array(z.object({}).passthrough()),
  stepComparison: z.array(z.object({}).passthrough()),
  modeledProjections: z.array(z.object({}).passthrough()),
  summary: z.string(),
  recommendation: z.string(),
  assumptions: z.array(z.string()),
  benchmarkWorkflowYaml: z.string().optional(),
};

export const CompareRunsOutputSchema = {
  mode: z.enum(["single_pair", "cohort"]),
  baseCount: z.number().int().positive(),
  headCount: z.number().int().positive(),
  environmentChanges: z
    .object({
      skuMismatch: z.boolean(),
      providerMismatch: z.boolean(),
      kernelChanged: z.boolean(),
      coreCountChanged: z.boolean(),
      diskTransportChanged: z.boolean(),
    })
    .passthrough(),
  totals: z
    .object({
      baseWallMs: z.number(),
      headWallMs: z.number(),
      rawDeltaMs: z.number(),
    })
    .passthrough(),
  attribution: z
    .object({
      hardwareSkuShiftEstMs: z.number(),
      osToolchainDeltaMs: z.number(),
      cacheLifecycleDeltaMs: z.number(),
      coreWorkDeltaMs: z.number(),
      otherDeltaMs: z.number(),
    })
    .passthrough(),
  stepDiffs: z.array(z.object({}).passthrough()),
  toolDiffs: z.array(z.object({}).passthrough()),
  addedFindings: z.array(z.string()),
  resolvedFindings: z.array(z.string()),
  summary: z.string(),
};

export const AnalyzeFleetOutputSchema = {
  detail: DetailLevelOutputSchema,
  reportCount: z.number().int().positive(),
  totalWallMinutes: z.number(),
  estimatedTotalCostUsd: z.number(),
  wallMsSummary: z.object({}).passthrough(),
  cpuSkuMix: z.array(z.object({}).passthrough()),
  providerMix: z.array(z.object({}).passthrough()),
  cloudProviderMix: z.array(z.object({}).passthrough()),
  regionMix: z.array(z.object({}).passthrough()),
  zoneMix: z.array(z.object({}).passthrough()),
  cfColoMix: z.array(z.object({}).passthrough()),
  archMix: z.array(z.object({}).passthrough()),
  kernelMix: z.array(z.object({}).passthrough()),
  diskTransportMix: z.array(z.object({}).passthrough()),
  health: z.object({}).passthrough(),
  chronicBottlenecks: z.array(z.object({}).passthrough()),
  recurringFindings: z.array(z.object({}).passthrough()),
  summary: z.string(),
};

export const AnalyzeCacheOpportunityOutputSchema = {
  detail: DetailLevelOutputSchema,
  reportsAnalyzed: z.number().int().positive(),
  verdict: z.string(),
  verdictSummary: z.string(),
  detectedEcosystems: z.array(z.string()),
  currentCacheSolution: z.string(),
  cacheMetrics: z.object({}).passthrough(),
  environmentReadiness: z.object({}).passthrough(),
  signals: z.array(z.object({}).passthrough()),
  estimatedSavings: z.object({}).passthrough(),
  recommendedWarmstashTier: z.object({}).passthrough(),
  netMonthlyRoiUsd: z.number(),
  nonCacheBlockers: z.array(z.string()),
  migrationKit: z
    .object({
      yamlSnippet: z.string(),
      cliCommands: z.array(z.string()),
      links: z.array(z.object({ label: z.string(), url: z.string() }).passthrough()),
    })
    .passthrough(),
  honestyNote: z.string(),
};

export const GenerateOptimizationPlaybookOutputSchema = {
  reportsAnalyzed: z.number().int().positive(),
  runsPerMonth: z.number().int().positive(),
  goal: z.enum(ANALYSIS_GOALS).optional(),
  baselineWallSeconds: z.number(),
  baselineMonthlyComputeUsd: z.number(),
  cacheVerdict: z.string(),
  sizingVerdict: z.string(),
  items: z.array(
    z
      .object({
        rank: z.number().int().positive(),
        id: z.string(),
        category: z.string(),
        title: z.string(),
        wallSecondsSavedPerRun: z.number(),
        monthlyComputeSavingsUsd: z.number(),
        devHoursSavedPerMonth: z.number(),
        effort: z.string(),
        risk: z.string(),
        evidence: z.string(),
        action: z.string(),
      })
      .passthrough(),
  ),
  summary: z.string(),
};

export const GetRunnerCatalogOutputSchema = {
  detail: DetailLevelOutputSchema,
  pricingAsOf: z.string(),
  providers: z.array(z.object({ id: z.string(), name: z.string() }).passthrough()),
  cpuSkus: z.array(z.object({}).passthrough()).optional(),
};
