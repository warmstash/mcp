import type { LoadedReport } from "../schema/xray.js";
import type { AnalysisGoal } from "../telemetry/session-logger.js";
import { analyzeBuild, round2 } from "./build-analyzer.js";
import { analyzeCacheOpportunity } from "./cache-advisor.js";
import { compareRunnerProviders } from "./provider-comparator.js";
import { analyzeMachineSizing } from "./rightsizing-engine.js";

export interface PlaybookItem {
  rank: number;
  id: string;
  category: "cache" | "rightsizing" | "provider" | "git" | "container" | "reliability" | "storage";
  title: string;
  wallSecondsSavedPerRun: number;
  monthlyComputeSavingsUsd: number;
  devHoursSavedPerMonth: number;
  effort: "low" | "medium" | "high";
  risk: "low" | "medium";
  evidence: string;
  action: string;
}

export interface OptimizationPlaybook {
  reportsAnalyzed: number;
  runsPerMonth: number;
  goal?: AnalysisGoal;
  baselineWallSeconds: number;
  baselineMonthlyComputeUsd: number;
  cacheVerdict: string;
  sizingVerdict: string;
  items: PlaybookItem[];
  summary: string;
}

export function generateOptimizationPlaybook(
  reports: LoadedReport[],
  options: {
    runsPerMonth?: number;
    devHourlyRateUsd?: number;
    customRatePerMin?: number;
    goal?: AnalysisGoal;
  } = {},
): OptimizationPlaybook {
  if (reports.length === 0) {
    throw new Error("At least one X-Ray report is required to generate an optimization playbook.");
  }

  const runsPerMonth = Math.max(1, options.runsPerMonth ?? 500);
  const refAnalysis = analyzeBuild(reports[0]!, options.customRatePerMin);
  const sizing = analyzeMachineSizing(reports, {
    runsPerMonth,
    devHourlyRateUsd: options.devHourlyRateUsd,
    customRatePerMin: options.customRatePerMin,
  });
  const cache = analyzeCacheOpportunity(reports, {
    runsPerMonth,
    devHourlyRateUsd: options.devHourlyRateUsd,
    customRatePerMin: options.customRatePerMin,
  });
  const providers = compareRunnerProviders(reports, {
    runsPerMonth,
    devHourlyRateUsd: options.devHourlyRateUsd,
    customRatesPerMin:
      options.customRatePerMin !== undefined
        ? { [refAnalysis.provider.provider]: options.customRatePerMin }
        : undefined,
    includeBenchmarkWorkflow: false,
  });

  const rawItems: Array<Omit<PlaybookItem, "rank">> = [];
  const ratePerMin = refAnalysis.provider.ratePerMinUsd;
  const toMoUsd = (secsSaved: number) => round2((secsSaved / 60) * runsPerMonth * ratePerMin);
  const toDevHrs = (secsSaved: number) => round2((secsSaved / 3600) * runsPerMonth);

  // 1. OOM / Failure Reliability first if present.
  if (sizing.verdict === "UPGRADE_RAM_FOR_OOM_SAFETY") {
    rawItems.push({
      id: "PLAYBOOK-OOM",
      category: "reliability",
      title: "Eliminate OOM / memory-pressure stalls before downsizing",
      wallSecondsSavedPerRun: 0,
      monthlyComputeSavingsUsd: 0,
      devHoursSavedPerMonth: 0,
      effort: "low",
      risk: "low",
      evidence: sizing.verdictSummary,
      action: sizing.recommendedTier
        ? `Upgrade to ${sizing.recommendedTier.label} (${sizing.recommendedTier.ramGib} GiB RAM) or cap compiler jobs (-j).`
        : "Lower parallel build/test concurrency (-j) or increase runner RAM.",
    });
  }

  // 2. Cache optimization (only if meaningful upside exists).
  if (
    cache.verdict === "HIGH_IMPACT_WARMSTASH_CANDIDATE" ||
    cache.verdict === "MODERATE_WARMSTASH_CANDIDATE"
  ) {
    const secs = cache.estimatedSavings.expectedSecondsPerRun;
    rawItems.push({
      id: "PLAYBOOK-CACHE",
      category: "cache",
      title: "Replace archive caching / fix mtime & uncached outputs with warmstash/cache@v1",
      wallSecondsSavedPerRun: secs,
      monthlyComputeSavingsUsd: cache.estimatedSavings.monthlyComputeSavingsUsd,
      devHoursSavedPerMonth: cache.estimatedSavings.monthlyDevHoursSaved,
      effort: "low",
      risk: "low",
      evidence: cache.verdictSummary,
      action: `Run \`npx @warmstash/init --benchmark-pr --wait\` to validate on an isolated draft PR (${cache.recommendedWarmstashTier.name} tier, 1-commit revert).`,
    });
  }

  // 3. Machine rightsizing.
  if (sizing.verdict === "DOWNSIZE_RECOMMENDED" && sizing.recommendedTier) {
    const savedMo = round2(sizing.currentMonthlyComputeUsd - sizing.recommendedTier.monthlyComputeCostUsd);
    rawItems.push({
      id: "PLAYBOOK-DOWNSIZE",
      category: "rightsizing",
      title: `Downsize runner from ${sizing.currentVcpus} vCPU to ${sizing.recommendedTier.vcpus} vCPU`,
      wallSecondsSavedPerRun: round2(-sizing.recommendedTier.wallDeltaMs / 1000),
      monthlyComputeSavingsUsd: savedMo,
      devHoursSavedPerMonth: round2(-sizing.recommendedTier.monthlyDevHoursDelta),
      effort: "low",
      risk: "low",
      evidence: sizing.verdictSummary,
      action: `Switch runner tier to ${sizing.recommendedTier.label}; RAM safety gate passed (${sizing.peakMemObservedMib} MiB peak).`,
    });
  } else if (sizing.verdict === "UPSIZE_RECOMMENDED" && sizing.recommendedTier) {
    const secsSaved = round2(-sizing.recommendedTier.wallDeltaMs / 1000);
    rawItems.push({
      id: "PLAYBOOK-UPSIZE",
      category: "rightsizing",
      title: `Upsize runner to ${sizing.recommendedTier.vcpus} vCPU for multi-core saturated steps`,
      wallSecondsSavedPerRun: secsSaved,
      monthlyComputeSavingsUsd: round2(-sizing.recommendedTier.monthlyComputeDeltaUsd),
      devHoursSavedPerMonth: round2(-sizing.recommendedTier.monthlyDevHoursDelta),
      effort: "low",
      risk: "low",
      evidence: sizing.verdictSummary,
      action: `Benchmark ${sizing.recommendedTier.label} on CPU-saturated build/test phases.`,
    });
  }

  // 4. OS/Toolchain containerization (XRAY-002).
  const osBucket = refAnalysis.amdahl.buckets.find((b) => b.bucket === "os_toolchain");
  if (osBucket && osBucket.duration_ms >= 20_000) {
    const secs = round2((osBucket.duration_ms * 0.85) / 1000);
    rawItems.push({
      id: "PLAYBOOK-CONTAINER",
      category: "container",
      title: "Pre-bake OS packages and toolchains into a CI container image",
      wallSecondsSavedPerRun: secs,
      monthlyComputeSavingsUsd: toMoUsd(secs),
      devHoursSavedPerMonth: toDevHrs(secs),
      effort: "medium",
      risk: "low",
      evidence: `OS/Toolchain Install consumes ${(osBucket.duration_ms / 1000).toFixed(1)}s (${(osBucket.fraction * 100).toFixed(1)}% of wall time).`,
      action: "Move apt-get / rustup / system dependencies into a versioned container image referenced via `container:`.",
    });
  }

  // 5. Git fetch-depth: 0 (XRAY-004).
  if (refAnalysis.forensics.fetchDepthZeroSuspected) {
    const coMs = refAnalysis.forensics.checkoutStepMs ?? 15_000;
    const secs = round2(Math.max(0, coMs - 4_000) / 1000);
    rawItems.push({
      id: "PLAYBOOK-GIT-DEPTH",
      category: "git",
      title: "Switch actions/checkout from fetch-depth: 0 to shallow clone",
      wallSecondsSavedPerRun: secs,
      monthlyComputeSavingsUsd: toMoUsd(secs),
      devHoursSavedPerMonth: toDevHrs(secs),
      effort: "low",
      risk: "low",
      evidence: `Non-shallow repo checkout took ${(coMs / 1000).toFixed(1)}s.`,
      action: "Set `fetch-depth: 1` (or `--filter=blob:none`) unless a later step explicitly needs full history.",
    });
  }

  // 6. Unused ephemeral NVMe /mnt (XRAY-011 / XRAY-008).
  if (refAnalysis.storage.hasUnusedEphemeralNvme && refAnalysis.vitalSigns.diskWriteMib >= 1024) {
    const secs = round2(Math.min(15, refAnalysis.vitalSigns.diskIoMs / 1000 * 0.3));
    rawItems.push({
      id: "PLAYBOOK-NVME",
      category: "storage",
      title: "Move build/tmp scratch directories onto ephemeral NVMe /mnt",
      wallSecondsSavedPerRun: secs,
      monthlyComputeSavingsUsd: toMoUsd(secs),
      devHoursSavedPerMonth: toDevHrs(secs),
      effort: "low",
      risk: "low",
      evidence: `Workspace wrote ${refAnalysis.vitalSigns.diskWriteMib} MiB onto virtual/SCSI root while /mnt NVMe sat idle.`,
      action: "Point `TMPDIR` and heavy build output directories under `/mnt/build`.",
    });
  }

  // 7. Runner provider alternative (lowest modeled compute).
  const cheapestThirdParty = providers.modeledProjections
    .filter(
      (p) =>
        !p.isHybridStayOnGithub &&
        p.provider !== refAnalysis.provider.provider &&
        p.provider !== "buildjet" &&
        p.monthlyDeltaVsCurrentUsd < -5,
    )
    .sort((a, b) => a.totalMonthlyUsd - b.totalMonthlyUsd)[0];
  if (cheapestThirdParty) {
    const secsSaved = round2(Math.max(0, -cheapestThirdParty.deltaMsVsCurrent / 1000));
    rawItems.push({
      id: "PLAYBOOK-PROVIDER",
      category: "provider",
      title: `Evaluate migrating compute to ${cheapestThirdParty.providerName}`,
      wallSecondsSavedPerRun: secsSaved,
      monthlyComputeSavingsUsd: round2(-cheapestThirdParty.monthlyDeltaVsCurrentUsd),
      devHoursSavedPerMonth: toDevHrs(secsSaved),
      effort: "medium",
      risk: "medium",
      evidence: `Modeled $${cheapestThirdParty.totalMonthlyUsd.toFixed(2)}/mo vs $${refAnalysis.provider.estimatedCostUsd * runsPerMonth > 0 ? (refAnalysis.provider.estimatedCostUsd * runsPerMonth).toFixed(2) : "0.00"}/mo baseline.`,
      action: "Run the matrix bake-off workflow from `compare_runner_providers` to measure empirically before changing production `runs-on` labels.",
    });
  }

  // Sort by reliability first, then apply optional goal preference or blended dollar/dev-hour score.
  const goalCategoryPriority: Partial<Record<AnalysisGoal, PlaybookItem["category"]>> = {
    evaluate_cache: "cache",
    rightsize_runners: "rightsizing",
    compare_providers: "provider",
  };
  const prioritizedCategory = options.goal ? goalCategoryPriority[options.goal] : undefined;

  rawItems.sort((a, b) => {
    if (a.category === "reliability" && b.category !== "reliability") return -1;
    if (b.category === "reliability" && a.category !== "reliability") return 1;
    if (options.goal === "reduce_cost") {
      return (
        b.monthlyComputeSavingsUsd - a.monthlyComputeSavingsUsd ||
        b.wallSecondsSavedPerRun - a.wallSecondsSavedPerRun
      );
    }
    if (options.goal === "speed_up_ci") {
      return (
        b.wallSecondsSavedPerRun - a.wallSecondsSavedPerRun ||
        b.monthlyComputeSavingsUsd - a.monthlyComputeSavingsUsd
      );
    }
    if (prioritizedCategory) {
      const aMatch = a.category === prioritizedCategory;
      const bMatch = b.category === prioritizedCategory;
      if (aMatch && !bMatch) return -1;
      if (bMatch && !aMatch) return 1;
    }
    const scoreA = a.monthlyComputeSavingsUsd + a.devHoursSavedPerMonth * (options.devHourlyRateUsd ?? 50);
    const scoreB = b.monthlyComputeSavingsUsd + b.devHoursSavedPerMonth * (options.devHourlyRateUsd ?? 50);
    return scoreB - scoreA || b.wallSecondsSavedPerRun - a.wallSecondsSavedPerRun;
  });

  const items: PlaybookItem[] = rawItems.map((it, idx) => ({ rank: idx + 1, ...it }));
  const top = items[0];
  const baseSummary = top
    ? `Generated ${items.length} ranked optimization(s) for ${runsPerMonth} runs/mo. Top priority: #1 ${top.title} (~${top.wallSecondsSavedPerRun}s/run, ~$${top.monthlyComputeSavingsUsd.toFixed(2)}/mo compute).`
    : "No major optimizations triggered; current job looks well-tuned.";
  const summary = options.goal ? `Goal (${options.goal}): ${baseSummary}` : baseSummary;

  return {
    reportsAnalyzed: reports.length,
    runsPerMonth,
    ...(options.goal ? { goal: options.goal } : {}),
    baselineWallSeconds: round2(refAnalysis.vitalSigns.wallMs / 1000),
    baselineMonthlyComputeUsd: round2(refAnalysis.provider.estimatedCostUsd * runsPerMonth),
    cacheVerdict: cache.verdict,
    sizingVerdict: sizing.verdict,
    items,
    summary,
  };
}
