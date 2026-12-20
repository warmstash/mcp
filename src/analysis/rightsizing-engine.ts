import type { LoadedReport } from "../schema/xray.js";
import { round2 } from "./build-analyzer.js";
import {
  computeRunCostUsd,
  detectProviderFromReport,
  findClosestTier,
  getProviderSpec,
  normalizeArch,
  normalizeOs,
  type RunnerTierSpec,
} from "./provider-catalog.js";

export type SizingVerdict =
  | "DOWNSIZE_RECOMMENDED"
  | "UPSIZE_RECOMMENDED"
  | "KEEP_CURRENT"
  | "FIX_BOTTLENECK_FIRST"
  | "UPGRADE_RAM_FOR_OOM_SAFETY";

export interface SizingOptions {
  targetProvider?: string;
  runsPerMonth?: number;
  devHourlyRateUsd?: number;
  customRatePerMin?: number;
}

export interface CandidateTierProjection {
  tierId: string;
  label: string;
  provider: string;
  arch: "x86_64" | "arm64";
  vcpus: number;
  ramGib: number;
  diskGib: number;
  feasible: boolean;
  risk: "none" | "oom_risk" | "disk_full_risk" | "high_contention";
  riskReason?: string;
  isCurrentSize: boolean;
  estimatedWallMs: {
    optimistic: number;
    realistic: number;
    conservative: number;
  };
  wallDeltaMs: number;
  wallDeltaPct: number;
  costPerRunUsd: number;
  monthlyComputeCostUsd: number;
  monthlyComputeDeltaUsd: number;
  monthlyDevHoursDelta: number;
  monthlyBlendedDeltaUsd: number | null;
  billingGranularity: string;
}

export interface StepSizingImpact {
  name: string;
  bucket: string;
  currentDurationMs: number;
  avgActiveCores: number;
  parallelFraction: number;
  projected2xLargerMs: number;
  projectedHalfSmallerMs: number;
  bottleneckNote: string;
}

export interface SizingAnalysis {
  reportsAnalyzed: number;
  currentProvider: string;
  currentVcpus: number;
  currentRamGib: number;
  currentWallMs: number;
  currentCostPerRunUsd: number;
  currentMonthlyComputeUsd: number;
  runsPerMonth: number;
  requiredRamMib: number;
  requiredDiskMib: number;
  peakMemObservedMib: number;
  peakSwapObservedMib: number;
  avgActiveCores: number;
  p95ActiveCores: number;
  parallelizableWallFraction: number;
  singleCoreWallFraction: number;
  fixedNonCpuWallFraction: number;
  verdict: SizingVerdict;
  verdictSummary: string;
  recommendedTier: CandidateTierProjection | null;
  candidates: CandidateTierProjection[];
  stepImpacts: StepSizingImpact[];
  assumptions: string[];
}

function upscaleEfficiency(ratio: number): number {
  if (ratio <= 1) return 1.0;
  if (ratio <= 2) return 0.85;
  if (ratio <= 4) return 0.72;
  if (ratio <= 8) return 0.60;
  return 0.50;
}

function classifyStepParallelism(
  step: LoadedReport["report"]["steps"][number],
  currentCpus: number,
  samples: LoadedReport["report"]["samples"],
): { parallelFrac: number; singleFrac: number; fixedFrac: number } {
  const stepSamples = samples.filter((s) => s.t_ms >= step.start_ms && s.t_ms <= step.end_ms);
  if (stepSamples.length >= 2) {
    let par = 0;
    let single = 0;
    let fixed = 0;
    for (const s of stepSamples) {
      if (s.active_cores >= Math.max(1.8, currentCpus * 0.55)) {
        par += 1;
      } else if (s.active_cores >= 0.65) {
        single += 1;
      } else {
        fixed += 1;
      }
    }
    const n = stepSamples.length;
    return {
      parallelFrac: par / n,
      singleFrac: single / n,
      fixedFrac: fixed / n,
    };
  }

  // Fallback when samples are absent.
  if (step.bottleneck_badge === "cpu_saturated_multi") {
    return { parallelFrac: 0.8, singleFrac: 0.1, fixedFrac: 0.1 };
  }
  if (step.bottleneck_badge === "single_core_bound") {
    return { parallelFrac: 0.05, singleFrac: 0.85, fixedFrac: 0.1 };
  }
  if (
    step.bottleneck_badge === "network_mirror_bound" ||
    step.bottleneck_badge === "idle_external_wait" ||
    step.bottleneck_badge === "disk_io_bound"
  ) {
    return { parallelFrac: 0.05, singleFrac: 0.15, fixedFrac: 0.8 };
  }
  if (currentCpus >= 2 && step.avg_active_cores >= currentCpus * 0.65) {
    return { parallelFrac: 0.65, singleFrac: 0.2, fixedFrac: 0.15 };
  }
  return { parallelFrac: 0.15, singleFrac: 0.45, fixedFrac: 0.4 };
}

function projectDurationForCpus(
  loaded: LoadedReport,
  targetCpus: number,
  efficiencyMultiplier = 1.0,
): { wallMs: number; stepImpacts?: Map<string, number> } {
  const r = loaded.report;
  const currentCpus = Math.max(1, r.hardware.logical_cpus);
  const currentWallMs = Math.max(1, r.run_context.job_duration_ms);
  if (targetCpus === currentCpus) {
    return { wallMs: currentWallMs };
  }

  const samples = r.samples;
  const intervalMs = Math.max(1, r.collector_meta.sample_interval_ms);

  // Sample-by-sample physics model when samples exist, weighted by actual timestamp spans
  // so dropped or downsampled traces still model the full job wall clock accurately.
  if (samples.length >= 3) {
    let simulatedMs = 0;
    let totalWeightMs = 0;

    for (let i = 0; i < samples.length; i++) {
      const s = samples[i]!;
      const prevT = i > 0 ? (samples[i - 1]?.t_ms ?? 0) : 0;
      const dtRaw = i > 0 ? s.t_ms - prevT : Math.max(intervalMs, s.t_ms);
      const weightMs = dtRaw > 0 && dtRaw <= 30_000 ? dtRaw : intervalMs;
      totalWeightMs += weightMs;

      if (targetCpus > currentCpus) {
        const satThreshold = Math.max(1.5, currentCpus * 0.65);
        if (s.active_cores >= satThreshold) {
          const ratio = targetCpus / currentCpus;
          const eff = Math.min(0.95, upscaleEfficiency(ratio) * efficiencyMultiplier);
          const speedup = 1 + (ratio - 1) * eff;
          // Bound scaling slightly when I/O wait dominates the tick.
          const ioNonScalable = Math.min(0.6, s.cpu_iowait_pct / 100);
          const tickScale = ioNonScalable + (1 - ioNonScalable) / speedup;
          simulatedMs += weightMs * tickScale;
        } else {
          simulatedMs += weightMs;
        }
      } else {
        // Downsizing: stretch ticks whose concurrency exceeds target capacity * 0.90.
        const effectiveCap = Math.max(0.9, targetCpus * 0.90);
        if (s.active_cores > effectiveCap) {
          const stretch = (s.active_cores / effectiveCap) / Math.max(0.5, efficiencyMultiplier);
          simulatedMs += weightMs * Math.max(1, stretch);
        } else {
          simulatedMs += weightMs;
        }
      }
    }
    const unmodeledMs = Math.max(0, currentWallMs - totalWeightMs);
    return { wallMs: Math.round(simulatedMs + unmodeledMs) };
  }

  // Fallback step-level Amdahl model when 1 Hz samples are empty.
  const activeSteps = r.steps.filter((s) => !s.skipped);
  if (activeSteps.length === 0) {
    return { wallMs: currentWallMs };
  }
  let sumProjected = 0;
  let sumCurrent = 0;
  for (const st of activeSteps) {
    sumCurrent += st.duration_ms;
    const cls = classifyStepParallelism(st, currentCpus, []);
    if (targetCpus > currentCpus) {
      const ratio = targetCpus / currentCpus;
      const eff = Math.min(0.95, upscaleEfficiency(ratio) * efficiencyMultiplier);
      const speedup = 1 + (ratio - 1) * eff;
      sumProjected += st.duration_ms * (1 - cls.parallelFrac + cls.parallelFrac / speedup);
    } else {
      const cap = Math.max(0.9, targetCpus * 0.90);
      const stretch = st.avg_active_cores > cap ? st.avg_active_cores / cap : 1.0;
      sumProjected += st.duration_ms * (1 - cls.parallelFrac + cls.parallelFrac * stretch);
    }
  }
  const leftover = Math.max(0, currentWallMs - sumCurrent);
  return { wallMs: Math.round(sumProjected + leftover) };
}

export function analyzeMachineSizing(
  reports: LoadedReport[],
  options: SizingOptions = {},
): SizingAnalysis {
  if (reports.length === 0) {
    throw new Error("At least one X-Ray report is required for machine sizing analysis.");
  }

  const runsPerMonth = Math.max(1, options.runsPerMonth ?? 500);
  const ref = reports[0]!;
  const detected = detectProviderFromReport(ref.report, ref.enrichment);
  const targetProvider = options.targetProvider ?? detected.provider;
  const providerSpec = getProviderSpec(targetProvider);
  const currentArch = normalizeArch(ref.report.hardware.arch);
  const currentOs = normalizeOs(ref.report.hardware.os_family);
  const currentVcpus = Math.max(1, ref.report.hardware.logical_cpus);
  const currentRamGib = round2(ref.report.hardware.mem_total_mib / 1024);

  const avgWallMs = Math.round(
    reports.reduce((acc, l) => acc + l.report.run_context.job_duration_ms, 0) / reports.length,
  );
  const currentTier = findClosestTier(detected.provider, currentVcpus, currentArch, currentOs);
  const currentCost = computeRunCostUsd(
    avgWallMs,
    detected.provider,
    currentTier,
    options.customRatePerMin,
  );

  // Aggregate safety ceilings across all provided reports (worst-case peak wins!).
  let peakMemObserved = 0;
  let peakSwapObserved = 0;
  let maxDiskUsedMib = 0;
  let psiMemPressureSeen = false;
  let totalAvgCores = 0;
  const allSampleCores: number[] = [];

  for (const loaded of reports) {
    const r = loaded.report;
    for (const s of r.samples) {
      if (s.mem_used_mib > peakMemObserved) peakMemObserved = s.mem_used_mib;
      if (s.swap_used_mib > peakSwapObserved) peakSwapObserved = s.swap_used_mib;
      if ((s.psi_mem_full_pct ?? 0) >= 2.0) psiMemPressureSeen = true;
      allSampleCores.push(s.active_cores);
    }
    if (r.samples.length === 0) {
      const m = r.steps.reduce((acc, s) => Math.max(acc, s.peak_mem_used_mib), 0);
      if (m > peakMemObserved) peakMemObserved = m;
    }
    const rootMount = r.storage.mounts.find((m) => m.path === "/");
    if (rootMount && rootMount.total_mib > 0) {
      const used = Math.max(0, rootMount.total_mib - rootMount.min_avail_mib);
      if (used > maxDiskUsedMib) maxDiskUsedMib = used;
    }
    const repAvg =
      r.samples.length > 0
        ? r.samples.reduce((a, s) => a + s.active_cores, 0) / r.samples.length
        : r.steps.reduce((a, s) => a + s.cpu_core_seconds, 0) /
          Math.max(1, r.run_context.job_duration_ms / 1000);
    totalAvgCores += repAvg;
  }

  allSampleCores.sort((a, b) => a - b);
  const avgActiveCores = round2(totalAvgCores / reports.length);
  const p95ActiveCores =
    allSampleCores.length > 0
      ? round2(
          allSampleCores[
            Math.min(allSampleCores.length - 1, Math.ceil(allSampleCores.length * 0.95) - 1)
          ] ?? 0,
        )
      : avgActiveCores;

  // Hard OOM / Disk safety requirements.
  const requiredRamMib = Math.round((peakMemObserved + peakSwapObserved) * 1.2 + 512);
  const requiredDiskMib = Math.round(maxDiskUsedMib * 1.15);

  // Decompose wall-clock into parallel / single-core / fixed fractions from representative report.
  const activeSteps = ref.report.steps.filter((s) => !s.skipped);
  let parMs = 0;
  let singleMs = 0;
  let fixedMs = 0;
  const stepImpacts: StepSizingImpact[] = [];

  for (const st of activeSteps) {
    const cls = classifyStepParallelism(st, currentVcpus, ref.report.samples);
    parMs += st.duration_ms * cls.parallelFrac;
    singleMs += st.duration_ms * cls.singleFrac;
    fixedMs += st.duration_ms * cls.fixedFrac;

    const up2x = st.duration_ms * (1 - cls.parallelFrac + cls.parallelFrac / (1 + 0.85));
    const halfCap = Math.max(0.9, (currentVcpus / 2) * 0.9);
    const downStretch = st.avg_active_cores > halfCap ? st.avg_active_cores / halfCap : 1;
    const downHalf = st.duration_ms * (1 - cls.parallelFrac + cls.parallelFrac * downStretch);

    let note = "Balanced / lightly loaded";
    if (cls.parallelFrac >= 0.5) note = "Scales well with more vCPUs";
    else if (cls.singleFrac >= 0.55) note = "Single-core bound — core scaling yields minimal gain";
    else if (cls.fixedFrac >= 0.55) note = "I/O, network, or fixed wait — core count insensitive";

    if (st.duration_ms >= 3000) {
      stepImpacts.push({
        name: st.name,
        bucket: st.bucket,
        currentDurationMs: st.duration_ms,
        avgActiveCores: st.avg_active_cores,
        parallelFraction: round2(cls.parallelFrac),
        projected2xLargerMs: Math.round(up2x),
        projectedHalfSmallerMs: Math.round(downHalf),
        bottleneckNote: note,
      });
    }
  }
  stepImpacts.sort((a, b) => b.currentDurationMs - a.currentDurationMs);

  const fracDenom = Math.max(1, parMs + singleMs + fixedMs);
  const parallelizableWallFraction = round2(parMs / fracDenom);
  const singleCoreWallFraction = round2(singleMs / fracDenom);
  const fixedNonCpuWallFraction = round2(fixedMs / fracDenom);

  // Build candidate tiers (matching OS and arch, <= 32 vCPU to stay realistic).
  const osFiltered = providerSpec.tiers.filter((t) => (t.os ?? "linux") === currentOs && t.vcpus <= 32);
  const osPool = osFiltered.length > 0 ? osFiltered : providerSpec.tiers.filter((t) => t.vcpus <= 32);
  const candidatePool: RunnerTierSpec[] = osPool
    .filter((t) => t.arch === currentArch)
    .slice();
  if (candidatePool.length === 0) {
    candidatePool.push(...osPool);
  }

  const candidates: CandidateTierProjection[] = candidatePool.map((tier) => {
    const realisticSamples = reports.map((rep) => projectDurationForCpus(rep, tier.vcpus, 1.0).wallMs);
    const optimisticSamples = reports.map((rep) =>
      projectDurationForCpus(rep, tier.vcpus, tier.vcpus > currentVcpus ? 1.15 : 1.08).wallMs,
    );
    const conservativeSamples = reports.map((rep) =>
      projectDurationForCpus(rep, tier.vcpus, tier.vcpus > currentVcpus ? 0.78 : 0.85).wallMs,
    );
    const avg = (arr: number[]) => Math.round(arr.reduce((a, b) => a + b, 0) / arr.length);

    const realistic = avg(realisticSamples);
    const optRaw = avg(optimisticSamples);
    const consRaw = avg(conservativeSamples);
    const optimistic = Math.min(optRaw, realistic, consRaw);
    const conservative = Math.max(optRaw, realistic, consRaw);

    const tierRamMib = tier.ramGib * 1024;
    const tierDiskMib = tier.diskGib * 1024;
    let feasible = true;
    let risk: CandidateTierProjection["risk"] = "none";
    let riskReason: string | undefined;

    if (peakMemObserved > 0 && tierRamMib < requiredRamMib) {
      feasible = false;
      risk = "oom_risk";
      riskReason = `Needs >= ${requiredRamMib} MiB RAM (1.2x peak ${peakMemObserved} MiB + swap ${peakSwapObserved} MiB + 512 MiB headroom); tier has ${tierRamMib} MiB.`;
    } else if (maxDiskUsedMib > 0 && tierDiskMib < requiredDiskMib) {
      feasible = false;
      risk = "disk_full_risk";
      riskReason = `Needs >= ${requiredDiskMib} MiB disk (observed ${maxDiskUsedMib} MiB used); tier has ${tierDiskMib} MiB.`;
    } else if (tier.vcpus < currentVcpus && p95ActiveCores > tier.vcpus * 1.1) {
      risk = "high_contention";
      riskReason = `p95 concurrency (${p95ActiveCores} cores) exceeds ${tier.vcpus} vCPUs; expect queueing inside the job.`;
    }

    const tierCost = computeRunCostUsd(
      realistic,
      targetProvider,
      tier,
      targetProvider === detected.provider && tier.vcpus === currentVcpus
        ? options.customRatePerMin
        : undefined,
    );
    const monthlyComputeCostUsd = round2(tierCost.costUsd * runsPerMonth);
    const currentMonthly = round2(currentCost.costUsd * runsPerMonth);
    const monthlyDelta = round2(monthlyComputeCostUsd - currentMonthly);
    const wallDeltaMs = realistic - avgWallMs;
    const monthlyDevHoursDelta = round2((wallDeltaMs / 1000 / 3600) * runsPerMonth);
    const monthlyBlendedDeltaUsd =
      options.devHourlyRateUsd !== undefined
        ? round2(monthlyDelta + monthlyDevHoursDelta * options.devHourlyRateUsd)
        : null;

    return {
      tierId: tier.id,
      label: tier.label,
      provider: targetProvider,
      arch: tier.arch,
      vcpus: tier.vcpus,
      ramGib: tier.ramGib,
      diskGib: tier.diskGib,
      feasible,
      risk,
      riskReason,
      isCurrentSize: tier.vcpus === currentVcpus && targetProvider === detected.provider,
      estimatedWallMs: { optimistic, realistic, conservative },
      wallDeltaMs,
      wallDeltaPct: avgWallMs > 0 ? round2((wallDeltaMs / avgWallMs) * 100) : 0,
      costPerRunUsd: tierCost.costUsd,
      monthlyComputeCostUsd,
      monthlyComputeDeltaUsd: monthlyDelta,
      monthlyDevHoursDelta,
      monthlyBlendedDeltaUsd,
      billingGranularity: tierCost.billingGranularity,
    };
  });

  // Determine verdict honestly.
  const currentMonthlyComputeUsd = round2(currentCost.costUsd * runsPerMonth);
  const currentMemMib = ref.report.hardware.mem_total_mib;
  const oomUnsafeNow =
    peakSwapObserved >= 512 ||
    psiMemPressureSeen ||
    (currentMemMib > 0 && peakMemObserved >= currentMemMib * 0.90) ||
    ref.report.failure_autopsy?.likely_cause === "oom_or_memory_pressure";

  const feasibleCandidates = candidates.filter((c) => c.feasible);
  let verdict: SizingVerdict = "KEEP_CURRENT";
  let verdictSummary = "";
  let recommendedTier: CandidateTierProjection | null =
    feasibleCandidates.find((c) => c.isCurrentSize) ?? feasibleCandidates[0] ?? null;

  if (oomUnsafeNow) {
    const biggerRam = feasibleCandidates
      .filter((c) => c.ramGib * 1024 >= requiredRamMib && c.ramGib > currentRamGib)
      .sort((a, b) => a.monthlyComputeCostUsd - b.monthlyComputeCostUsd)[0];
    verdict = "UPGRADE_RAM_FOR_OOM_SAFETY";
    recommendedTier = biggerRam ?? recommendedTier;
    verdictSummary = `Current runner is memory-constrained (peak ${peakMemObserved} MiB, swap ${peakSwapObserved} MiB, mem PSI ${psiMemPressureSeen ? "elevated" : "normal"}). Do NOT downsize; move to at least ${recommendedTier ? `${recommendedTier.vcpus} vCPU / ${recommendedTier.ramGib} GiB` : `${Math.ceil(requiredRamMib / 1024)} GiB RAM`} or lower build concurrency (-j).`;
  } else {
    const smallerSafe = feasibleCandidates
      .filter((c) => c.vcpus < currentVcpus && c.monthlyComputeCostUsd < currentMonthlyComputeUsd)
      .sort((a, b) => a.monthlyComputeCostUsd - b.monthlyComputeCostUsd);
    const bestDownsize = smallerSafe.find((c) => c.wallDeltaPct <= 15);

    const largerSafe = feasibleCandidates
      .filter((c) => c.vcpus > currentVcpus && c.wallDeltaPct <= -18)
      .sort((a, b) => {
        if (options.devHourlyRateUsd !== undefined) {
          return (a.monthlyBlendedDeltaUsd ?? 0) - (b.monthlyBlendedDeltaUsd ?? 0);
        }
        return a.estimatedWallMs.realistic - b.estimatedWallMs.realistic;
      })[0];

    if (bestDownsize && currentVcpus >= 4 && avgActiveCores <= currentVcpus * 0.45) {
      verdict = "DOWNSIZE_RECOMMENDED";
      recommendedTier = bestDownsize;
      const saved = round2(currentMonthlyComputeUsd - bestDownsize.monthlyComputeCostUsd);
      verdictSummary = `Job averages ${avgActiveCores}/${currentVcpus} active cores (p95 ${p95ActiveCores}) with safe RAM (${peakMemObserved} MiB). Downsizing to ${bestDownsize.vcpus} vCPU / ${bestDownsize.ramGib} GiB saves ~$${saved.toFixed(2)}/mo (${runsPerMonth} runs/mo) with ${bestDownsize.wallDeltaPct >= 0 ? "+" : ""}${bestDownsize.wallDeltaPct}% wall-clock impact.`;
    } else if (largerSafe && parallelizableWallFraction >= 0.40) {
      verdict = "UPSIZE_RECOMMENDED";
      recommendedTier = largerSafe;
      const fasterPct = Math.abs(largerSafe.wallDeltaPct);
      verdictSummary = `${round2(parallelizableWallFraction * 100)}% of wall time is multi-core parallelizable. Scaling up to ${largerSafe.vcpus} vCPU cuts runtime by ~${fasterPct}% (${(Math.abs(largerSafe.wallDeltaMs) / 1000).toFixed(1)}s/run) for ${largerSafe.monthlyComputeDeltaUsd >= 0 ? "+" : ""}$${largerSafe.monthlyComputeDeltaUsd.toFixed(2)}/mo.`;
    } else if (fixedNonCpuWallFraction >= 0.55) {
      verdict = "FIX_BOTTLENECK_FIRST";
      verdictSummary = `${round2(fixedNonCpuWallFraction * 100)}% of wall time is non-CPU-bound (I/O, network, OS install, or external wait). Changing core count alone has low leverage — fix caching, containerize OS setup, or reduce I/O wait first.`;
    } else {
      verdict = "KEEP_CURRENT";
      verdictSummary = `Current ${currentVcpus} vCPU / ${currentRamGib} GiB runner is reasonably balanced (avg ${avgActiveCores} cores, p95 ${p95ActiveCores} cores, peak RAM ${peakMemObserved} MiB).`;
    }
  }

  return {
    reportsAnalyzed: reports.length,
    currentProvider: detected.provider,
    currentVcpus,
    currentRamGib,
    currentWallMs: avgWallMs,
    currentCostPerRunUsd: currentCost.costUsd,
    currentMonthlyComputeUsd,
    runsPerMonth,
    requiredRamMib,
    requiredDiskMib,
    peakMemObservedMib: peakMemObserved,
    peakSwapObservedMib: peakSwapObserved,
    avgActiveCores,
    p95ActiveCores,
    parallelizableWallFraction,
    singleCoreWallFraction,
    fixedNonCpuWallFraction,
    verdict,
    verdictSummary,
    recommendedTier,
    candidates,
    stepImpacts: stepImpacts.slice(0, 15),
    assumptions: [
      "Upsize scaling applies diminishing efficiency (0.85 at 2x, 0.72 at 4x, 0.60 at 8x) strictly to CPU-saturated intervals.",
      "Single-core, network, disk-wait, and idle intervals do NOT shrink when adding more cores (Amdahl's law).",
      "RAM safety gate requires >= (peak_mem + peak_swap) * 1.20 + 512 MiB before marking a smaller tier feasible.",
      `Rates reflect public catalog snapshot as of ${providerSpec.pricingAsOf}; override with customRatePerMin for negotiated rates.`,
    ],
  };
}
