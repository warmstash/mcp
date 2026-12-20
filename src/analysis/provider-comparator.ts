import type { LoadedReport } from "../schema/xray.js";
import { analyzeBuild, percentile, round2 } from "./build-analyzer.js";
import { getCpuSkuByKey, resolveCpuSku } from "./cpu-skus.js";
import {
  computeRunCostUsd,
  detectProviderFromReport,
  findClosestTier,
  getProviderSpec,
  normalizeArch,
  normalizeOs,
} from "./provider-catalog.js";
import { analyzeCacheOpportunity } from "./cache-advisor.js";

export interface CompareProvidersOptions {
  providers?: string[];
  runsPerMonth?: number;
  targetVcpus?: number;
  devHourlyRateUsd?: number;
  customRatesPerMin?: Record<string, number>;
  includeBenchmarkWorkflow?: boolean;
}

export interface EmpiricalProviderGroup {
  groupKey: string;
  provider: string;
  cpuSkuKey: string | null;
  vcpus: number;
  os: string;
  arch: string;
  runCount: number;
  wallMs: { p50: number; p90: number; mean: number; min: number; max: number; cvPct: number };
  coreSecondsMean: number;
  cpuStealAvgPct: number;
  peakMemMibMax: number;
  diskWriteMibMean: number;
  diskIoMsMean: number;
  netRxMibMean: number;
  netTxMibMean: number;
  queueDurationMsMean: number | null;
  costPerRunUsd: number;
  monthlyComputeUsd: number;
  speedupVsBaseline: number;
  perfPerDollarVsBaseline: number;
  stepMedians: Record<string, number>;
}

export interface EmpiricalStepWinner {
  stepName: string;
  fastestProvider: string;
  fastestMs: number;
  slowestProvider: string;
  slowestMs: number;
  deltaMs: number;
  deltaPct: number;
  byProviderMs: Record<string, number>;
}

export interface ModeledProviderProjection {
  provider: string;
  providerName: string;
  hostingModel: string;
  tierLabel: string;
  vcpus: number;
  ramGib: number;
  skuAssumed: string;
  projectedWallMs: { low: number; expected: number; high: number };
  deltaMsVsCurrent: number;
  deltaPctVsCurrent: number;
  costPerRunUsd: number;
  monthlyComputeUsd: number;
  monthlyWarmstashAddonUsd: number;
  totalMonthlyUsd: number;
  monthlyDeltaVsCurrentUsd: number;
  cacheNotes: string;
  tradeoffs: string;
  isHybridStayOnGithub?: boolean;
}

export interface ProviderComparisonResult {
  mode: "empirical" | "modeled" | "hybrid";
  runsPerMonth: number;
  baselineProvider: string;
  baselineWallMs: number;
  baselineMonthlyCostUsd: number;
  empiricalGroups: EmpiricalProviderGroup[];
  stepComparison: EmpiricalStepWinner[];
  modeledProjections: ModeledProviderProjection[];
  summary: string;
  recommendation: string;
  assumptions: string[];
  benchmarkWorkflowYaml?: string;
}

function stats(vals: number[]): { p50: number; p90: number; mean: number; min: number; max: number; cvPct: number } {
  if (vals.length === 0) {
    return { p50: 0, p90: 0, mean: 0, min: 0, max: 0, cvPct: 0 };
  }
  const sorted = [...vals].sort((a, b) => a - b);
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const variance =
    vals.length > 1
      ? vals.reduce((a, b) => a + (b - mean) ** 2, 0) / (vals.length - 1)
      : 0;
  const stdDev = Math.sqrt(variance);
  return {
    p50: Math.round(percentile(sorted, 50)),
    p90: Math.round(percentile(sorted, 90)),
    mean: Math.round(mean),
    min: Math.round(sorted[0] ?? 0),
    max: Math.round(sorted[sorted.length - 1] ?? 0),
    cvPct: mean > 0 ? round2((stdDev / mean) * 100) : 0,
  };
}

function buildBenchmarkWorkflowYaml(providers: string[]): string {
  const entries: Array<{ provider: string; label: string }> = [];
  const labelMap: Record<string, string> = {
    "github-hosted": "ubuntu-24.04",
    "github-hosted-arm": "ubuntu-24.04-arm",
    blacksmith: "blacksmith-4vcpu-ubuntu-2404",
    namespace: "nscloud-ubuntu-2404-4x16",
    warpbuild: "warp-ubuntu-latest-x64-4x",
    ubicloud: "ubicloud-standard-4",
    depot: "depot-ubuntu-24.04-4",
    tenki: "tenki-ubuntu-2404-4",
  };
  for (const p of providers) {
    const label = labelMap[p];
    if (label) {
      entries.push({ provider: p, label });
    }
  }
  if (entries.length < 2) {
    entries.push(
      { provider: "github-hosted", label: "ubuntu-24.04" },
      { provider: "blacksmith", label: "blacksmith-4vcpu-ubuntu-2404" },
      { provider: "ubicloud", label: "ubicloud-standard-4" },
    );
  }
  const matrixLines = entries
    .map((e) => `          - provider: ${e.provider}\n            runs_on: ${e.label}`)
    .join("\n");

  return `name: Runner Provider Bake-Off (X-Ray)

on:
  workflow_dispatch:

permissions:
  contents: read
  actions: read

jobs:
  bakeoff:
    name: "Bake-Off (\${{ matrix.provider }})"
    runs-on: \${{ matrix.runs_on }}
    strategy:
      fail-fast: false
      matrix:
        include:
${matrixLines}
    steps:
      - uses: actions/checkout@v4
      - uses: warmstash/xray@v1
        with:
          artifact-name: xray-\${{ matrix.provider }}
          artifact-retention-days: 7
      - name: Record provider annotation
        run: xray annotate "runner_provider=\${{ matrix.provider }}" || true
      # Replace with your real install/build/test steps:
      - name: Build
        run: echo "Run your CI build here"
      - name: Test
        run: echo "Run your CI tests here"
`;
}

export function compareRunnerProviders(
  reports: LoadedReport[],
  options: CompareProvidersOptions = {},
): ProviderComparisonResult {
  if (reports.length === 0) {
    throw new Error("At least one X-Ray report is required to compare runner providers.");
  }

  const runsPerMonth = Math.max(1, options.runsPerMonth ?? 500);
  const customRates = options.customRatesPerMin ?? {};

  // Group reports for empirical comparison (keeping OS distinct so Linux/macOS/Windows never merge).
  const groupsMap = new Map<string, LoadedReport[]>();
  for (const loaded of reports) {
    const det = detectProviderFromReport(loaded.report, loaded.enrichment);
    const hw = loaded.report.hardware;
    const os = normalizeOs(hw.os_family);
    const arch = normalizeArch(hw.arch);
    const key = `${det.provider}|${os}|${hw.cpu_sku_key ?? "unknown"}|${hw.logical_cpus}|${arch}`;
    const bucket = groupsMap.get(key);
    if (bucket) bucket.push(loaded);
    else groupsMap.set(key, [loaded]);
  }

  const analysesByReport = new Map(
    reports.map((l) => {
      const det = detectProviderFromReport(l.report, l.enrichment);
      return [l.id, analyzeBuild(l, customRates[det.provider])];
    }),
  );

  const empiricalGroupsRaw = Array.from(groupsMap.entries()).map(([groupKey, items]) => {
    const [provider = "unknown", os = "linux", skuRaw = "unknown", vcpusRaw = "1", arch = "x86_64"] =
      groupKey.split("|");
    const vcpus = Number.parseInt(vcpusRaw, 10) || 1;
    const analyses = items.map((i) => analysesByReport.get(i.id)!);
    const wall = stats(analyses.map((a) => a.vitalSigns.wallMs));
    const queueVals = analyses
      .map((a) => a.identity.queueDurationMs)
      .filter((v): v is number => v !== null && v !== undefined);
    const avgCost = analyses.reduce((a, b) => a + b.provider.estimatedCostUsd, 0) / analyses.length;

    const stepMap = new Map<string, number[]>();
    for (const item of items) {
      for (const st of item.report.steps) {
        if (st.skipped || st.duration_ms < 1000) continue;
        const arr = stepMap.get(st.name);
        if (arr) arr.push(st.duration_ms);
        else stepMap.set(st.name, [st.duration_ms]);
      }
    }
    const stepMedians: Record<string, number> = {};
    for (const [name, vals] of stepMap.entries()) {
      stepMedians[name] = Math.round(percentile([...vals].sort((a, b) => a - b), 50));
    }

    return {
      groupKey,
      provider,
      cpuSkuKey: skuRaw === "unknown" ? null : skuRaw,
      vcpus,
      os,
      arch,
      runCount: items.length,
      wallMs: wall,
      coreSecondsMean: round2(
        analyses.reduce((a, b) => a + b.vitalSigns.coreSeconds, 0) / analyses.length,
      ),
      cpuStealAvgPct: round2(
        analyses.reduce((a, b) => a + b.vitalSigns.avgCpuStealPct, 0) / analyses.length,
      ),
      peakMemMibMax: analyses.reduce((m, b) => Math.max(m, b.vitalSigns.peakMemUsedMib), 0),
      diskWriteMibMean: round2(
        analyses.reduce((a, b) => a + b.vitalSigns.diskWriteMib, 0) / analyses.length,
      ),
      diskIoMsMean: Math.round(
        analyses.reduce((a, b) => a + b.vitalSigns.diskIoMs, 0) / analyses.length,
      ),
      netRxMibMean: round2(
        analyses.reduce((a, b) => a + b.vitalSigns.netRxMib, 0) / analyses.length,
      ),
      netTxMibMean: round2(
        analyses.reduce((a, b) => a + b.vitalSigns.netTxMib, 0) / analyses.length,
      ),
      queueDurationMsMean:
        queueVals.length > 0
          ? Math.round(queueVals.reduce((a, b) => a + b, 0) / queueVals.length)
          : null,
      costPerRunUsd: Number(avgCost.toFixed(6)),
      monthlyComputeUsd: round2(avgCost * runsPerMonth),
      speedupVsBaseline: 1,
      perfPerDollarVsBaseline: 1,
      stepMedians,
    };
  });

  const uniqueProviders = new Set(empiricalGroupsRaw.map((g) => g.provider));
  const baselineGroup =
    empiricalGroupsRaw.find((g) => g.provider === "github-hosted") ??
    [...empiricalGroupsRaw].sort((a, b) => b.wallMs.p50 - a.wallMs.p50)[0]!;

  const empiricalGroups: EmpiricalProviderGroup[] = empiricalGroupsRaw
    .map((g) => {
      const speedup =
        g.wallMs.p50 > 0 && baselineGroup.wallMs.p50 > 0
          ? round2(baselineGroup.wallMs.p50 / g.wallMs.p50)
          : 1;
      const costRatio =
        baselineGroup.costPerRunUsd > 0 && g.costPerRunUsd > 0
          ? g.costPerRunUsd / baselineGroup.costPerRunUsd
          : 1;
      return {
        ...g,
        speedupVsBaseline: speedup,
        perfPerDollarVsBaseline: round2(speedup / Math.max(0.01, costRatio)),
      };
    })
    .sort((a, b) => a.wallMs.p50 - b.wallMs.p50);

  // Align steps empirically across groups.
  const stepComparison: EmpiricalStepWinner[] = [];
  if (empiricalGroups.length >= 2) {
    const allStepNames = new Set<string>();
    for (const g of empiricalGroups) {
      for (const name of Object.keys(g.stepMedians)) allStepNames.add(name);
    }
    for (const name of allStepNames) {
      const byProviderMs: Record<string, number> = {};
      let fastest: { label: string; ms: number } | null = null;
      let slowest: { label: string; ms: number } | null = null;
      for (const g of empiricalGroups) {
        const ms = g.stepMedians[name];
        if (ms === undefined) continue;
        const label = `${g.provider} (${g.vcpus}c${g.cpuSkuKey ? ` ${g.cpuSkuKey}` : ""})`;
        byProviderMs[label] = ms;
        if (!fastest || ms < fastest.ms) fastest = { label, ms };
        if (!slowest || ms > slowest.ms) slowest = { label, ms };
      }
      if (fastest && slowest && Object.keys(byProviderMs).length >= 2) {
        const deltaMs = slowest.ms - fastest.ms;
        stepComparison.push({
          stepName: name,
          fastestProvider: fastest.label,
          fastestMs: fastest.ms,
          slowestProvider: slowest.label,
          slowestMs: slowest.ms,
          deltaMs,
          deltaPct: slowest.ms > 0 ? round2((deltaMs / slowest.ms) * 100) : 0,
          byProviderMs,
        });
      }
    }
    stepComparison.sort((a, b) => b.deltaMs - a.deltaMs);
  }

  // What-if modeling from baseline representative report.
  const refLoaded =
    reports.find(
      (l) => detectProviderFromReport(l.report, l.enrichment).provider === baselineGroup.provider,
    ) ?? reports[0]!;
  const refAnalysis = analysesByReport.get(refLoaded.id)!;
  const refSku = resolveCpuSku(refLoaded.report.hardware) ?? getCpuSkuByKey("epyc-7763")!;
  const refCpus = Math.max(1, refLoaded.report.hardware.logical_cpus);
  const targetVcpus = options.targetVcpus ?? refCpus;
  const refRootTransport =
    refLoaded.report.storage.mounts.find((m) => m.path === "/")?.transport ?? "scsi_or_virtual";

  const requestedProviders = options.providers?.length
    ? options.providers
    : [
        "github-hosted",
        "github-hosted-arm",
        "blacksmith",
        "namespace",
        "warpbuild",
        "ubicloud",
        "runs-on",
        "depot",
        "tenki",
      ];

  const cacheAdvice = analyzeCacheOpportunity([refLoaded], {
    runsPerMonth,
    devHourlyRateUsd: options.devHourlyRateUsd,
    customRatePerMin: customRates[baselineGroup.provider],
  });

  const modeledProjections: ModeledProviderProjection[] = [];

  for (const rawPid of requestedProviders) {
    const isArmVariant = rawPid === "github-hosted-arm";
    const providerId = isArmVariant ? "github-hosted" : rawPid;
    const spec = getProviderSpec(providerId);
    const tier = findClosestTier(
      providerId,
      targetVcpus,
      isArmVariant ? "arm64" : normalizeArch(refLoaded.report.hardware.arch),
      normalizeOs(refLoaded.report.hardware.os_family),
    );
    const targetSku = getCpuSkuByKey(tier.defaultSkuKey) ?? refSku;

    // Decompose every step into single-thread, multi-thread, disk I/O, and network/fixed.
    let projectedMs = 0;
    const activeSteps = refLoaded.report.steps.filter((s) => !s.skipped);
    let accountedMs = 0;
    for (const st of activeSteps) {
      accountedMs += st.duration_ms;
      if (st.bottleneck_badge === "network_mirror_bound" || st.bottleneck_badge === "idle_external_wait") {
        projectedMs += st.duration_ms;
      } else if (st.bottleneck_badge === "disk_io_bound") {
        const diskFactor =
          refRootTransport === "scsi_or_virtual" && tier.diskTransport === "nvme" ? 0.72 : 1.0;
        projectedMs += st.duration_ms * diskFactor;
      } else if (st.bottleneck_badge === "cpu_saturated_multi") {
        const coreRatio = tier.vcpus / refCpus;
        const coreSpeedup =
          coreRatio > 1 ? 1 + (coreRatio - 1) * 0.78 : Math.max(0.35, coreRatio);
        const skuSpeedup = targetSku.multiThreadIndex / refSku.multiThreadIndex;
        const totalSpeedup = Math.max(0.3, coreSpeedup * skuSpeedup);
        projectedMs += st.duration_ms * (0.12 + 0.88 / totalSpeedup);
      } else if (st.bottleneck_badge === "single_core_bound") {
        const skuSpeedup = targetSku.singleThreadIndex / refSku.singleThreadIndex;
        projectedMs += st.duration_ms * (0.15 + 0.85 / Math.max(0.4, skuSpeedup));
      } else {
        const skuSpeedup = targetSku.singleThreadIndex / refSku.singleThreadIndex;
        projectedMs += st.duration_ms * (0.45 + 0.55 / Math.max(0.5, skuSpeedup));
      }
    }
    const leftover = Math.max(0, refLoaded.report.run_context.job_duration_ms - accountedMs);
    projectedMs += leftover;

    const expected = Math.round(projectedMs);
    const cost = computeRunCostUsd(expected, providerId, tier, customRates[rawPid]);
    const monthlyComputeUsd = round2(cost.costUsd * runsPerMonth);

    modeledProjections.push({
      provider: rawPid,
      providerName: isArmVariant ? "GitHub-Hosted (ARM64)" : spec.name,
      hostingModel: spec.hostingModel,
      tierLabel: tier.label,
      vcpus: tier.vcpus,
      ramGib: tier.ramGib,
      skuAssumed: targetSku.skuKey,
      projectedWallMs: {
        low: Math.round(expected * 0.84),
        expected,
        high: Math.round(expected * 1.18),
      },
      deltaMsVsCurrent: expected - baselineGroup.wallMs.p50,
      deltaPctVsCurrent:
        baselineGroup.wallMs.p50 > 0
          ? round2(((expected - baselineGroup.wallMs.p50) / baselineGroup.wallMs.p50) * 100)
          : 0,
      costPerRunUsd: cost.costUsd,
      monthlyComputeUsd,
      monthlyWarmstashAddonUsd: 0,
      totalMonthlyUsd: monthlyComputeUsd,
      monthlyDeltaVsCurrentUsd: round2(monthlyComputeUsd - baselineGroup.monthlyComputeUsd),
      cacheNotes: spec.cacheNotes,
      tradeoffs:
        spec.hostingModel === "github-managed"
          ? "Zero migration, GitHub OIDC perimeter preserved, bundled minutes/enterprise billing."
          : spec.hostingModel === "byoc-aws"
            ? "Data stays in your AWS VPC; requires CloudFormation/IAM setup + software license."
            : "Requires migrating runs-on labels, OIDC trust/allowlists, and vendor billing.",
    });
  }

  // Always include the zero-migration hybrid alternative: stay on GitHub-hosted + WarmStash Cache.
  const ghTier = findClosestTier(
    "github-hosted",
    targetVcpus,
    normalizeArch(refLoaded.report.hardware.arch),
    normalizeOs(refLoaded.report.hardware.os_family),
  );
  const savedMs = cacheAdvice.estimatedSavings.expectedSecondsPerRun * 1000;
  const hybridExpectedMs = Math.max(
    10_000,
    Math.round(refLoaded.report.run_context.job_duration_ms - savedMs),
  );
  const hybridCompute = computeRunCostUsd(
    hybridExpectedMs,
    "github-hosted",
    ghTier,
    customRates["github-hosted"],
  );
  const hybridComputeMo = round2(hybridCompute.costUsd * runsPerMonth);
  const wsAddonMo = cacheAdvice.recommendedWarmstashTier.monthlyPriceUsd;
  const hybridTotalMo = round2(hybridComputeMo + wsAddonMo);

  modeledProjections.push({
    provider: "github-hosted+warmstash",
    providerName: "GitHub-Hosted + WarmStash Cache (No Migration)",
    hostingModel: "github-managed",
    tierLabel: `${ghTier.label} + warmstash/cache@v1 (${cacheAdvice.recommendedWarmstashTier.name})`,
    vcpus: ghTier.vcpus,
    ramGib: ghTier.ramGib,
    skuAssumed: refAnalysis.hardware.cpuSkuKey ?? refSku.skuKey,
    projectedWallMs: {
      low: Math.max(10_000, Math.round(refLoaded.report.run_context.job_duration_ms - cacheAdvice.estimatedSavings.expectedSecondsPerRun * 1200)),
      expected: hybridExpectedMs,
      high: Math.max(10_000, Math.round(refLoaded.report.run_context.job_duration_ms - cacheAdvice.estimatedSavings.conservativeSecondsPerRun * 1000)),
    },
    deltaMsVsCurrent: hybridExpectedMs - baselineGroup.wallMs.p50,
    deltaPctVsCurrent:
      baselineGroup.wallMs.p50 > 0
        ? round2(((hybridExpectedMs - baselineGroup.wallMs.p50) / baselineGroup.wallMs.p50) * 100)
        : 0,
    costPerRunUsd: hybridCompute.costUsd,
    monthlyComputeUsd: hybridComputeMo,
    monthlyWarmstashAddonUsd: wsAddonMo,
    totalMonthlyUsd: hybridTotalMo,
    monthlyDeltaVsCurrentUsd: round2(hybridTotalMo - baselineGroup.monthlyComputeUsd),
    cacheNotes: "In-kernel EROFS + OverlayFS instant CoW mount, clean-dirs git mtime preservation, $0 egress, 1-commit revert.",
    tradeoffs: "Zero runner migration or lock-in; keeps GitHub billing, security posture, and OIDC boundaries.",
    isHybridStayOnGithub: true,
  });

  const hasMultipleEmpirical = uniqueProviders.size >= 2 || empiricalGroups.length >= 2;
  const mode: ProviderComparisonResult["mode"] = hasMultipleEmpirical
    ? "hybrid"
    : "modeled";

  const cheapestActive = [...modeledProjections]
    .filter((p) => p.provider !== "buildjet")
    .sort((a, b) => a.totalMonthlyUsd - b.totalMonthlyUsd)[0];
  const fastestEmpirical = empiricalGroups[0];

  const summary = hasMultipleEmpirical && fastestEmpirical
    ? `Empirical comparison across ${empiricalGroups.length} provider/SKU group(s) (${reports.length} runs): fastest is ${fastestEmpirical.provider} (${fastestEmpirical.vcpus}c ${fastestEmpirical.cpuSkuKey ?? ""}) at ${(fastestEmpirical.wallMs.p50 / 1000).toFixed(1)}s p50 ($${fastestEmpirical.monthlyComputeUsd.toFixed(2)}/mo, ${fastestEmpirical.speedupVsBaseline}x vs baseline).`
    : `Single-provider workload modeled across ${modeledProjections.length} runner options (${runsPerMonth} runs/mo, baseline ${(baselineGroup.wallMs.p50 / 1000).toFixed(1)}s on ${baselineGroup.provider} at $${baselineGroup.monthlyComputeUsd.toFixed(2)}/mo).`;

  const recommendation =
    cacheAdvice.verdict === "HIGH_IMPACT_WARMSTASH_CANDIDATE" && cheapestActive
      ? `Before migrating runner fleets (or alongside low-cost runners like Ubicloud), benchmark staying on GitHub-hosted + warmstash/cache@v1 (est. ${(hybridExpectedMs / 1000).toFixed(1)}s, $${hybridTotalMo.toFixed(2)}/mo total, 1-commit revert). Lowest raw modeled monthly spend: ${cheapestActive.providerName} ($${cheapestActive.totalMonthlyUsd.toFixed(2)}/mo).`
      : cheapestActive
        ? `Lowest modeled monthly cost: ${cheapestActive.providerName} ($${cheapestActive.totalMonthlyUsd.toFixed(2)}/mo, est. ${(cheapestActive.projectedWallMs.expected / 1000).toFixed(1)}s/run). Run the generated bake-off workflow to verify empirically on your exact repo.`
        : "Run the generated matrix bake-off workflow to collect empirical multi-provider X-Ray reports.";

  return {
    mode,
    runsPerMonth,
    baselineProvider: baselineGroup.provider,
    baselineWallMs: baselineGroup.wallMs.p50,
    baselineMonthlyCostUsd: baselineGroup.monthlyComputeUsd,
    empiricalGroups,
    stepComparison: stepComparison.slice(0, 20),
    modeledProjections,
    summary,
    recommendation,
    assumptions: [
      "What-if projections decompose steps into single-thread, multi-thread, disk I/O (NVMe vs SCSI), and network/fixed time.",
      "Modeled wall-clock bounds show ±16–18% uncertainty; empirical measurements vary with cache warmth, region, and mirror latency.",
      "RunsOn estimates include EC2 Spot compute only and exclude RunsOn software license / VPC NAT gateway costs.",
      "Pricing reflects public catalog snapshot as of 2026-12; pass customRatesPerMin for negotiated enterprise rates.",
    ],
    benchmarkWorkflowYaml:
      options.includeBenchmarkWorkflow !== false
        ? buildBenchmarkWorkflowYaml(requestedProviders.slice(0, 5))
        : undefined,
  };
}
