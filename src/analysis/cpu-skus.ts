import type { HardwareFingerprint } from "../schema/xray.js";

export interface CpuSkuProfile {
  skuKey: string;
  label: string;
  arch: "x86_64" | "arm64";
  tier: "fast-baremetal" | "fast" | "baseline" | "arm64-fast" | "arm64";
  /** Relative single-thread throughput vs baseline `epyc-7763` = 1.0. */
  singleThreadIndex: number;
  /** Relative per-vCPU multi-thread throughput vs baseline `epyc-7763` = 1.0. */
  multiThreadIndex: number;
  typicalProviders: string[];
  provenance: "empirical" | "estimated";
  notes: string;
  patterns: string[];
}

export const CPU_SKU_CATALOG: CpuSkuProfile[] = [
  {
    skuKey: "xeon-6975p-c",
    label: "Intel Xeon 6975P-C (Granite Rapids)",
    arch: "x86_64",
    tier: "fast",
    singleThreadIndex: 1.32,
    multiThreadIndex: 1.35,
    typicalProviders: ["github-hosted"],
    provenance: "empirical",
    notes: "Fastest observed standard ubuntu-24.04 SKU; frequently paired with local NVMe.",
    patterns: ["6975p-c"],
  },
  {
    skuKey: "xeon-6973p-c",
    label: "Intel Xeon 6973P-C (Granite Rapids)",
    arch: "x86_64",
    tier: "fast",
    singleThreadIndex: 1.32,
    multiThreadIndex: 1.35,
    typicalProviders: ["github-hosted"],
    provenance: "empirical",
    notes: "Granite Rapids fast SKU observed on Azure/GHA hosted runners.",
    patterns: ["6973p-c"],
  },
  {
    skuKey: "xeon-8573c",
    label: "Intel Xeon Platinum 8573C (Emerald Rapids)",
    arch: "x86_64",
    tier: "fast",
    singleThreadIndex: 1.24,
    multiThreadIndex: 1.26,
    typicalProviders: ["github-hosted"],
    provenance: "empirical",
    notes: "Observed fast ubuntu-24.04 Azure SKU.",
    patterns: ["8573c"],
  },
  {
    skuKey: "epyc-9v74",
    label: "AMD EPYC 9V74 (Genoa)",
    arch: "x86_64",
    tier: "fast",
    singleThreadIndex: 1.26,
    multiThreadIndex: 1.30,
    typicalProviders: ["github-hosted"],
    provenance: "empirical",
    notes: "Observed fast ubuntu-24.04 Genoa SKU on Azure.",
    patterns: ["epyc 9v74"],
  },
  {
    skuKey: "epyc-9v45",
    label: "AMD EPYC 9V45 (Turin)",
    arch: "x86_64",
    tier: "fast",
    singleThreadIndex: 1.34,
    multiThreadIndex: 1.38,
    typicalProviders: ["github-hosted"],
    provenance: "empirical",
    notes: "Turin (Zen 5) fast SKU observed on Azure/GHA hosted runners.",
    patterns: ["epyc 9v45"],
  },
  {
    skuKey: "epyc-7763",
    label: "AMD EPYC 7763 (Milan)",
    arch: "x86_64",
    tier: "baseline",
    singleThreadIndex: 1.0,
    multiThreadIndex: 1.0,
    typicalProviders: ["github-hosted"],
    provenance: "empirical",
    notes: "Reference baseline (1.00x); noticeably slower compile speed than Granite Rapids / Genoa.",
    patterns: ["epyc 7763"],
  },
  {
    skuKey: "xeon-8370c",
    label: "Intel Xeon Platinum 8370C (Ice Lake)",
    arch: "x86_64",
    tier: "baseline",
    singleThreadIndex: 0.96,
    multiThreadIndex: 0.95,
    typicalProviders: ["github-hosted"],
    provenance: "estimated",
    notes: "Common legacy Azure ubuntu-24.04/22.04 SKU.",
    patterns: ["8370c"],
  },
  {
    skuKey: "cobalt-100",
    label: "Microsoft Cobalt 100 (ARM Neoverse-N2)",
    arch: "arm64",
    tier: "arm64",
    singleThreadIndex: 1.08,
    multiThreadIndex: 1.15,
    typicalProviders: ["github-hosted"],
    provenance: "estimated",
    notes: "Standard ubuntu-24.04-arm runner CPU; lower per-minute rate than x64.",
    patterns: ["cobalt 100", "neoverse-n2"],
  },
  {
    skuKey: "ryzen-9-9950x",
    label: "AMD Ryzen 9 9950X / EPYC 4584PX (Zen 5)",
    arch: "x86_64",
    tier: "fast-baremetal",
    singleThreadIndex: 1.72,
    multiThreadIndex: 1.62,
    typicalProviders: ["blacksmith", "ubicloud", "depot", "buildjet"],
    provenance: "estimated",
    notes: "High-clock bare-metal desktop/entry-server Zen 5 CPU used by fast CI runner fleets.",
    patterns: ["ryzen 9 9950x", "epyc 4564p", "epyc 4584px"],
  },
  {
    skuKey: "ryzen-9-7950x",
    label: "AMD Ryzen 9 7950X / 7900 (Zen 4)",
    arch: "x86_64",
    tier: "fast-baremetal",
    singleThreadIndex: 1.56,
    multiThreadIndex: 1.48,
    typicalProviders: ["blacksmith", "ubicloud", "warpbuild", "buildjet"],
    provenance: "estimated",
    notes: "High-clock Zen 4 bare-metal CPU; strong for single-core tsc/eslint and linking.",
    patterns: ["ryzen 9 7950x", "ryzen 9 7900", "ryzen 7 7700"],
  },
  {
    skuKey: "epyc-9654",
    label: "AMD EPYC 9654 (Genoa 96c)",
    arch: "x86_64",
    tier: "fast",
    singleThreadIndex: 1.28,
    multiThreadIndex: 1.32,
    typicalProviders: ["namespace", "warpbuild", "ubicloud", "depot"],
    provenance: "estimated",
    notes: "High-density Genoa server SKU common in cloud CI fleets.",
    patterns: ["epyc 9654"],
  },
  {
    skuKey: "epyc-9554",
    label: "AMD EPYC 9554 (Genoa 64c)",
    arch: "x86_64",
    tier: "fast",
    singleThreadIndex: 1.28,
    multiThreadIndex: 1.31,
    typicalProviders: ["namespace", "warpbuild", "ubicloud"],
    provenance: "estimated",
    notes: "Genoa 64-core server SKU.",
    patterns: ["epyc 9554"],
  },
  {
    skuKey: "epyc-9454",
    label: "AMD EPYC 9454 (Genoa 48c)",
    arch: "x86_64",
    tier: "fast",
    singleThreadIndex: 1.26,
    multiThreadIndex: 1.28,
    typicalProviders: ["ubicloud", "namespace", "self-hosted-hetzner"],
    provenance: "estimated",
    notes: "Genoa 48-core server SKU common on Hetzner/Ubicloud fleets.",
    patterns: ["epyc 9454"],
  },
  {
    skuKey: "epyc-9354",
    label: "AMD EPYC 9354 (Genoa 32c)",
    arch: "x86_64",
    tier: "fast",
    singleThreadIndex: 1.27,
    multiThreadIndex: 1.29,
    typicalProviders: ["ubicloud", "namespace"],
    provenance: "estimated",
    notes: "Genoa 32-core server SKU.",
    patterns: ["epyc 9354"],
  },
  {
    skuKey: "epyc-9r14",
    label: "AMD EPYC 9R14 (AWS c7a/m7a Genoa)",
    arch: "x86_64",
    tier: "fast",
    singleThreadIndex: 1.32,
    multiThreadIndex: 1.34,
    typicalProviders: ["runs-on", "self-hosted-aws"],
    provenance: "estimated",
    notes: "AWS 7th-gen AMD Genoa EC2 instance class.",
    patterns: ["epyc 9r14"],
  },
  {
    skuKey: "epyc-7r13",
    label: "AMD EPYC 7R13 (AWS c6a/m6a Milan)",
    arch: "x86_64",
    tier: "baseline",
    singleThreadIndex: 1.04,
    multiThreadIndex: 1.05,
    typicalProviders: ["runs-on", "self-hosted-aws"],
    provenance: "estimated",
    notes: "AWS 6th-gen AMD Milan EC2 instance class.",
    patterns: ["epyc 7r13"],
  },
  {
    skuKey: "epyc-7543",
    label: "AMD EPYC 7543 (Milan)",
    arch: "x86_64",
    tier: "baseline",
    singleThreadIndex: 1.02,
    multiThreadIndex: 1.02,
    typicalProviders: ["self-hosted-hetzner", "ubicloud"],
    provenance: "estimated",
    notes: "Milan server SKU.",
    patterns: ["epyc 7543"],
  },
  {
    skuKey: "epyc-7443",
    label: "AMD EPYC 7443 (Milan)",
    arch: "x86_64",
    tier: "baseline",
    singleThreadIndex: 1.01,
    multiThreadIndex: 1.01,
    typicalProviders: ["self-hosted-hetzner", "ubicloud"],
    provenance: "estimated",
    notes: "Milan server SKU.",
    patterns: ["epyc 7443"],
  },
  {
    skuKey: "epyc-7b13",
    label: "AMD EPYC 7B13 (GCP N2D/C2D Milan)",
    arch: "x86_64",
    tier: "baseline",
    singleThreadIndex: 1.02,
    multiThreadIndex: 1.03,
    typicalProviders: ["self-hosted-gcp"],
    provenance: "estimated",
    notes: "Google Cloud Milan VM SKU.",
    patterns: ["epyc 7b13"],
  },
  {
    skuKey: "xeon-8488c",
    label: "Intel Xeon Platinum 8488C (AWS Sapphire Rapids)",
    arch: "x86_64",
    tier: "fast",
    singleThreadIndex: 1.25,
    multiThreadIndex: 1.27,
    typicalProviders: ["runs-on", "self-hosted-aws"],
    provenance: "estimated",
    notes: "AWS c7i/m7i/r7i Sapphire Rapids class.",
    patterns: ["8488c"],
  },
  {
    skuKey: "xeon-8375c",
    label: "Intel Xeon Platinum 8375C (AWS Ice Lake)",
    arch: "x86_64",
    tier: "baseline",
    singleThreadIndex: 1.03,
    multiThreadIndex: 1.02,
    typicalProviders: ["runs-on", "self-hosted-aws"],
    provenance: "estimated",
    notes: "AWS c6i/m6i Ice Lake class.",
    patterns: ["8375c"],
  },
  {
    skuKey: "xeon-8259cl",
    label: "Intel Xeon Platinum 8259CL (AWS Cascade Lake)",
    arch: "x86_64",
    tier: "baseline",
    singleThreadIndex: 0.88,
    multiThreadIndex: 0.86,
    typicalProviders: ["runs-on", "self-hosted-aws"],
    provenance: "estimated",
    notes: "Older AWS c5/m5 Cascade Lake class.",
    patterns: ["8259cl"],
  },
  {
    skuKey: "graviton-4",
    label: "AWS Graviton4 (ARM Neoverse-V2)",
    arch: "arm64",
    tier: "arm64-fast",
    singleThreadIndex: 1.38,
    multiThreadIndex: 1.44,
    typicalProviders: ["runs-on", "self-hosted-aws"],
    provenance: "estimated",
    notes: "AWS c8g/m8g ARM64 class; strong price/performance.",
    patterns: ["neoverse-v2", "graviton4"],
  },
  {
    skuKey: "graviton-3",
    label: "AWS Graviton3 (ARM Neoverse-V1)",
    arch: "arm64",
    tier: "arm64-fast",
    singleThreadIndex: 1.18,
    multiThreadIndex: 1.24,
    typicalProviders: ["runs-on", "self-hosted-aws"],
    provenance: "estimated",
    notes: "AWS c7g/m7g ARM64 class.",
    patterns: ["neoverse-v1", "graviton3"],
  },
  {
    skuKey: "graviton-2",
    label: "AWS Graviton2 (ARM Neoverse-N1)",
    arch: "arm64",
    tier: "arm64",
    singleThreadIndex: 0.96,
    multiThreadIndex: 1.0,
    typicalProviders: ["runs-on", "self-hosted-aws"],
    provenance: "estimated",
    notes: "AWS c6g/m6g ARM64 class.",
    patterns: ["neoverse-n1", "graviton2"],
  },
];

const SKU_BY_KEY = new Map(CPU_SKU_CATALOG.map((s) => [s.skuKey, s]));

export function getCpuSkuByKey(skuKey: string | null | undefined): CpuSkuProfile | undefined {
  if (!skuKey) return undefined;
  return SKU_BY_KEY.get(skuKey.toLowerCase());
}

export function resolveCpuSku(hw: HardwareFingerprint): CpuSkuProfile | null {
  if (hw.cpu_sku_key) {
    const exact = SKU_BY_KEY.get(hw.cpu_sku_key.toLowerCase());
    if (exact) return exact;
  }
  const low = hw.cpu_model.toLowerCase();
  for (const sku of CPU_SKU_CATALOG) {
    if (sku.patterns.some((p) => low.includes(p))) {
      return sku;
    }
  }
  return null;
}

export function computeSkuRatio(
  baseHw: HardwareFingerprint,
  headHw: HardwareFingerprint,
  mode: "single_thread" | "multi_thread" = "multi_thread",
): { ratio: number; source: "explicit_index" | "catalog" | "none"; baseSku: string; headSku: string } {
  const bLabel = baseHw.cpu_sku_key ?? baseHw.cpu_model;
  const hLabel = headHw.cpu_sku_key ?? headHw.cpu_model;

  if (
    baseHw.cpu_reference_index &&
    headHw.cpu_reference_index &&
    baseHw.cpu_reference_index > 0 &&
    headHw.cpu_reference_index > 0
  ) {
    return {
      ratio: Number((headHw.cpu_reference_index / baseHw.cpu_reference_index).toFixed(3)),
      source: "explicit_index",
      baseSku: bLabel,
      headSku: hLabel,
    };
  }

  const baseSku = resolveCpuSku(baseHw);
  const headSku = resolveCpuSku(headHw);
  if (!baseSku || !headSku) {
    return { ratio: 1.0, source: "none", baseSku: bLabel, headSku: hLabel };
  }
  const bIdx = mode === "single_thread" ? baseSku.singleThreadIndex : baseSku.multiThreadIndex;
  const hIdx = mode === "single_thread" ? headSku.singleThreadIndex : headSku.multiThreadIndex;
  return {
    ratio: Number((hIdx / bIdx).toFixed(3)),
    source: "catalog",
    baseSku: baseSku.skuKey,
    headSku: headSku.skuKey,
  };
}
