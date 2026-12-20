import type { LoadedReport } from "../schema/xray.js";
import { analyzeBuild, isCacheBucket, percentile, round2 } from "./build-analyzer.js";
import { computeSkuRatio } from "./cpu-skus.js";
import { detectProviderFromReport } from "./provider-catalog.js";

export interface StepDiffRow {
  name: string;
  status: "changed" | "added" | "removed";
  baseMs: number | null;
  headMs: number | null;
  deltaMs: number;
  deltaPct: number | null;
  baseCoreSeconds: number | null;
  headCoreSeconds: number | null;
  basePeakMemMib: number | null;
  headPeakMemMib: number | null;
}

export interface ToolDiffRow {
  comm: string;
  baseCpuMs: number;
  headCpuMs: number;
  deltaCpuMs: number;
  basePeakRssMib: number;
  headPeakRssMib: number;
  deltaRssMib: number;
}

export interface RunComparisonResult {
  mode: "single_pair" | "cohort";
  baseCount: number;
  headCount: number;
  environmentChanges: {
    skuMismatch: boolean;
    baseSku: string;
    headSku: string;
    providerMismatch: boolean;
    baseProvider: string;
    headProvider: string;
    kernelChanged: boolean;
    baseKernel: string;
    headKernel: string;
    coreCountChanged: boolean;
    baseCpus: number;
    headCpus: number;
    diskTransportChanged: boolean;
    baseDiskTransport: string;
    headDiskTransport: string;
  };
  totals: {
    baseWallMs: number;
    headWallMs: number;
    rawDeltaMs: number;
    rawDeltaPct: number | null;
    skuNormalizationRatio: number;
    skuNormalizationSource: "explicit_index" | "catalog" | "none";
    normalizedHeadWallMs: number;
    normalizedDeltaMs: number;
    normalizedDeltaPct: number | null;
    baseCoreSeconds: number;
    headCoreSeconds: number;
    coreSecondsDelta: number;
    basePeakMemMib: number;
    headPeakMemMib: number;
    peakMemDeltaMib: number;
    baseDiskWriteMib: number;
    headDiskWriteMib: number;
    diskWriteDeltaMib: number;
    baseNetRxMib: number;
    headNetRxMib: number;
    baseNetTxMib: number;
    headNetTxMib: number;
  };
  attribution: {
    hardwareSkuShiftEstMs: number;
    osToolchainDeltaMs: number;
    cacheLifecycleDeltaMs: number;
    coreWorkDeltaMs: number;
    otherDeltaMs: number;
  };
  stepDiffs: StepDiffRow[];
  toolDiffs: ToolDiffRow[];
  addedFindings: string[];
  resolvedFindings: string[];
  summary: string;
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  return percentile([...vals].sort((a, b) => a - b), 50);
}

function aggregateBucketMs(reports: LoadedReport[], predicate: (bucket: string) => boolean): number {
  const vals = reports.map((l) =>
    (l.report.amdahl?.buckets ?? [])
      .filter((b) => predicate(b.bucket))
      .reduce((acc, b) => acc + b.duration_ms, 0),
  );
  return Math.round(median(vals));
}

export function compareRuns(
  baseReports: LoadedReport[],
  headReports: LoadedReport[],
): RunComparisonResult {
  if (baseReports.length === 0 || headReports.length === 0) {
    throw new Error("Both base and head require at least one X-Ray report.");
  }

  const baseAnalyses = baseReports.map((r) => analyzeBuild(r));
  const headAnalyses = headReports.map((r) => analyzeBuild(r));
  const bRep = baseReports[0]!;
  const hRep = headReports[0]!;
  const bProv = detectProviderFromReport(bRep.report, bRep.enrichment).provider;
  const hProv = detectProviderFromReport(hRep.report, hRep.enrichment).provider;

  const bDisk = bRep.report.storage.mounts.find((m) => m.path === "/")?.transport ?? "unknown";
  const hDisk = hRep.report.storage.mounts.find((m) => m.path === "/")?.transport ?? "unknown";
  const skuRatio = computeSkuRatio(bRep.report.hardware, hRep.report.hardware, "multi_thread");
  const skuMismatch = skuRatio.baseSku !== skuRatio.headSku;

  const baseWallMs = Math.round(median(baseAnalyses.map((a) => a.vitalSigns.wallMs)));
  const headWallMs = Math.round(median(headAnalyses.map((a) => a.vitalSigns.wallMs)));
  const rawDeltaMs = headWallMs - baseWallMs;
  const rawDeltaPct = baseWallMs > 0 ? round2((rawDeltaMs / baseWallMs) * 100) : null;

  const normalizedHeadWallMs = Math.round(headWallMs * skuRatio.ratio);
  const normalizedDeltaMs = normalizedHeadWallMs - baseWallMs;
  const normalizedDeltaPct = baseWallMs > 0 ? round2((normalizedDeltaMs / baseWallMs) * 100) : null;

  const baseCoreSeconds = round2(median(baseAnalyses.map((a) => a.vitalSigns.coreSeconds)));
  const headCoreSeconds = round2(median(headAnalyses.map((a) => a.vitalSigns.coreSeconds)));
  const basePeakMem = Math.round(median(baseAnalyses.map((a) => a.vitalSigns.peakMemUsedMib)));
  const headPeakMem = Math.round(median(headAnalyses.map((a) => a.vitalSigns.peakMemUsedMib)));
  const baseDiskW = round2(median(baseAnalyses.map((a) => a.vitalSigns.diskWriteMib)));
  const headDiskW = round2(median(headAnalyses.map((a) => a.vitalSigns.diskWriteMib)));
  const baseRx = round2(median(baseAnalyses.map((a) => a.vitalSigns.netRxMib)));
  const headRx = round2(median(headAnalyses.map((a) => a.vitalSigns.netRxMib)));
  const baseTx = round2(median(baseAnalyses.map((a) => a.vitalSigns.netTxMib)));
  const headTx = round2(median(headAnalyses.map((a) => a.vitalSigns.netTxMib)));

  // Attribution breakdown.
  const hardwareSkuShiftEstMs = skuMismatch ? headWallMs - normalizedHeadWallMs : 0;
  const osToolchainDeltaMs =
    aggregateBucketMs(headReports, (b) => b === "os_toolchain") -
    aggregateBucketMs(baseReports, (b) => b === "os_toolchain");
  const cacheLifecycleDeltaMs =
    aggregateBucketMs(headReports, isCacheBucket) -
    aggregateBucketMs(baseReports, isCacheBucket);
  const coreWorkDeltaMs =
    aggregateBucketMs(headReports, (b) => b === "build" || b === "lint_typecheck" || b === "test") -
    aggregateBucketMs(baseReports, (b) => b === "build" || b === "lint_typecheck" || b === "test");
  const otherDeltaMs =
    rawDeltaMs - (hardwareSkuShiftEstMs + osToolchainDeltaMs + cacheLifecycleDeltaMs + coreWorkDeltaMs);

  // Per-step median alignment.
  const collectStepMedians = (reps: LoadedReport[]) => {
    const map = new Map<string, { dur: number[]; cs: number[]; mem: number[] }>();
    for (const l of reps) {
      for (const s of l.report.steps) {
        if (s.skipped) continue;
        const entry = map.get(s.name) ?? { dur: [], cs: [], mem: [] };
        entry.dur.push(s.duration_ms);
        entry.cs.push(s.cpu_core_seconds);
        entry.mem.push(s.peak_mem_used_mib);
        map.set(s.name, entry);
      }
    }
    return map;
  };
  const bSteps = collectStepMedians(baseReports);
  const hSteps = collectStepMedians(headReports);
  const stepDiffs: StepDiffRow[] = [];

  for (const [name, b] of bSteps.entries()) {
    const h = hSteps.get(name);
    const bMs = Math.round(median(b.dur));
    if (h) {
      const hMs = Math.round(median(h.dur));
      const dMs = hMs - bMs;
      stepDiffs.push({
        name,
        status: "changed",
        baseMs: bMs,
        headMs: hMs,
        deltaMs: dMs,
        deltaPct: bMs > 0 ? round2((dMs / bMs) * 100) : null,
        baseCoreSeconds: round2(median(b.cs)),
        headCoreSeconds: round2(median(h.cs)),
        basePeakMemMib: Math.round(median(b.mem)),
        headPeakMemMib: Math.round(median(h.mem)),
      });
      hSteps.delete(name);
    } else {
      stepDiffs.push({
        name,
        status: "removed",
        baseMs: bMs,
        headMs: null,
        deltaMs: -bMs,
        deltaPct: -100,
        baseCoreSeconds: round2(median(b.cs)),
        headCoreSeconds: null,
        basePeakMemMib: Math.round(median(b.mem)),
        headPeakMemMib: null,
      });
    }
  }
  for (const [name, h] of hSteps.entries()) {
    const hMs = Math.round(median(h.dur));
    stepDiffs.push({
      name,
      status: "added",
      baseMs: null,
      headMs: hMs,
      deltaMs: hMs,
      deltaPct: null,
      baseCoreSeconds: null,
      headCoreSeconds: round2(median(h.cs)),
      basePeakMemMib: null,
      headPeakMemMib: Math.round(median(h.mem)),
    });
  }
  stepDiffs.sort((a, b) => Math.abs(b.deltaMs) - Math.abs(a.deltaMs));

  // Tool rollup diffs.
  const collectTools = (reps: LoadedReport[]) => {
    const map = new Map<string, { cpu: number; rss: number }>();
    for (const l of reps) {
      for (const t of l.report.tool_rollups) {
        const cur = map.get(t.comm) ?? { cpu: 0, rss: 0 };
        cur.cpu += t.total_cpu_ms;
        cur.rss = Math.max(cur.rss, t.peak_rss_mib);
        map.set(t.comm, cur);
      }
    }
    const out = new Map<string, { cpu: number; rss: number }>();
    for (const [k, v] of map.entries()) {
      out.set(k, { cpu: Math.round(v.cpu / reps.length), rss: v.rss });
    }
    return out;
  };
  const bTools = collectTools(baseReports);
  const hTools = collectTools(headReports);
  const allTools = new Set([...bTools.keys(), ...hTools.keys()]);
  const toolDiffs: ToolDiffRow[] = Array.from(allTools)
    .map((comm) => {
      const bt = bTools.get(comm) ?? { cpu: 0, rss: 0 };
      const ht = hTools.get(comm) ?? { cpu: 0, rss: 0 };
      return {
        comm,
        baseCpuMs: bt.cpu,
        headCpuMs: ht.cpu,
        deltaCpuMs: ht.cpu - bt.cpu,
        basePeakRssMib: bt.rss,
        headPeakRssMib: ht.rss,
        deltaRssMib: ht.rss - bt.rss,
      };
    })
    .sort((a, b) => Math.abs(b.deltaCpuMs) - Math.abs(a.deltaCpuMs))
    .slice(0, 15);

  const bFindings = new Set(bRep.report.findings.map((f) => `${f.id}: ${f.title}`));
  const hFindings = new Set(hRep.report.findings.map((f) => `${f.id}: ${f.title}`));
  const addedFindings = Array.from(hFindings).filter((f) => !bFindings.has(f));
  const resolvedFindings = Array.from(bFindings).filter((f) => !hFindings.has(f));

  const notes: string[] = [];
  if (skuMismatch) notes.push(`CPU SKU shift (${skuRatio.baseSku} → ${skuRatio.headSku}, ratio ${skuRatio.ratio}x)`);
  if (bProv !== hProv) notes.push(`provider shift (${bProv} → ${hProv})`);
  if (bRep.report.hardware.kernel_release !== hRep.report.hardware.kernel_release) {
    notes.push(`kernel change (${bRep.report.hardware.kernel_release} → ${hRep.report.hardware.kernel_release})`);
  }

  const sign = rawDeltaMs >= 0 ? "+" : "";
  const normSign = normalizedDeltaMs >= 0 ? "+" : "";
  const summary =
    `Wall-clock changed ${(baseWallMs / 1000).toFixed(1)}s → ${(headWallMs / 1000).toFixed(1)}s (${sign}${(rawDeltaMs / 1000).toFixed(1)}s${rawDeltaPct !== null ? `, ${sign}${rawDeltaPct}%` : ""})` +
    (skuMismatch && skuRatio.source !== "none"
      ? `; SKU-normalized delta is ${normSign}${(normalizedDeltaMs / 1000).toFixed(1)}s.`
      : ".") +
    (notes.length > 0 ? ` Environment diffs: ${notes.join(", ")}.` : "");

  return {
    mode: baseReports.length === 1 && headReports.length === 1 ? "single_pair" : "cohort",
    baseCount: baseReports.length,
    headCount: headReports.length,
    environmentChanges: {
      skuMismatch,
      baseSku: skuRatio.baseSku,
      headSku: skuRatio.headSku,
      providerMismatch: bProv !== hProv,
      baseProvider: bProv,
      headProvider: hProv,
      kernelChanged: bRep.report.hardware.kernel_release !== hRep.report.hardware.kernel_release,
      baseKernel: bRep.report.hardware.kernel_release,
      headKernel: hRep.report.hardware.kernel_release,
      coreCountChanged: bRep.report.hardware.logical_cpus !== hRep.report.hardware.logical_cpus,
      baseCpus: bRep.report.hardware.logical_cpus,
      headCpus: hRep.report.hardware.logical_cpus,
      diskTransportChanged: bDisk !== hDisk,
      baseDiskTransport: bDisk,
      headDiskTransport: hDisk,
    },
    totals: {
      baseWallMs,
      headWallMs,
      rawDeltaMs,
      rawDeltaPct,
      skuNormalizationRatio: skuRatio.ratio,
      skuNormalizationSource: skuRatio.source,
      normalizedHeadWallMs,
      normalizedDeltaMs,
      normalizedDeltaPct,
      baseCoreSeconds,
      headCoreSeconds,
      coreSecondsDelta: round2(headCoreSeconds - baseCoreSeconds),
      basePeakMemMib: basePeakMem,
      headPeakMemMib: headPeakMem,
      peakMemDeltaMib: headPeakMem - basePeakMem,
      baseDiskWriteMib: baseDiskW,
      headDiskWriteMib: headDiskW,
      diskWriteDeltaMib: round2(headDiskW - baseDiskW),
      baseNetRxMib: baseRx,
      headNetRxMib: headRx,
      baseNetTxMib: baseTx,
      headNetTxMib: headTx,
    },
    attribution: {
      hardwareSkuShiftEstMs,
      osToolchainDeltaMs,
      cacheLifecycleDeltaMs,
      coreWorkDeltaMs,
      otherDeltaMs,
    },
    stepDiffs: stepDiffs.slice(0, 30),
    toolDiffs,
    addedFindings,
    resolvedFindings,
    summary,
  };
}
