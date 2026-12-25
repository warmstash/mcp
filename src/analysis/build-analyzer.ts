import type {
  AmdahlBucket,
  CgroupLimits,
  CollectorGroup,
  Finding,
  LinkerSummary,
  LoadedReport,
  MachinePlacement,
  MountInfo,
  NetworkHealthSummary,
  TelemetryLevel,
  ToolTraces,
  XrayReport,
} from "../schema/xray.js";
import { resolveCpuSku, type CpuSkuProfile } from "./cpu-skus.js";
import {
  computeRunCostUsd,
  detectProviderFromReport,
  findClosestTier,
  normalizeArch,
  normalizeOs,
  type DetectedProvider,
} from "./provider-catalog.js";

export interface BuildAnalysis {
  reportId: string;
  alias?: string;
  source: string;
  identity: {
    repository: string | null;
    workflow: string | null;
    jobName: string | null;
    runId: number | null;
    runAttempt: number | null;
    eventName: string | null;
    gitRef: string | null;
    stepNameSource: string;
    telemetryLevel: string;
    telemetryGroups: CollectorGroup[];
    gitSha: string | null;
    workflowJobCount: number | null;
    repositoryVisibility: string | null;
    preStartedAtUtc: string;
    postEndedAtUtc: string | null;
    jobDurationMs: number;
    queueDurationMs: number | null;
    conclusion: string;
  };
  placement: MachinePlacement | null;
  cgroup: CgroupLimits | null;
  networkHealth: NetworkHealthSummary | null;
  linkerSummary: LinkerSummary | null;
  toolTraces: ToolTraces | null;
  provider: DetectedProvider & {
    runnerName: string | null;
    runnerGroup: string | null;
    runnerLabels: string[];
    estimatedTierLabel: string;
    estimatedCostUsd: number;
    estimatedMonthlyCost500RunsUsd: number;
    billingGranularity: string;
    ratePerMinUsd: number;
  };
  hardware: {
    osFamily: string;
    arch: string;
    cpuModel: string;
    cpuSkuKey: string | null;
    cpuSkuTier: string | null;
    skuProfile: CpuSkuProfile | null;
    logicalCpus: number;
    physicalCores: number | null;
    memTotalMib: number;
    swapTotalMib: number;
    hypervisor: string | null;
    dmiSysVendor: string | null;
    dmiProductName: string | null;
    kernelRelease: string;
    kernelAdvisories: string[];
    erofsLoaded: boolean;
    overlayLoaded: boolean;
    psiAvailable: boolean;
  };
  storage: {
    mounts: MountInfo[];
    workspaceMountPath: string | null;
    crossDeviceWorkspaceTmp: boolean;
    hasUnusedEphemeralNvme: boolean;
    minRootAvailMib: number | null;
    networkInterfaces: string[];
  };
  vitalSigns: {
    hasTimeSeries: boolean;
    sampleCount: number;
    wallMs: number;
    coreSeconds: number;
    avgActiveCores: number;
    p50ActiveCores: number;
    p90ActiveCores: number;
    p95ActiveCores: number;
    maxActiveCores: number;
    avgCpuUtilizationPct: number;
    p95CpuUtilizationPct: number;
    avgCpuUserPct: number;
    avgCpuSysPct: number;
    avgCpuIowaitPct: number;
    avgCpuStealPct: number;
    maxCpuStealPct: number;
    peakMemUsedMib: number;
    minMemAvailMib: number;
    peakMemUtilizationPct: number;
    peakMemShmemMib: number;
    peakMemDirtyMib: number;
    peakSwapUsedMib: number;
    psiMemSomeAvgPct: number | null;
    psiMemFullMaxPct: number | null;
    psiIoSomeAvgPct: number | null;
    psiIoFullMaxPct: number | null;
    diskReadMib: number;
    diskWriteMib: number;
    diskReadOps: number;
    diskWriteOps: number;
    diskIoMs: number;
    avgDiskIoUtilPct: number;
    netRxMib: number;
    netTxMib: number;
  };
  amdahl: {
    totalWallMs: number;
    dominantBucket: AmdahlBucket | null;
    cacheLifecycleMs: number;
    cacheLifecycleFraction: number;
    cacheZeroCeilingSpeedup: number | null;
    buckets: AmdahlBucket[];
  };
  forensics: {
    scanned: boolean;
    truncated: boolean;
    fetchDepthZeroSuspected: boolean;
    checkoutStepMs: number | null;
    uniformMtimeResetDetected: boolean;
    mtimeFractionWithin5s: number | null;
    cacheDirs: Array<{
      pathLabel: string;
      kind: string;
      bytes: number;
      mib: number;
      fileCount: number;
    }>;
    totalCacheDirBytes: number;
    totalCacheDirGib: number;
  };
  failureAutopsy: XrayReport["failure_autopsy"];
  annotations: Record<string, string>;
  findings: Finding[];
  collectorHealth: {
    xrayVersion: string;
    samplesCollected: number;
    samplesDropped: number;
    samplerCpuPct: number;
    samplerPeakRssMib: number;
    forensicsMs: number;
    warnings: string[];
  };
  highlights: string[];
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((sorted.length * p) / 100) - 1));
  return sorted[idx] ?? 0;
}

export function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function severityRank(sev: Finding["severity"]): number {
  switch (sev) {
    case "critical":
      return 0;
    case "warning":
      return 1;
    case "tip":
      return 2;
    case "info":
      return 3;
  }
}

function defaultGroupsForLevel(level: TelemetryLevel): CollectorGroup[] {
  switch (level) {
    case "minimal":
      return ["system"];
    case "lite":
      return ["system", "placement", "github"];
    case "deep":
      return [
        "system",
        "placement",
        "github",
        "processes",
        "network",
        "workspace",
        "tools",
      ];
    default:
      return [
        "system",
        "placement",
        "github",
        "processes",
        "network",
        "workspace",
      ];
  }
}

export function isCacheBucket(bucket: string): boolean {
  return (
    bucket === "cache_restore" ||
    bucket === "cache_save" ||
    bucket === "cache_lifecycle"
  );
}

export function analyzeBuild(
  loaded: LoadedReport,
  customRatePerMin?: number,
): BuildAnalysis {
  const r = loaded.report;
  const rc = r.run_context;
  const hw = r.hardware;
  const samples = r.samples;
  const intervalS = Math.max(1, r.collector_meta.sample_interval_ms) / 1000;
  const cpus = Math.max(1, hw.logical_cpus);

  const detected = detectProviderFromReport(r, loaded.enrichment);
  const arch = normalizeArch(hw.arch);
  const os = normalizeOs(hw.os_family);
  const tier = findClosestTier(detected.provider, cpus, arch, os);
  const cost = computeRunCostUsd(rc.job_duration_ms, detected.provider, tier, customRatePerMin);
  const skuProfile = resolveCpuSku(hw);

  const activeVals = samples.map((s) => s.active_cores).sort((a, b) => a - b);
  const hasTimeSeries = samples.length > 0;

  let avgActiveCores = 0;
  let coreSeconds = 0;
  let avgCpuUser = 0;
  let avgCpuSys = 0;
  let avgCpuIo = 0;
  let avgCpuSteal = 0;
  let maxCpuSteal = 0;
  let peakMemUsed = 0;
  let minMemAvail = hw.mem_total_mib;
  let peakShmem = 0;
  let peakDirty = 0;
  let peakSwap = 0;
  let avgDiskUtil = 0;
  let diskReadMib = 0;
  let diskWriteMib = 0;
  let netRxMib = 0;
  let netTxMib = 0;

  let psiMemSomeSum = 0;
  let psiMemSomeN = 0;
  let psiMemFullMax: number | null = null;
  let psiIoSomeSum = 0;
  let psiIoSomeN = 0;
  let psiIoFullMax: number | null = null;

  if (hasTimeSeries) {
    const n = samples.length;
    for (const s of samples) {
      avgActiveCores += s.active_cores;
      coreSeconds += s.active_cores * intervalS;
      avgCpuUser += s.cpu_user_pct;
      avgCpuSys += s.cpu_sys_pct;
      avgCpuIo += s.cpu_iowait_pct;
      avgCpuSteal += s.cpu_steal_pct;
      if (s.cpu_steal_pct > maxCpuSteal) maxCpuSteal = s.cpu_steal_pct;
      if (s.mem_used_mib > peakMemUsed) peakMemUsed = s.mem_used_mib;
      if (s.mem_avail_mib < minMemAvail) minMemAvail = s.mem_avail_mib;
      if (s.mem_shmem_mib > peakShmem) peakShmem = s.mem_shmem_mib;
      if (s.mem_dirty_mib > peakDirty) peakDirty = s.mem_dirty_mib;
      if (s.swap_used_mib > peakSwap) peakSwap = s.swap_used_mib;
      avgDiskUtil += s.disk_io_util_pct;
      diskReadMib += (s.disk_read_kib_s * intervalS) / 1024;
      diskWriteMib += (s.disk_write_kib_s * intervalS) / 1024;
      netRxMib += (s.net_rx_kib_s * intervalS) / 1024;
      netTxMib += (s.net_tx_kib_s * intervalS) / 1024;
      if (s.psi_mem_some_pct !== null) {
        psiMemSomeSum += s.psi_mem_some_pct;
        psiMemSomeN += 1;
      }
      if (s.psi_mem_full_pct !== null) {
        psiMemFullMax = psiMemFullMax === null ? s.psi_mem_full_pct : Math.max(psiMemFullMax, s.psi_mem_full_pct);
      }
      if (s.psi_io_some_pct !== null) {
        psiIoSomeSum += s.psi_io_some_pct;
        psiIoSomeN += 1;
      }
      if (s.psi_io_full_pct !== null) {
        psiIoFullMax = psiIoFullMax === null ? s.psi_io_full_pct : Math.max(psiIoFullMax, s.psi_io_full_pct);
      }
    }
    avgActiveCores /= n;
    avgCpuUser /= n;
    avgCpuSys /= n;
    avgCpuIo /= n;
    avgCpuSteal /= n;
    avgDiskUtil /= n;
  } else if (r.steps.length > 0) {
    const activeSteps = r.steps.filter((s) => !s.skipped);
    const stepWall = activeSteps.reduce((acc, s) => acc + s.duration_ms, 0);
    coreSeconds = activeSteps.reduce((acc, s) => acc + s.cpu_core_seconds, 0);
    avgActiveCores = stepWall > 0 ? coreSeconds / (stepWall / 1000) : 0;
    peakMemUsed = activeSteps.reduce((m, s) => Math.max(m, s.peak_mem_used_mib), 0);
    minMemAvail = activeSteps.reduce(
      (m, s) => Math.min(m, s.min_mem_avail_mib || hw.mem_total_mib),
      hw.mem_total_mib,
    );
    peakSwap = activeSteps.reduce((m, s) => Math.max(m, s.peak_swap_used_mib), 0);
    diskReadMib = activeSteps.reduce((acc, s) => acc + s.disk_read_mib, 0);
    diskWriteMib = activeSteps.reduce((acc, s) => acc + s.disk_write_mib, 0);
    netRxMib = activeSteps.reduce((acc, s) => acc + s.net_rx_mib, 0);
    netTxMib = activeSteps.reduce((acc, s) => acc + s.net_tx_mib, 0);
  }

  let diskReadOps = 0;
  let diskWriteOps = 0;
  let diskIoMs = 0;
  if (r.disk_devices.length > 0) {
    diskReadMib = r.disk_devices.reduce((acc, d) => acc + d.read_mib, 0);
    diskWriteMib = r.disk_devices.reduce((acc, d) => acc + d.write_mib, 0);
    diskReadOps = r.disk_devices.reduce((acc, d) => acc + d.read_ops, 0);
    diskWriteOps = r.disk_devices.reduce((acc, d) => acc + d.write_ops, 0);
    diskIoMs = r.disk_devices.reduce((acc, d) => acc + d.io_ms, 0);
  }
  if (r.net_interfaces.length > 0) {
    netRxMib = r.net_interfaces.reduce((acc, n) => acc + n.rx_mib, 0);
    netTxMib = r.net_interfaces.reduce((acc, n) => acc + n.tx_mib, 0);
  }

  const p50Cores = percentile(activeVals, 50);
  const p90Cores = percentile(activeVals, 90);
  const p95Cores = percentile(activeVals, 95);
  const maxCores = activeVals[activeVals.length - 1] ?? 0;

  const rootMount = r.storage.mounts.find((m) => m.path === "/");
  const wsMountPath = r.storage.workspace_mount_path ?? "/";
  const wsMount = r.storage.mounts.find((m) => m.path === wsMountPath);
  const mntMount = r.storage.mounts.find(
    (m) => m.path === "/mnt" && m.transport === "nvme" && m.dev_id !== r.storage.workspace_dev_id,
  );
  const hasUnusedEphemeralNvme = Boolean(
    wsMount?.transport === "scsi_or_virtual" &&
      mntMount &&
      mntMount.min_avail_mib >= 20_480 &&
      mntMount.start_avail_mib - mntMount.min_avail_mib < 2_048,
  );

  const buckets = [...(r.amdahl?.buckets ?? [])].sort((a, b) => b.duration_ms - a.duration_ms);
  const totalWallMs = r.amdahl?.total_wall_ms ?? rc.job_duration_ms;
  const cacheLifecycleMs = buckets
    .filter((b) => isCacheBucket(b.bucket))
    .reduce((acc, b) => acc + b.duration_ms, 0);
  const cacheLifecycleFraction =
    totalWallMs > 0 ? Math.min(1, cacheLifecycleMs / totalWallMs) : 0;
  const cacheZeroCeilingSpeedup =
    cacheLifecycleMs > 0 && cacheLifecycleFraction < 0.999
      ? round2(1 / (1 - cacheLifecycleFraction))
      : null;

  const wf = r.workspace_forensics;
  const cacheDirs = (wf?.cache_dirs ?? [])
    .filter((d) => d.exists)
    .map((d) => ({
      pathLabel: d.path_label,
      kind: d.kind,
      bytes: d.bytes,
      mib: round2(d.bytes / (1024 * 1024)),
      fileCount: d.file_count,
    }));
  const totalCacheDirBytes = cacheDirs.reduce((acc, d) => acc + d.bytes, 0);

  const sortedFindings = [...r.findings].sort(
    (a, b) => severityRank(a.severity) - severityRank(b.severity) || a.id.localeCompare(b.id),
  );

  const hasFailure =
    Boolean(r.failure_autopsy) ||
    loaded.enrichment?.jobConclusion?.toLowerCase() === "failure" ||
    r.steps.some((s) => s.conclusion?.toLowerCase() === "failure");

  const highlights: string[] = [];
  highlights.push(
    `Ran ${(rc.job_duration_ms / 1000).toFixed(1)}s on ${detected.provider} (${hw.logical_cpus} vCPU ${skuProfile?.skuKey ?? hw.cpu_model}, est. $${cost.costUsd.toFixed(4)}/run).`,
  );
  if (buckets[0]) {
    highlights.push(
      `Dominant phase: ${buckets[0].label} (${(buckets[0].duration_ms / 1000).toFixed(1)}s, ${(buckets[0].fraction * 100).toFixed(1)}% of wall time).`,
    );
  }
  if (hasTimeSeries) {
    highlights.push(
      `CPU utilization: avg ${round2(avgActiveCores)} / ${cpus} cores (${round2((avgActiveCores / cpus) * 100)}%), p95 ${round2(p95Cores)} cores; peak RAM ${peakMemUsed} / ${hw.mem_total_mib} MiB.`,
    );
  } else {
    highlights.push("No 1 Hz /proc time-series present (likely macOS/Windows fallback or minimal run).");
  }
  if (r.failure_autopsy) {
    highlights.push(`FAILURE AUTOPSY (${r.failure_autopsy.likely_cause}): ${r.failure_autopsy.diagnosis}`);
  }
  if (hw.kernel_advisories.length > 0) {
    highlights.push(`Kernel advisory: ${hw.kernel_advisories[0]}`);
  }
  if (hasUnusedEphemeralNvme) {
    highlights.push("Unused ephemeral NVMe /mnt disk detected while workspace uses virtual/SCSI root.");
  }
  if (r.placement?.cloud_provider || r.placement?.region) {
    const loc = [r.placement.cloud_provider, r.placement.region, r.placement.availability_zone]
      .filter(Boolean)
      .join("/");
    const sku = r.placement.instance_type ? ` (${r.placement.instance_type})` : "";
    highlights.push(`Placement: ${loc}${sku}.`);
  }
  if ((r.cgroup?.cpu_throttled_ms ?? 0) > 500) {
    highlights.push(`Container cgroup CPU throttling observed: ${r.cgroup?.cpu_throttled_ms} ms.`);
  }
  const oomTotal =
    (r.failure_autopsy?.kernel_oom_kills ?? 0) +
    (r.failure_autopsy?.cgroup_oom_kills ?? 0) +
    (r.cgroup?.mem_oom_kill_events ?? 0);
  if (oomTotal > 0) {
    highlights.push(`OOM kill events detected: ${oomTotal}.`);
  }
  if ((r.network_health?.tcp_retrans_pct ?? 0) >= 1.0) {
    highlights.push(
      `Elevated TCP retransmissions: ${r.network_health?.tcp_retrans_pct}% (${r.network_health?.tcp_retrans_segs} segs).`,
    );
  }
  if (
    r.linker_summary?.dominant_linker === "ld.bfd" &&
    r.linker_summary.link_duration_ms >= 5000
  ) {
    highlights.push(
      `Slow GNU ld.bfd linking (${(r.linker_summary.link_duration_ms / 1000).toFixed(1)}s); consider lld or mold.`,
    );
  }

  const telemetryGroups =
    r.telemetry_groups.length > 0
      ? r.telemetry_groups
      : defaultGroupsForLevel(r.telemetry_level);

  return {
    reportId: loaded.id,
    alias: loaded.alias,
    source: loaded.source,
    identity: {
      repository: rc.repository,
      workflow: rc.workflow,
      jobName: rc.job_name,
      runId: rc.run_id,
      runAttempt: rc.run_attempt,
      eventName: rc.event_name,
      gitRef: rc.git_ref,
      stepNameSource: rc.step_name_source,
      telemetryLevel: r.telemetry_level,
      telemetryGroups,
      gitSha: rc.git_sha,
      workflowJobCount: rc.workflow_job_count,
      repositoryVisibility: rc.repository_visibility,
      preStartedAtUtc: rc.pre_started_at_utc,
      postEndedAtUtc: rc.post_ended_at_utc,
      jobDurationMs: rc.job_duration_ms,
      queueDurationMs: rc.queue_wait_ms ?? loaded.enrichment?.queueDurationMs ?? null,
      conclusion: hasFailure ? "failure" : (loaded.enrichment?.jobConclusion ?? "success"),
    },
    placement: r.placement,
    cgroup: r.cgroup,
    networkHealth: r.network_health,
    linkerSummary: r.linker_summary,
    toolTraces: r.tool_traces,
    provider: {
      ...detected,
      runnerName: rc.runner_name,
      runnerGroup: rc.runner_group ?? loaded.enrichment?.runnerGroup ?? null,
      runnerLabels:
        rc.runner_labels.length > 0
          ? rc.runner_labels
          : (loaded.enrichment?.runnerLabels ?? []),
      estimatedTierLabel: tier.label,
      estimatedCostUsd: cost.costUsd,
      estimatedMonthlyCost500RunsUsd: round2(cost.costUsd * 500),
      billingGranularity: cost.billingGranularity,
      ratePerMinUsd: cost.ratePerMinUsd,
    },
    hardware: {
      osFamily: hw.os_family,
      arch: hw.arch,
      cpuModel: hw.cpu_model,
      cpuSkuKey: hw.cpu_sku_key ?? skuProfile?.skuKey ?? null,
      cpuSkuTier: hw.cpu_sku_tier ?? skuProfile?.tier ?? null,
      skuProfile,
      logicalCpus: hw.logical_cpus,
      physicalCores: hw.physical_cores,
      memTotalMib: hw.mem_total_mib,
      swapTotalMib: hw.swap_total_mib,
      hypervisor: hw.hypervisor,
      dmiSysVendor: hw.dmi_sys_vendor,
      dmiProductName: hw.dmi_product_name,
      kernelRelease: hw.kernel_release,
      kernelAdvisories: hw.kernel_advisories,
      erofsLoaded: hw.erofs_loaded,
      overlayLoaded: hw.overlay_loaded,
      psiAvailable: hw.psi_available,
    },
    storage: {
      mounts: r.storage.mounts,
      workspaceMountPath: r.storage.workspace_mount_path,
      crossDeviceWorkspaceTmp: r.storage.cross_device_workspace_tmp,
      hasUnusedEphemeralNvme,
      minRootAvailMib: rootMount?.min_avail_mib ?? null,
      networkInterfaces: r.storage.network_interfaces,
    },
    vitalSigns: {
      hasTimeSeries,
      sampleCount: samples.length,
      wallMs: rc.job_duration_ms,
      coreSeconds: round2(coreSeconds),
      avgActiveCores: round2(avgActiveCores),
      p50ActiveCores: round2(p50Cores),
      p90ActiveCores: round2(p90Cores),
      p95ActiveCores: round2(p95Cores),
      maxActiveCores: round2(maxCores),
      avgCpuUtilizationPct: round2((avgActiveCores / cpus) * 100),
      p95CpuUtilizationPct: round2((p95Cores / cpus) * 100),
      avgCpuUserPct: round2(avgCpuUser),
      avgCpuSysPct: round2(avgCpuSys),
      avgCpuIowaitPct: round2(avgCpuIo),
      avgCpuStealPct: round2(avgCpuSteal),
      maxCpuStealPct: round2(maxCpuSteal),
      peakMemUsedMib: peakMemUsed,
      minMemAvailMib: minMemAvail,
      peakMemUtilizationPct:
        hw.mem_total_mib > 0 ? round2((peakMemUsed / hw.mem_total_mib) * 100) : 0,
      peakMemShmemMib: peakShmem,
      peakMemDirtyMib: peakDirty,
      peakSwapUsedMib: peakSwap,
      psiMemSomeAvgPct: psiMemSomeN > 0 ? round2(psiMemSomeSum / psiMemSomeN) : null,
      psiMemFullMaxPct: psiMemFullMax !== null ? round2(psiMemFullMax) : null,
      psiIoSomeAvgPct: psiIoSomeN > 0 ? round2(psiIoSomeSum / psiIoSomeN) : null,
      psiIoFullMaxPct: psiIoFullMax !== null ? round2(psiIoFullMax) : null,
      diskReadMib: round2(diskReadMib),
      diskWriteMib: round2(diskWriteMib),
      diskReadOps,
      diskWriteOps,
      diskIoMs,
      avgDiskIoUtilPct: round2(avgDiskUtil),
      netRxMib: round2(netRxMib),
      netTxMib: round2(netTxMib),
    },
    amdahl: {
      totalWallMs,
      dominantBucket: buckets[0] ?? null,
      cacheLifecycleMs,
      cacheLifecycleFraction: round2(cacheLifecycleFraction),
      cacheZeroCeilingSpeedup,
      buckets,
    },
    forensics: {
      scanned: wf?.scanned ?? false,
      truncated: wf?.truncated ?? false,
      fetchDepthZeroSuspected: wf?.git?.fetch_depth_zero_suspected ?? false,
      checkoutStepMs: wf?.git?.checkout_step_ms ?? null,
      uniformMtimeResetDetected: wf?.mtime?.uniform_reset_detected ?? false,
      mtimeFractionWithin5s: wf?.mtime?.fraction_within_5s ?? null,
      cacheDirs,
      totalCacheDirBytes,
      totalCacheDirGib: round2(totalCacheDirBytes / (1024 * 1024 * 1024)),
    },
    failureAutopsy: r.failure_autopsy,
    annotations: r.annotations,
    findings: sortedFindings,
    collectorHealth: {
      xrayVersion: r.xray_version,
      samplesCollected: r.collector_meta.samples_collected,
      samplesDropped: r.collector_meta.samples_dropped,
      samplerCpuPct: r.collector_meta.sampler_cpu_pct,
      samplerPeakRssMib: round2(r.collector_meta.sampler_peak_rss_kib / 1024),
      forensicsMs: r.collector_meta.forensics_ms,
      warnings: r.collector_meta.warnings,
    },
    highlights,
  };
}
