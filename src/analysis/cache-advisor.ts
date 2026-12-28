import type { LoadedReport } from "../schema/xray.js";
import { analyzeBuild, isCacheBucket, round2 } from "./build-analyzer.js";

export type CacheOpportunityVerdict =
  | "HIGH_IMPACT_WARMSTASH_CANDIDATE"
  | "MODERATE_WARMSTASH_CANDIDATE"
  | "ALREADY_OPTIMIZED_WITH_WARMSTASH"
  | "LOW_CACHE_IMPACT_FIX_OTHER_FIRST";

export interface CacheAdvisorOptions {
  runsPerMonth?: number;
  devHourlyRateUsd?: number;
  customRatePerMin?: number;
  activeBranches?: number;
}

export interface WarmstashTierRecommendation {
  name: "Free" | "Pro" | "Team" | "Enterprise";
  monthlyPriceUsd: number;
  storageQuotaLabel: string;
  estimatedWorkingSetGib: number;
  rationale: string;
}

export interface CacheSignal {
  signal: string;
  severity: "high" | "medium" | "low" | "ok";
  evidence: string;
  warmstashAdvantage: string;
}

export interface CacheOpportunityAnalysis {
  reportsAnalyzed: number;
  verdict: CacheOpportunityVerdict;
  verdictSummary: string;
  detectedEcosystems: string[];
  currentCacheSolution: string;
  cacheMetrics: {
    avgJobWallMs: number;
    avgCacheRestoreMs: number;
    avgCacheSaveMs: number;
    avgCacheLifecycleMs: number;
    cacheLifecycleSharePct: number;
    zeroCeilingSpeedup: number | null;
    avgCacheNetRxMib: number;
    avgCacheNetTxMib: number;
    avgCacheDiskWriteMib: number;
    observedCacheDirGib: number;
    projectedMultiBranchGib: number;
    exceedsGithub10GbCap: boolean;
  };
  environmentReadiness: {
    osFamily: string;
    erofsLoaded: boolean;
    overlayLoaded: boolean;
    kernelRelease: string;
    linux700Warning: boolean;
    notes: string;
  };
  signals: CacheSignal[];
  estimatedSavings: {
    conservativeSecondsPerRun: number;
    expectedSecondsPerRun: number;
    amdahlUpperBoundSecondsPerRun: number;
    monthlyCiMinutesSaved: number;
    monthlyComputeSavingsUsd: number;
    monthlyDevHoursSaved: number;
    monthlyBlendedValueUsd: number | null;
  };
  recommendedWarmstashTier: WarmstashTierRecommendation;
  netMonthlyRoiUsd: number;
  nonCacheBlockers: string[];
  migrationKit: {
    yamlSnippet: string;
    cliCommands: string[];
    links: Array<{ label: string; url: string }>;
  };
  honestyNote: string;
}

function detectEcosystems(reports: LoadedReport[]): string[] {
  const found = new Set<string>();
  for (const l of reports) {
    const r = l.report;
    for (const dir of r.workspace_forensics?.cache_dirs ?? []) {
      if (!dir.exists) continue;
      if (dir.kind === "cargo_target") found.add("rust");
      if (dir.kind === "next_cache") {
        found.add("nextjs");
        found.add("typescript");
      }
      if (dir.kind === "eslint_cache") found.add("typescript");
      if (dir.kind === "turbo_cache") {
        found.add("turborepo");
        found.add("typescript");
      }
      if (dir.kind === "ccache") found.add("cpp");
    }
    for (const t of r.tool_rollups) {
      const c = t.comm.toLowerCase();
      if (c === "cargo" || c === "rustc") found.add("rust");
      if (c === "pnpm" || c === "npm" || c === "yarn" || c === "tsc" || c === "eslint") found.add("typescript");
      if (c === "next") found.add("nextjs");
      if (c === "turbo") found.add("turborepo");
      if (c === "cmake" || c === "ninja" || c === "ccache" || c === "gcc" || c === "clang" || c === "g++" || c === "clang++") found.add("cpp");
      if (c === "go") found.add("go");
      if (c === "pytest" || c === "uv" || c === "pip" || c === "pip3") found.add("python");
      if (c === "docker" || c === "buildx") found.add("docker");
    }
    for (const s of r.steps) {
      const n = s.name.toLowerCase();
      if (n.includes("cargo") || n.includes("rust")) found.add("rust");
      if (n.includes("pnpm") || n.includes("npm") || n.includes("tsc") || n.includes("eslint")) found.add("typescript");
      if (n.includes("next build")) found.add("nextjs");
      if (n.includes("cmake") || n.includes("ninja")) found.add("cpp");
      if (n.includes("go build") || n.includes("go test")) found.add("go");
      if (n.includes("pytest") || n.includes("uv sync")) found.add("python");
      if (n.includes("docker build")) found.add("docker");
    }
  }
  return Array.from(found);
}

function detectCurrentCacheSolution(reports: LoadedReport[]): string {
  for (const l of reports) {
    const r = l.report;
    if (r.annotations["cache_provider"]?.toLowerCase().includes("warmstash")) {
      return "warmstash/cache";
    }
    for (const s of r.steps) {
      const low = s.name.toLowerCase();
      if (low.includes("warmstash/cache") || low.includes("warmstash cache")) return "warmstash/cache";
      if (low.includes("rust-cache") || low.includes("swatinem/rust-cache")) return "Swatinem/rust-cache";
      if (low.includes("nscloud-cache")) return "nscloud-cache-action";
      if (low.includes("stickydisk")) return "stickydisk";
      if (low.includes("actions/cache") || low.includes("restore cache") || low.includes("save cache")) {
        return "actions/cache";
      }
    }
  }
  return "none";
}

function buildYamlSnippet(ecosystems: string[]): string {
  const hasRust = ecosystems.includes("rust");
  const hasNext = ecosystems.includes("nextjs");
  const hasTs = ecosystems.includes("typescript");
  const hasCpp = ecosystems.includes("cpp");
  const hasGo = ecosystems.includes("go");
  const hasPy = ecosystems.includes("python");

  let extraWith = "";
  if (hasRust) {
    extraWith = `        with:
          preset: rust
          normalize-git-mtimes: clean-dirs`;
  } else if (hasNext) {
    extraWith = `        with:
          preset: nextjs`;
  } else if (hasTs) {
    extraWith = `        with:
          preset: pnpm`;
  } else if (hasCpp) {
    extraWith = `        with:
          preset: ccache
          normalize-git-mtimes: clean-dirs`;
  } else if (hasGo) {
    extraWith = `        with:
          preset: go`;
  } else if (hasPy) {
    extraWith = `        with:
          preset: uv`;
  } else {
    extraWith = `        # Auto-detects 22 ecosystems automatically (29 presets available)`;
  }

  return `permissions:
  contents: read
  id-token: write

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: warmstash/cache@v1
${extraWith}
      # Remove legacy actions/cache or Swatinem/rust-cache steps
`;
}

function selectWarmstashTier(projectedGib: number): WarmstashTierRecommendation {
  if (projectedGib <= 10) {
    return {
      name: "Free",
      monthlyPriceUsd: 0,
      storageQuotaLabel: "10 GB storage · $0 egress",
      estimatedWorkingSetGib: projectedGib,
      rationale: "Working set fits within WarmStash Free (10 GB, up to 3 repos) so you can validate on real PRs at $0.",
    };
  }
  if (projectedGib <= 50) {
    return {
      name: "Pro",
      monthlyPriceUsd: 19,
      storageQuotaLabel: "50 GB storage · $0 egress",
      estimatedWorkingSetGib: projectedGib,
      rationale: "Exceeds GitHub's 10 GB repo limit across branches; Pro (50 GB, unlimited repos) eliminates eviction churn for $19/mo.",
    };
  }
  if (projectedGib <= 250) {
    return {
      name: "Team",
      monthlyPriceUsd: 79,
      storageQuotaLabel: "250 GB storage · $0 egress",
      estimatedWorkingSetGib: projectedGib,
      rationale: "Large multi-branch monorepo footprint fits comfortably in Team (250 GB + cross-repo shared cache).",
    };
  }
  return {
    name: "Enterprise",
    monthlyPriceUsd: 299,
    storageQuotaLabel: "BYO Bucket (S3, GCS, Azure) · Unlimited",
    estimatedWorkingSetGib: projectedGib,
    rationale: "Very large artifact footprint benefits from Enterprise BYO-Bucket inside your own cloud perimeter.",
  };
}

export function analyzeCacheOpportunity(
  reports: LoadedReport[],
  options: CacheAdvisorOptions = {},
): CacheOpportunityAnalysis {
  if (reports.length === 0) {
    throw new Error("At least one X-Ray report is required for cache opportunity analysis.");
  }

  const runsPerMonth = Math.max(1, options.runsPerMonth ?? 500);
  const activeBranches = Math.max(1, options.activeBranches ?? 4);
  const analyses = reports.map((l) => analyzeBuild(l, options.customRatePerMin));
  const ecosystems = detectEcosystems(reports);
  const currentCacheSolution = detectCurrentCacheSolution(reports);

  const avg = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);

  const avgJobWallMs = Math.round(avg(analyses.map((a) => a.vitalSigns.wallMs)));
  const avgRestoreMs = Math.round(
    avg(
      reports.map((l) =>
        l.report.steps
          .filter((s) => !s.skipped && (s.bucket === "cache_restore" || s.bucket === "cache_lifecycle"))
          .reduce((acc, s) => acc + s.duration_ms, 0),
      ),
    ),
  );
  const avgSaveMs = Math.round(
    avg(
      reports.map((l) =>
        l.report.steps
          .filter((s) => !s.skipped && s.bucket === "cache_save")
          .reduce((acc, s) => acc + s.duration_ms, 0),
      ),
    ),
  );
  const avgCacheLifecycleMs = avgRestoreMs + avgSaveMs;
  const cacheShare = avgJobWallMs > 0 ? Math.min(1, avgCacheLifecycleMs / avgJobWallMs) : 0;
  const zeroCeilingSpeedup =
    avgCacheLifecycleMs > 0 && cacheShare < 0.999 ? round2(1 / (1 - cacheShare)) : null;

  const avgCacheNetRxMib = round2(
    avg(
      reports.map((l) =>
        l.report.steps
          .filter((s) => !s.skipped && isCacheBucket(s.bucket))
          .reduce((acc, s) => acc + s.net_rx_mib, 0),
      ),
    ),
  );
  const avgCacheNetTxMib = round2(
    avg(
      reports.map((l) =>
        l.report.steps
          .filter((s) => !s.skipped && isCacheBucket(s.bucket))
          .reduce((acc, s) => acc + s.net_tx_mib, 0),
      ),
    ),
  );
  const avgCacheDiskWriteMib = round2(
    avg(
      reports.map((l) =>
        l.report.steps
          .filter((s) => !s.skipped && isCacheBucket(s.bucket))
          .reduce((acc, s) => acc + s.disk_write_mib, 0),
      ),
    ),
  );

  const observedCacheDirGib = round2(
    Math.max(...analyses.map((a) => a.forensics.totalCacheDirGib)),
  );
  // Estimate deduplicated multi-branch working set assuming branches share ~65% immutable deps.
  const projectedMultiBranchGib = round2(
    observedCacheDirGib * (1 + Math.max(0, activeBranches - 1) * 0.35),
  );
  const exceedsGithub10GbCap = observedCacheDirGib * activeBranches > 10.0;

  // Evaluate 7 concrete telemetry signals.
  const signals: CacheSignal[] = [];
  let recoverableMs = 0;

  // Signal 1: Cache restore / save overhead.
  if (avgCacheLifecycleMs >= 20_000) {
    signals.push({
      signal: "heavy_cache_lifecycle",
      severity: avgCacheLifecycleMs >= 45_000 ? "high" : "medium",
      evidence: `Cache lifecycle averages ${(avgCacheLifecycleMs / 1000).toFixed(1)}s (${(avgRestoreMs / 1000).toFixed(1)}s restore / ${(avgSaveMs / 1000).toFixed(1)}s save, ${(cacheShare * 100).toFixed(1)}% of wall time).`,
      warmstashAdvantage: "In-kernel EROFS + OverlayFS eliminates tarball unpack (~1-5s warm restore) and skips uploads on exact hits (0s save).",
    });
    recoverableMs += Math.max(0, avgRestoreMs - 3_000) * 0.8 + Math.max(0, avgSaveMs - 2_000) * 0.75;
  } else if (avgCacheLifecycleMs > 0) {
    signals.push({
      signal: "light_cache_lifecycle",
      severity: "ok",
      evidence: `Cache lifecycle is only ${(avgCacheLifecycleMs / 1000).toFixed(1)}s (${(cacheShare * 100).toFixed(1)}% of wall time; 0.0s ceiling ${zeroCeilingSpeedup ?? 1}x).`,
      warmstashAdvantage: "Direct cache restore/save overhead is already small — look at mtime/uncached outputs below before expecting big gains.",
    });
  }

  // Signal 2: Heavy Cache Save TX.
  const hasXray013 = reports.some((l) => l.report.findings.some((f) => f.id === "XRAY-013"));
  if (hasXray013 || avgCacheNetTxMib >= 250 || (avgSaveMs >= 15_000 && avgRestoreMs > 0 && avgSaveMs >= avgRestoreMs * 2)) {
    signals.push({
      signal: "heavy_cache_save",
      severity: "high",
      evidence: `Cache Save uploads ~${avgCacheNetTxMib} MiB over ${(avgSaveMs / 1000).toFixed(1)}s.`,
      warmstashAdvantage: "Content-addressable chunk delta sync uploads only changed chunks instead of re-archiving the full directory.",
    });
  }

  // Signal 3: Uncached tool output dirs (XRAY-006).
  const uncachedFindings = reports.flatMap((l) =>
    l.report.findings.filter((f) => f.id === "XRAY-006"),
  );
  if (uncachedFindings.length > 0) {
    const first = uncachedFindings[0]!;
    const stepMs = Number(first.evidence["step_ms"] ?? 0);
    signals.push({
      signal: "uncached_tool_outputs",
      severity: "high",
      evidence: `${uncachedFindings.length} uncached tool output finding(s): ${uncachedFindings.map((f) => String(f.evidence["path_label"] ?? f.title)).slice(0, 4).join(", ")}.`,
      warmstashAdvantage: "WarmStash presets automatically capture .eslintcache, .next/cache, .turbo, target/, and ccache without manual path wiring.",
    });
    if (stepMs >= 15_000) {
      recoverableMs += stepMs * 0.45;
    }
  }

  // Signal 4: Git mtime reset with native build tools (XRAY-005).
  const hasMtimeReset = reports.some(
    (l) =>
      l.report.findings.some((f) => f.id === "XRAY-005") ||
      (l.report.workspace_forensics?.mtime?.uniform_reset_detected &&
        (ecosystems.includes("rust") || ecosystems.includes("cpp"))),
  );
  if (hasMtimeReset) {
    const buildStepMs = avg(
      reports.map((l) =>
        l.report.steps
          .filter((s) => !s.skipped && s.bucket === "build")
          .reduce((acc, s) => acc + s.duration_ms, 0),
      ),
    );
    signals.push({
      signal: "mtime_reset_rebuild_risk",
      severity: "high",
      evidence: "Uniform checkout mtime reset detected alongside incremental native compiler (Cargo/CMake/Ninja).",
      warmstashAdvantage: "Built-in normalize-git-mtimes: clean-dirs prevents silent full crate/object recompilation (saved 1m 45s on tauri-apps/tauri).",
    });
    recoverableMs += Math.min(90_000, buildStepMs * 0.35);
  }

  // Signal 5: High disk write/unpack tax during restore/deps.
  const depDiskWriteMib = avg(
    reports.map((l) =>
      l.report.steps
        .filter((s) => !s.skipped && (s.bucket === "dependencies" || isCacheBucket(s.bucket)))
        .reduce((acc, s) => acc + s.disk_write_mib, 0),
    ),
  );
  if (depDiskWriteMib >= 512) {
    signals.push({
      signal: "disk_unpack_tax",
      severity: "medium",
      evidence: `Cache/dependency stages write ~${round2(depDiskWriteMib)} MiB to disk per run.`,
      warmstashAdvantage: "Zero-wait virtual EROFS + OverlayFS mount avoids extracting 150k+ files onto ext4.",
    });
  }

  // Signal 6: 10 GB GitHub repo cap eviction cliff.
  if (exceedsGithub10GbCap) {
    signals.push({
      signal: "github_10gb_eviction_cliff",
      severity: "high",
      evidence: `Observed ${observedCacheDirGib} GiB cache working set (~${round2(observedCacheDirGib * activeBranches)} GiB naive across ${activeBranches} active branches vs GitHub's 10 GB shared repo cap).`,
      warmstashAdvantage: "Chunk-level dedup + isolated per-PR namespaces + 50–250+ GB managed storage (or Enterprise BYO-Bucket) eliminates eviction churn.",
    });
  }

  // Signal 7: Kernel & runner readiness.
  const refHw = reports[0]!.report.hardware;
  const linux700Warning = refHw.kernel_release.startsWith("7.0.0");
  signals.push({
    signal: "kernel_readiness",
    severity: refHw.os_family === "linux" ? (linux700Warning ? "low" : "ok") : "low",
    evidence: `${refHw.os_family} / kernel ${refHw.kernel_release} · overlay=${refHw.overlay_loaded} · erofs=${refHw.erofs_loaded}.`,
    warmstashAdvantage:
      refHw.os_family === "linux"
        ? linux700Warning
          ? "Linux 7.0.0 detected: WarmStash v0.1.22+ uses ublk_drv + virtual EROFS to stay fast; keep runner kernel in mind for buffered reads."
          : "Linux runner supports kernel-native EROFS + OverlayFS virtual mounting with zero runner migration."
        : "WarmStash supports macOS/Windows runners via fast fallback cache mode (Linux gets full kernel-native EROFS/CoW speed).",
  });

  // Non-cache blockers for Amdahl honesty!
  const nonCacheBlockers: string[] = [];
  const avgOsMs = avg(
    reports.map((l) =>
      (l.report.amdahl?.buckets ?? [])
        .filter((b) => b.bucket === "os_toolchain")
        .reduce((a, b) => a + b.duration_ms, 0),
    ),
  );
  if (avgOsMs >= 20_000) {
    nonCacheBlockers.push(
      `OS/Toolchain install takes ${(avgOsMs / 1000).toFixed(1)}s — containerize apt/rustup layers (caching won't remove this).`,
    );
  }
  const hasFetchDepth0 = reports.some((l) => l.report.workspace_forensics?.git?.fetch_depth_zero_suspected);
  if (hasFetchDepth0) {
    nonCacheBlockers.push("Checkout uses suspected fetch-depth: 0 — switch to fetch-depth: 1.");
  }
  const avgSingleCore = avg(
    reports.map((l) =>
      l.report.steps
        .filter((s) => !s.skipped && s.bottleneck_badge === "single_core_bound")
        .reduce((a, s) => a + s.duration_ms, 0),
    ),
  );
  if (avgSingleCore >= 30_000) {
    nonCacheBlockers.push(
      `Single-core bound work (${(avgSingleCore / 1000).toFixed(1)}s/run) won't disappear from caching alone unless tool incremental outputs (.eslintcache/tsconfig) are cached.`,
    );
  }

  // Strictly bound estimated savings by Amdahl non-OS/non-setup ceiling!
  const amdahlUpperBoundMs = Math.max(
    0,
    avgJobWallMs - avgOsMs - 5_000,
  );
  const cappedExpectedMs = Math.min(recoverableMs, amdahlUpperBoundMs * 0.7);
  const expectedSecondsPerRun =
    currentCacheSolution === "warmstash/cache"
      ? 0
      : round2(cappedExpectedMs / 1000);
  const conservativeSecondsPerRun = round2(expectedSecondsPerRun * 0.6);

  const avgRatePerMin = avg(analyses.map((a) => a.provider.ratePerMinUsd));
  const monthlyCiMinutesSaved = round2((expectedSecondsPerRun / 60) * runsPerMonth);
  const monthlyComputeSavingsUsd = round2(monthlyCiMinutesSaved * avgRatePerMin);
  const monthlyDevHoursSaved = round2((expectedSecondsPerRun / 3600) * runsPerMonth);
  const monthlyBlendedValueUsd =
    options.devHourlyRateUsd !== undefined
      ? round2(monthlyComputeSavingsUsd + monthlyDevHoursSaved * options.devHourlyRateUsd)
      : null;

  const recommendedWarmstashTier = selectWarmstashTier(
    Math.max(projectedMultiBranchGib, observedCacheDirGib),
  );
  const valueForRoi = monthlyBlendedValueUsd ?? monthlyComputeSavingsUsd;
  const netMonthlyRoiUsd = round2(valueForRoi - recommendedWarmstashTier.monthlyPriceUsd);

  // Determine honest verdict.
  const highSignals = signals.filter((s) => s.severity === "high").length;
  let verdict: CacheOpportunityVerdict;
  let verdictSummary: string;

  if (currentCacheSolution === "warmstash/cache") {
    verdict = "ALREADY_OPTIMIZED_WITH_WARMSTASH";
    verdictSummary = `This job already runs warmstash/cache (avg cache lifecycle ${(avgCacheLifecycleMs / 1000).toFixed(1)}s). Focus next on non-cache blockers${nonCacheBlockers.length > 0 ? `: ${nonCacheBlockers[0]}` : " (OS setup, single-core steps, or runner rightsizing)"}.`;
  } else if (
    expectedSecondsPerRun < 10 &&
    !hasMtimeReset &&
    !exceedsGithub10GbCap &&
    uncachedFindings.length === 0 &&
    avgCacheLifecycleMs <= 15_000
  ) {
    verdict = "LOW_CACHE_IMPACT_FIX_OTHER_FIRST";
    verdictSummary = `Cache lifecycle is only ${(avgCacheLifecycleMs / 1000).toFixed(1)}s (${(cacheShare * 100).toFixed(1)}% of wall time; 0.0s ceiling ${zeroCeilingSpeedup ?? 1}x). Switching caches yields minimal speedup — prioritize ${nonCacheBlockers[0] ?? "non-cache compute steps and runner rightsizing"} first.`;
  } else if (expectedSecondsPerRun >= 25 || highSignals >= 2) {
    verdict = "HIGH_IMPACT_WARMSTASH_CANDIDATE";
    verdictSummary = `Strong WarmStash candidate: est. ${conservativeSecondsPerRun}–${expectedSecondsPerRun}s/run recoverable (${monthlyCiMinutesSaved} CI min/mo, ~$${monthlyComputeSavingsUsd.toFixed(2)}/mo compute${monthlyBlendedValueUsd !== null ? `, ~$${monthlyBlendedValueUsd.toFixed(2)}/mo incl. dev time` : ""}) without migrating runners.`;
  } else {
    verdict = "MODERATE_WARMSTASH_CANDIDATE";
    verdictSummary = `Moderate cache upside (~${conservativeSecondsPerRun}–${expectedSecondsPerRun}s/run recoverable). Worth testing on one isolated draft benchmark PR with a 1-commit revert.`;
  }

  const links: Array<{ label: string; url: string }> = [
    { label: "Open WarmStash X-Ray & Join Cache Waitlist (GitHub App)", url: "https://app.warmstash.com/xray" },
    { label: "WarmStash Cache Onboarding Guide", url: "https://warmstash.com/cache/" },
    { label: "WarmStash Zero-Upload Workflow Migrator", url: "https://warmstash.com/migrate/" },
    { label: "CPU-Matched Public Benchmarks", url: "https://warmstash.com/benchmarks/" },
  ];
  if (currentCacheSolution === "Swatinem/rust-cache") {
    links.push({ label: "WarmStash vs Swatinem/rust-cache", url: "https://warmstash.com/vs/rust-cache/" });
  } else if (currentCacheSolution === "actions/cache") {
    links.push({ label: "WarmStash vs GitHub actions/cache", url: "https://warmstash.com/vs/actions-cache/" });
  }
  if (exceedsGithub10GbCap) {
    links.push({
      label: "Bypassing GitHub's 10 GB Cache Limit",
      url: "https://warmstash.com/guides/github-actions-10gb-cache-limit/",
    });
  }
  if (ecosystems.includes("rust")) {
    links.push({
      label: "Stopping Cargo Rebuilds in GitHub Actions",
      url: "https://warmstash.com/guides/cargo-rebuilds-github-actions/",
    });
  }
  if (ecosystems.includes("typescript")) {
    links.push({ label: "WarmStash pnpm Preset", url: "https://warmstash.com/presets/pnpm/" });
  }
  links.push({ label: "WarmStash Pricing", url: "https://warmstash.com/pricing/" });

  return {
    reportsAnalyzed: reports.length,
    verdict,
    verdictSummary,
    detectedEcosystems: ecosystems,
    currentCacheSolution,
    cacheMetrics: {
      avgJobWallMs,
      avgCacheRestoreMs: avgRestoreMs,
      avgCacheSaveMs: avgSaveMs,
      avgCacheLifecycleMs,
      cacheLifecycleSharePct: round2(cacheShare * 100),
      zeroCeilingSpeedup,
      avgCacheNetRxMib,
      avgCacheNetTxMib,
      avgCacheDiskWriteMib: avgCacheDiskWriteMib,
      observedCacheDirGib,
      projectedMultiBranchGib,
      exceedsGithub10GbCap,
    },
    environmentReadiness: {
      osFamily: refHw.os_family,
      erofsLoaded: refHw.erofs_loaded,
      overlayLoaded: refHw.overlay_loaded,
      kernelRelease: refHw.kernel_release,
      linux700Warning,
      notes:
        refHw.os_family === "linux"
          ? "Ready for kernel-native EROFS + OverlayFS CoW caching on existing runners."
          : "Non-Linux runner uses standard fallback cache mode.",
    },
    signals,
    estimatedSavings: {
      conservativeSecondsPerRun,
      expectedSecondsPerRun,
      amdahlUpperBoundSecondsPerRun: round2(amdahlUpperBoundMs / 1000),
      monthlyCiMinutesSaved,
      monthlyComputeSavingsUsd,
      monthlyDevHoursSaved,
      monthlyBlendedValueUsd,
    },
    recommendedWarmstashTier,
    netMonthlyRoiUsd,
    nonCacheBlockers,
    migrationKit: {
      yamlSnippet: buildYamlSnippet(ecosystems),
      cliCommands: [
        "npx @warmstash/init --dry-run",
        "npx @warmstash/init --benchmark-pr --wait",
      ],
      links,
    },
    honestyNote:
      "Estimates are strictly bounded by Amdahl's law (OS/toolchain installs and non-cache CPU work are excluded). Validate on an isolated draft benchmark PR with `npx @warmstash/init --benchmark-pr --wait` and revert in one commit if net savings are below expectations.",
  };
}
