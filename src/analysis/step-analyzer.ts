import { compileSafePatternMatcher } from "../ingest/github.js";
import type {
  BottleneckBadge,
  LoadedReport,
  PhaseBucket,
  ProcessSpan,
  StepSummary,
  ToolRollup,
} from "../schema/xray.js";
import { round2 } from "./build-analyzer.js";

export type StepSortBy =
  | "duration"
  | "cpu"
  | "ram"
  | "ram_delta"
  | "disk_write"
  | "disk_space_delta"
  | "net"
  | "steal"
  | "psi";

export interface StepFilterOptions {
  bucket?: PhaseBucket;
  badge?: BottleneckBadge;
  namePattern?: string;
  minDurationMs?: number;
  includeSkipped?: boolean;
  sortBy?: StepSortBy;
  limit?: number;
}

export interface StepListResult {
  reportId: string;
  totalSteps: number;
  returnedSteps: number;
  sortBy: StepSortBy;
  steps: Array<{
    index: number;
    name: string;
    bucket: PhaseBucket;
    conclusion: string | null;
    durationMs: number;
    durationPct: number;
    avgActiveCores: number;
    p95ActiveCores: number;
    cpuCoreSeconds: number;
    maxSingleCorePct: number;
    peakMemUsedMib: number;
    peakMemDeltaMib: number;
    diskReadMib: number;
    diskWriteMib: number;
    diskSpaceDeltaMib: number;
    netRxMib: number;
    netTxMib: number;
    cpuStealPct: number;
    psiMemFullMaxPct: number | null;
    psiIoSomeAvgPct: number | null;
    bottleneckBadge: BottleneckBadge;
    isSubstage: boolean;
    skipped: boolean;
  }>;
  topBottlenecks: string[];
}

export interface InspectStepOptions {
  maxTools?: number;
  maxSpans?: number;
}

export interface StepDrilldown {
  reportId: string;
  step: StepSummary;
  concurrencyHistogram: {
    sampleCount: number;
    idleUnder05Pct: number;
    single05To15Pct: number;
    lowParallel15To25Pct: number;
    midParallel25To45Pct: number;
    highParallel45PlusPct: number;
    singleCoreBoundSamplePct: number;
    multiCoreSaturatedSamplePct: number;
  };
  memoryTrajectory: {
    startUsedMib: number;
    peakUsedMib: number;
    endUsedMib: number;
    netDeltaMib: number;
    peakAllocationDeltaMib: number;
    minAvailMib: number;
    headroomMarginPct: number;
    peakSwapUsedMib: number;
    peakShmemMib: number;
    peakDirtyMib: number;
  };
  networkRates: {
    rxMib: number;
    txMib: number;
    avgRxMibS: number;
    avgTxMibS: number;
    peakRxMibS: number;
    peakTxMibS: number;
  };
  totalTools: number;
  tools: ToolRollup[];
  toolsTruncated: boolean;
  totalSpans: number;
  spans: ProcessSpan[];
  spansTruncated: boolean;
  recommendations: string[];
}

function getSortValue(step: StepSummary, sortBy: StepSortBy): number {
  switch (sortBy) {
    case "duration":
      return step.duration_ms;
    case "cpu":
      return step.cpu_core_seconds;
    case "ram":
      return step.peak_mem_used_mib;
    case "ram_delta":
      return step.peak_mem_delta_mib;
    case "disk_write":
      return step.disk_write_mib;
    case "disk_space_delta":
      return step.disk_space_delta_mib;
    case "net":
      return step.net_rx_mib + step.net_tx_mib;
    case "steal":
      return step.cpu_steal_pct;
    case "psi":
      return (step.psi_mem_full_max_pct ?? 0) * 10 + (step.psi_io_some_avg_pct ?? 0);
  }
}

export function listAnalyzedSteps(
  loaded: LoadedReport,
  options: StepFilterOptions = {},
): StepListResult {
  const r = loaded.report;
  const sortBy: StepSortBy = options.sortBy ?? "duration";
  const includeSkipped = options.includeSkipped ?? false;
  const matchesName = options.namePattern
    ? compileSafePatternMatcher(options.namePattern)
    : null;
  const totalWall = Math.max(
    1,
    r.amdahl?.total_wall_ms ?? r.run_context.job_duration_ms,
  );

  let filtered = r.steps.filter((s) => {
    if (!includeSkipped && s.skipped) return false;
    if (options.bucket && s.bucket !== options.bucket) return false;
    if (options.badge && s.bottleneck_badge !== options.badge) return false;
    if (options.minDurationMs !== undefined && s.duration_ms < options.minDurationMs) return false;
    if (matchesName && !matchesName(s.name)) return false;
    return true;
  });

  filtered = [...filtered].sort((a, b) => getSortValue(b, sortBy) - getSortValue(a, sortBy));
  const totalSteps = filtered.length;
  const limit = options.limit ?? 50;
  const sliced = filtered.slice(0, limit);

  const topBottlenecks: string[] = [];
  for (const s of sliced.slice(0, 3)) {
    const pct = round2((s.duration_ms / totalWall) * 100);
    topBottlenecks.push(
      `${s.name} (${(s.duration_ms / 1000).toFixed(1)}s, ${pct}%, badge=${s.bottleneck_badge}, avg=${s.avg_active_cores}c)`,
    );
  }

  return {
    reportId: loaded.id,
    totalSteps,
    returnedSteps: sliced.length,
    sortBy,
    steps: sliced.map((s) => ({
      index: s.index,
      name: s.name,
      bucket: s.bucket,
      conclusion: s.conclusion,
      durationMs: s.duration_ms,
      durationPct: round2((s.duration_ms / totalWall) * 100),
      avgActiveCores: s.avg_active_cores,
      p95ActiveCores: s.p95_active_cores,
      cpuCoreSeconds: s.cpu_core_seconds,
      maxSingleCorePct: s.max_single_core_pct,
      peakMemUsedMib: s.peak_mem_used_mib,
      peakMemDeltaMib: s.peak_mem_delta_mib,
      diskReadMib: s.disk_read_mib,
      diskWriteMib: s.disk_write_mib,
      diskSpaceDeltaMib: s.disk_space_delta_mib,
      netRxMib: s.net_rx_mib,
      netTxMib: s.net_tx_mib,
      cpuStealPct: s.cpu_steal_pct,
      psiMemFullMaxPct: s.psi_mem_full_max_pct,
      psiIoSomeAvgPct: s.psi_io_some_avg_pct,
      bottleneckBadge: s.bottleneck_badge,
      isSubstage: s.is_substage,
      skipped: s.skipped,
    })),
    topBottlenecks,
  };
}

export function inspectStep(
  loaded: LoadedReport,
  stepQuery: string | number,
  options: InspectStepOptions = {},
): StepDrilldown {
  const r = loaded.report;
  let step: StepSummary | undefined;

  if (typeof stepQuery === "number" || /^\d+$/.test(String(stepQuery).trim())) {
    const idx = Number(stepQuery);
    step = r.steps.find((s) => s.index === idx);
  }
  if (!step) {
    const needle = String(stepQuery).trim().toLowerCase();
    step = r.steps.find((s) => s.name.toLowerCase() === needle);
    if (!step) {
      step = r.steps.find((s) => s.name.toLowerCase().includes(needle));
    }
  }
  if (!step) {
    const names = r.steps.slice(0, 10).map((s) => `[${s.index}] ${s.name}`);
    throw new Error(
      `Step "${stepQuery}" not found in report "${loaded.id}". Available: ${names.join(", ")}`,
    );
  }

  const cpus = Math.max(1, r.hardware.logical_cpus);
  const stepSamples = r.samples.filter(
    (s) => s.t_ms >= step.start_ms && s.t_ms <= step.end_ms,
  );
  const n = stepSamples.length;

  let idle = 0;
  let single = 0;
  let lowP = 0;
  let midP = 0;
  let highP = 0;
  let singleBound = 0;
  let multiSat = 0;
  let peakRxKibS = 0;
  let peakTxKibS = 0;

  for (const s of stepSamples) {
    if (s.active_cores < 0.5) idle += 1;
    else if (s.active_cores < 1.5) single += 1;
    else if (s.active_cores < 2.5) lowP += 1;
    else if (s.active_cores < 4.5) midP += 1;
    else highP += 1;

    const maxCore = s.per_core_busy_pct.reduce((m, c) => Math.max(m, c), 0);
    if (cpus >= 2 && maxCore >= 80 && s.active_cores <= 1.35) singleBound += 1;
    if (cpus >= 2 && s.active_cores >= cpus * 0.75) multiSat += 1;
    if (s.net_rx_kib_s > peakRxKibS) peakRxKibS = s.net_rx_kib_s;
    if (s.net_tx_kib_s > peakTxKibS) peakTxKibS = s.net_tx_kib_s;
  }

  const pct = (count: number) => (n > 0 ? round2((count / n) * 100) : 0);
  const endMem = stepSamples[n - 1]?.mem_used_mib ?? step.peak_mem_used_mib;
  const durS = Math.max(0.001, step.duration_ms / 1000);

  const allTools = r.tool_rollups
    .filter((t) => t.step_index === step.index)
    .sort((a, b) => b.total_cpu_ms - a.total_cpu_ms || b.peak_rss_mib - a.peak_rss_mib);
  const allSpans = r.process_spans
    .filter((sp) => sp.step_index === step.index)
    .sort((a, b) => b.cpu_ms - a.cpu_ms || b.duration_ms - a.duration_ms);
  const maxTools = Math.max(1, options.maxTools ?? 20);
  const maxSpans = Math.max(1, options.maxSpans ?? 25);
  const tools = allTools.slice(0, maxTools);
  const spans = allSpans.slice(0, maxSpans);

  const recommendations: string[] = [];
  if (step.bottleneck_badge === "single_core_bound") {
    recommendations.push(
      `Single-core bound (avg ${step.avg_active_cores}c, peak core ${step.max_single_core_pct}%): adding more vCPUs will not speed up this step. Use faster single-thread hardware (e.g., Zen 4/5) or split independent work into parallel matrix jobs.`,
    );
  } else if (step.bottleneck_badge === "cpu_saturated_multi") {
    recommendations.push(
      `Multi-core saturated (${step.avg_active_cores}/${cpus} avg cores): this step is a strong candidate to benefit from doubling vCPU count or using faster multi-core CPUs.`,
    );
  } else if (step.bottleneck_badge === "memory_psi_pressure") {
    recommendations.push(
      `Memory pressure detected (min avail ${step.min_mem_avail_mib} MiB, swap ${step.peak_swap_used_mib} MiB, PSI full ${step.psi_mem_full_max_pct ?? 0}%): avoid downsizing RAM; reduce compiler parallelism (-j) or move up a RAM tier.`,
    );
  } else if (step.bottleneck_badge === "disk_io_bound") {
    recommendations.push(
      `Disk I/O bound (${step.disk_read_mib} MiB R / ${step.disk_write_mib} MiB W, util ${step.disk_io_util_avg_pct}%): redirect scratch outputs to ephemeral NVMe /mnt or eliminate tarball extraction with copy-on-write caching.`,
    );
  } else if (step.bottleneck_badge === "network_mirror_bound") {
    recommendations.push(
      `Network bound (${step.net_rx_mib} MiB RX / ${step.net_tx_mib} MiB TX): reduce download volume, use delta caching, or pre-bake OS/toolchain layers into a container image.`,
    );
  } else if (step.bottleneck_badge === "idle_external_wait") {
    recommendations.push(
      `Idle/external wait (avg ${step.avg_active_cores}c): check for remote API latency, lock waits, or sleep/retry loops.`,
    );
  }

  if (step.bucket === "os_toolchain" && step.duration_ms >= 20_000) {
    recommendations.push(
      `OS/Toolchain install took ${(step.duration_ms / 1000).toFixed(1)}s: pre-baking dependencies into a container image removes this fixed per-run cost.`,
    );
  }
  if (step.bucket === "cache_save" && step.duration_ms >= 15_000) {
    recommendations.push(
      `Cache Save took ${(step.duration_ms / 1000).toFixed(1)}s (${step.net_tx_mib} MiB TX): switch to incremental chunk-delta caching (warmstash/cache@v1) or prune transient artifacts.`,
    );
  }
  if (step.cpu_steal_pct >= 10) {
    recommendations.push(
      `Hypervisor CPU steal hit ${step.cpu_steal_pct}% during this step; re-run or compare on dedicated/bare-metal hardware before treating timing as a regression.`,
    );
  }

  return {
    reportId: loaded.id,
    step,
    concurrencyHistogram: {
      sampleCount: n,
      idleUnder05Pct: pct(idle),
      single05To15Pct: pct(single),
      lowParallel15To25Pct: pct(lowP),
      midParallel25To45Pct: pct(midP),
      highParallel45PlusPct: pct(highP),
      singleCoreBoundSamplePct: pct(singleBound),
      multiCoreSaturatedSamplePct: pct(multiSat),
    },
    memoryTrajectory: {
      startUsedMib: step.start_mem_used_mib,
      peakUsedMib: step.peak_mem_used_mib,
      endUsedMib: endMem,
      netDeltaMib: endMem - step.start_mem_used_mib,
      peakAllocationDeltaMib: step.peak_mem_delta_mib,
      minAvailMib: step.min_mem_avail_mib,
      headroomMarginPct:
        r.hardware.mem_total_mib > 0
          ? round2((step.min_mem_avail_mib / r.hardware.mem_total_mib) * 100)
          : 0,
      peakSwapUsedMib: step.peak_swap_used_mib,
      peakShmemMib: step.peak_mem_shmem_mib,
      peakDirtyMib: step.peak_mem_dirty_mib,
    },
    networkRates: {
      rxMib: step.net_rx_mib,
      txMib: step.net_tx_mib,
      avgRxMibS: round2(step.net_rx_mib / durS),
      avgTxMibS: round2(step.net_tx_mib / durS),
      peakRxMibS: round2(peakRxKibS / 1024),
      peakTxMibS: round2(peakTxKibS / 1024),
    },
    totalTools: allTools.length,
    tools,
    toolsTruncated: tools.length < allTools.length,
    totalSpans: allSpans.length,
    spans,
    spansTruncated: spans.length < allSpans.length,
    recommendations,
  };
}
