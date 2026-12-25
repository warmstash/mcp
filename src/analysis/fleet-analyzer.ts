import type { LoadedReport } from "../schema/xray.js";
import { analyzeBuild, percentile, round2 } from "./build-analyzer.js";

export interface FleetDistributionItem {
  key: string;
  count: number;
  sharePct: number;
  medianWallMs: number;
  minWallMs: number;
  maxWallMs: number;
}

export interface FleetAnalysis {
  reportCount: number;
  totalWallMinutes: number;
  estimatedTotalCostUsd: number;
  wallMsSummary: { p50: number; p90: number; min: number; max: number; lotterySpreadPct: number };
  cpuSkuMix: FleetDistributionItem[];
  providerMix: FleetDistributionItem[];
  cloudProviderMix: FleetDistributionItem[];
  regionMix: FleetDistributionItem[];
  zoneMix: FleetDistributionItem[];
  cfColoMix: FleetDistributionItem[];
  archMix: FleetDistributionItem[];
  kernelMix: FleetDistributionItem[];
  diskTransportMix: FleetDistributionItem[];
  health: {
    failureCount: number;
    failureRatePct: number;
    lowRamIncidenceCount: number;
    lowDiskIncidenceCount: number;
    highCpuStealCount: number;
    linux700Count: number;
    swapUsedCount: number;
    oomKillCount: number;
    cgroupThrottledCount: number;
  };
  chronicBottlenecks: Array<{
    stepName: string;
    occurrences: number;
    medianDurationMs: number;
    totalSecondsLost: number;
    dominantBadge: string;
  }>;
  recurringFindings: Array<{
    id: string;
    title: string;
    severity: string;
    count: number;
    sharePct: number;
  }>;
  summary: string;
}

function buildDistribution(
  items: Array<{ key: string; wallMs: number }>,
  total: number,
): FleetDistributionItem[] {
  const map = new Map<string, number[]>();
  for (const item of items) {
    const arr = map.get(item.key);
    if (arr) arr.push(item.wallMs);
    else map.set(item.key, [item.wallMs]);
  }
  return Array.from(map.entries())
    .map(([key, vals]) => {
      const sorted = [...vals].sort((a, b) => a - b);
      return {
        key,
        count: vals.length,
        sharePct: round2((vals.length / total) * 100),
        medianWallMs: Math.round(percentile(sorted, 50)),
        minWallMs: Math.round(sorted[0] ?? 0),
        maxWallMs: Math.round(sorted[sorted.length - 1] ?? 0),
      };
    })
    .sort((a, b) => b.count - a.count || a.medianWallMs - b.medianWallMs);
}

export function analyzeFleet(reports: LoadedReport[]): FleetAnalysis {
  if (reports.length === 0) {
    throw new Error("At least one X-Ray report is required for fleet analysis.");
  }

  const analyses = reports.map((l) => analyzeBuild(l));
  const total = analyses.length;
  const walls = analyses.map((a) => a.vitalSigns.wallMs).sort((a, b) => a - b);
  const minW = walls[0] ?? 0;
  const maxW = walls[walls.length - 1] ?? 0;
  const lotterySpreadPct = minW > 0 ? round2(((maxW - minW) / minW) * 100) : 0;

  const cpuSkuMix = buildDistribution(
    analyses.map((a) => ({
      key: a.hardware.cpuSkuKey ?? a.hardware.cpuModel,
      wallMs: a.vitalSigns.wallMs,
    })),
    total,
  );
  const providerMix = buildDistribution(
    analyses.map((a) => ({ key: a.provider.provider, wallMs: a.vitalSigns.wallMs })),
    total,
  );
  const cloudProviderMix = buildDistribution(
    analyses.map((a) => ({
      key: a.placement?.cloud_provider ?? "unknown",
      wallMs: a.vitalSigns.wallMs,
    })),
    total,
  );
  const regionMix = buildDistribution(
    analyses.map((a) => ({
      key: a.placement?.region ?? "unknown",
      wallMs: a.vitalSigns.wallMs,
    })),
    total,
  );
  const zoneMix = buildDistribution(
    analyses.map((a) => ({
      key: a.placement?.availability_zone ?? "unknown",
      wallMs: a.vitalSigns.wallMs,
    })),
    total,
  );
  const cfColoMix = buildDistribution(
    analyses.map((a) => ({
      key: a.placement?.cf_colo ?? "unknown",
      wallMs: a.vitalSigns.wallMs,
    })),
    total,
  );
  const archMix = buildDistribution(
    analyses.map((a) => ({ key: a.hardware.arch, wallMs: a.vitalSigns.wallMs })),
    total,
  );
  const kernelMix = buildDistribution(
    analyses.map((a) => ({ key: a.hardware.kernelRelease, wallMs: a.vitalSigns.wallMs })),
    total,
  );
  const diskTransportMix = buildDistribution(
    analyses.map((a) => ({
      key: a.storage.mounts.find((m) => m.path === "/")?.transport ?? "unknown",
      wallMs: a.vitalSigns.wallMs,
    })),
    total,
  );

  let failureCount = 0;
  let lowRamIncidenceCount = 0;
  let lowDiskIncidenceCount = 0;
  let highCpuStealCount = 0;
  let linux700Count = 0;
  let swapUsedCount = 0;
  let oomKillCount = 0;
  let cgroupThrottledCount = 0;

  const stepStats = new Map<string, { durs: number[]; badges: Map<string, number> }>();
  const findingCounts = new Map<string, { id: string; title: string; severity: string; count: number }>();

  for (let i = 0; i < reports.length; i++) {
    const rep = reports[i]!;
    const a = analyses[i]!;
    if (a.identity.conclusion === "failure") failureCount += 1;
    if (a.vitalSigns.hasTimeSeries && a.vitalSigns.minMemAvailMib <= 1024) lowRamIncidenceCount += 1;
    if (a.storage.minRootAvailMib !== null && a.storage.minRootAvailMib <= 5120) {
      lowDiskIncidenceCount += 1;
    }
    if (a.vitalSigns.avgCpuStealPct >= 5.0 || a.vitalSigns.maxCpuStealPct >= 10.0) {
      highCpuStealCount += 1;
    }
    if (a.hardware.kernelRelease.startsWith("7.0.0")) linux700Count += 1;
    if (a.vitalSigns.peakSwapUsedMib >= 256) swapUsedCount += 1;
    const sampleOoms = rep.report.samples.reduce(
      (sum, s) => sum + (s.oom_kills_delta ?? 0),
      0,
    );
    const hasOom =
      sampleOoms > 0 ||
      (rep.report.failure_autopsy?.kernel_oom_kills ?? 0) > 0 ||
      (rep.report.failure_autopsy?.cgroup_oom_kills ?? 0) > 0 ||
      (rep.report.cgroup?.mem_oom_kill_events ?? 0) > 0;
    if (hasOom) oomKillCount += 1;
    if ((rep.report.cgroup?.cpu_throttled_ms ?? 0) > 0) cgroupThrottledCount += 1;

    for (const st of rep.report.steps) {
      if (st.skipped || st.duration_ms < 3000) continue;
      const cur = stepStats.get(st.name) ?? { durs: [], badges: new Map<string, number>() };
      cur.durs.push(st.duration_ms);
      cur.badges.set(st.bottleneck_badge, (cur.badges.get(st.bottleneck_badge) ?? 0) + 1);
      stepStats.set(st.name, cur);
    }

    for (const f of rep.report.findings) {
      const k = `${f.id}|${f.title}`;
      const cur = findingCounts.get(k);
      if (cur) cur.count += 1;
      else findingCounts.set(k, { id: f.id, title: f.title, severity: f.severity, count: 1 });
    }
  }

  const chronicBottlenecks = Array.from(stepStats.entries())
    .map(([stepName, data]) => {
      const totalSecondsLost = round2(data.durs.reduce((a, b) => a + b, 0) / 1000);
      const dominantBadge =
        Array.from(data.badges.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "none";
      return {
        stepName,
        occurrences: data.durs.length,
        medianDurationMs: Math.round(percentile([...data.durs].sort((a, b) => a - b), 50)),
        totalSecondsLost,
        dominantBadge,
      };
    })
    .sort((a, b) => b.totalSecondsLost - a.totalSecondsLost)
    .slice(0, 10);

  const recurringFindings = Array.from(findingCounts.values())
    .map((f) => ({
      ...f,
      sharePct: round2((f.count / total) * 100),
    }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));

  const totalWallMinutes = round2(
    analyses.reduce((acc, a) => acc + a.vitalSigns.wallMs, 0) / 60_000,
  );
  const estimatedTotalCostUsd = round2(
    analyses.reduce((acc, a) => acc + a.provider.estimatedCostUsd, 0),
  );

  const summary =
    `Analyzed ${total} run(s) across ${cpuSkuMix.length} CPU SKU(s) and ${providerMix.length} provider(s). ` +
    `p50 wall ${(percentile(walls, 50) / 1000).toFixed(1)}s, p90 ${(percentile(walls, 90) / 1000).toFixed(1)}s, spread ${lotterySpreadPct}%. ` +
    `Failures: ${failureCount}/${total}; high CPU steal: ${highCpuStealCount}; Linux 7.0.0: ${linux700Count}.`;

  return {
    reportCount: total,
    totalWallMinutes,
    estimatedTotalCostUsd,
    wallMsSummary: {
      p50: Math.round(percentile(walls, 50)),
      p90: Math.round(percentile(walls, 90)),
      min: Math.round(minW),
      max: Math.round(maxW),
      lotterySpreadPct,
    },
    cpuSkuMix,
    providerMix,
    cloudProviderMix,
    regionMix,
    zoneMix,
    cfColoMix,
    archMix,
    kernelMix,
    diskTransportMix,
    health: {
      failureCount,
      failureRatePct: round2((failureCount / total) * 100),
      lowRamIncidenceCount,
      lowDiskIncidenceCount,
      highCpuStealCount,
      linux700Count,
      swapUsedCount,
      oomKillCount,
      cgroupThrottledCount,
    },
    chronicBottlenecks,
    recurringFindings,
    summary,
  };
}
