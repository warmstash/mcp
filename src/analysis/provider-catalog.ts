import type { ReportEnrichment, XrayReport } from "../schema/xray.js";
import { getCpuSkuByKey } from "./cpu-skus.js";

export type BillingGranularity = "minute_ceil" | "second";

export interface RunnerTierSpec {
  id: string;
  label: string;
  os?: "linux" | "macos" | "windows";
  arch: "x86_64" | "arm64";
  vcpus: number;
  ramGib: number;
  diskGib: number;
  diskTransport: "nvme" | "scsi_or_virtual";
  ratePerMinUsd: number;
  defaultSkuKey: string;
  notes?: string;
}

export interface RunnerProviderSpec {
  id: string;
  name: string;
  status: "active" | "deprecated";
  hostingModel: "github-managed" | "third-party-hosted" | "byoc-aws" | "self-hosted";
  billingGranularity: BillingGranularity;
  pricingAsOf: string;
  hasNativeCache: boolean;
  cacheNotes: string;
  freeAllowanceNote?: string;
  website: string;
  tiers: RunnerTierSpec[];
}

export const PRICING_AS_OF = "2026-12";

export const CATALOG_PROVIDER_IDS = [
  "github-hosted",
  "blacksmith",
  "namespace",
  "warpbuild",
  "ubicloud",
  "runs-on",
  "depot",
  "tenki",
  "buildjet",
  "self-hosted",
] as const;

export type CatalogProviderId = (typeof CATALOG_PROVIDER_IDS)[number];

export const RUNNER_PROVIDER_CATALOG: RunnerProviderSpec[] = [
  {
    id: "github-hosted",
    name: "GitHub-Hosted Runners",
    status: "active",
    hostingModel: "github-managed",
    billingGranularity: "minute_ceil",
    pricingAsOf: PRICING_AS_OF,
    hasNativeCache: true,
    cacheNotes: "actions/cache (10 GB repo cap, tarballs) or zero-lock-in warmstash/cache@v1",
    freeAllowanceNote: "Free on public repos for standard runners; monthly credit pool on private repos. Larger runners are always billed.",
    website: "https://docs.github.com/en/actions/using-github-hosted-runners",
    tiers: [
      { id: "gha-x64-1c", label: "Linux x64 slim (1 vCPU)", arch: "x86_64", vcpus: 1, ramGib: 5, diskGib: 75, diskTransport: "scsi_or_virtual", ratePerMinUsd: 0.002, defaultSkuKey: "epyc-7763" },
      { id: "gha-x64-2c", label: "ubuntu-24.04 (2 vCPU)", arch: "x86_64", vcpus: 2, ramGib: 8, diskGib: 75, diskTransport: "scsi_or_virtual", ratePerMinUsd: 0.006, defaultSkuKey: "xeon-8573c" },
      { id: "gha-x64-4c", label: "Larger Linux x64 (4 vCPU)", arch: "x86_64", vcpus: 4, ramGib: 16, diskGib: 150, diskTransport: "scsi_or_virtual", ratePerMinUsd: 0.012, defaultSkuKey: "xeon-8573c", notes: "Public repos sometimes receive 4 vCPU standard runners free." },
      { id: "gha-x64-8c", label: "Larger Linux x64 (8 vCPU)", arch: "x86_64", vcpus: 8, ramGib: 32, diskGib: 300, diskTransport: "scsi_or_virtual", ratePerMinUsd: 0.022, defaultSkuKey: "xeon-8573c" },
      { id: "gha-x64-16c", label: "Larger Linux x64 (16 vCPU)", arch: "x86_64", vcpus: 16, ramGib: 64, diskGib: 600, diskTransport: "scsi_or_virtual", ratePerMinUsd: 0.042, defaultSkuKey: "epyc-9v74" },
      { id: "gha-x64-32c", label: "Larger Linux x64 (32 vCPU)", arch: "x86_64", vcpus: 32, ramGib: 128, diskGib: 1200, diskTransport: "scsi_or_virtual", ratePerMinUsd: 0.082, defaultSkuKey: "epyc-9v74" },
      { id: "gha-x64-64c", label: "Larger Linux x64 (64 vCPU)", arch: "x86_64", vcpus: 64, ramGib: 256, diskGib: 2040, diskTransport: "scsi_or_virtual", ratePerMinUsd: 0.162, defaultSkuKey: "xeon-6975p-c" },
      { id: "gha-arm-2c", label: "ubuntu-24.04-arm (2 vCPU)", arch: "arm64", vcpus: 2, ramGib: 8, diskGib: 75, diskTransport: "scsi_or_virtual", ratePerMinUsd: 0.005, defaultSkuKey: "cobalt-100" },
      { id: "gha-arm-4c", label: "Larger Linux ARM64 (4 vCPU)", arch: "arm64", vcpus: 4, ramGib: 16, diskGib: 150, diskTransport: "scsi_or_virtual", ratePerMinUsd: 0.008, defaultSkuKey: "cobalt-100" },
      { id: "gha-arm-8c", label: "Larger Linux ARM64 (8 vCPU)", arch: "arm64", vcpus: 8, ramGib: 32, diskGib: 300, diskTransport: "scsi_or_virtual", ratePerMinUsd: 0.014, defaultSkuKey: "cobalt-100" },
      { id: "gha-arm-16c", label: "Larger Linux ARM64 (16 vCPU)", arch: "arm64", vcpus: 16, ramGib: 64, diskGib: 600, diskTransport: "scsi_or_virtual", ratePerMinUsd: 0.026, defaultSkuKey: "cobalt-100" },
      { id: "gha-arm-32c", label: "Larger Linux ARM64 (32 vCPU)", arch: "arm64", vcpus: 32, ramGib: 128, diskGib: 1200, diskTransport: "scsi_or_virtual", ratePerMinUsd: 0.050, defaultSkuKey: "cobalt-100" },
      { id: "gha-mac-arm-3c", label: "macos-15 (3 vCPU Apple Silicon)", os: "macos", arch: "arm64", vcpus: 3, ramGib: 7, diskGib: 14, diskTransport: "nvme", ratePerMinUsd: 0.062, defaultSkuKey: "cobalt-100" },
      { id: "gha-win-x64-2c", label: "windows-latest (2 vCPU)", os: "windows", arch: "x86_64", vcpus: 2, ramGib: 8, diskGib: 75, diskTransport: "scsi_or_virtual", ratePerMinUsd: 0.010, defaultSkuKey: "xeon-8573c" },
      { id: "gha-win-x64-4c", label: "Larger Windows x64 (4 vCPU)", os: "windows", arch: "x86_64", vcpus: 4, ramGib: 16, diskGib: 150, diskTransport: "scsi_or_virtual", ratePerMinUsd: 0.022, defaultSkuKey: "xeon-8573c" },
      { id: "gha-win-x64-8c", label: "Larger Windows x64 (8 vCPU)", os: "windows", arch: "x86_64", vcpus: 8, ramGib: 32, diskGib: 300, diskTransport: "scsi_or_virtual", ratePerMinUsd: 0.042, defaultSkuKey: "xeon-8573c" },
      { id: "gha-win-x64-16c", label: "Larger Windows x64 (16 vCPU)", os: "windows", arch: "x86_64", vcpus: 16, ramGib: 64, diskGib: 600, diskTransport: "scsi_or_virtual", ratePerMinUsd: 0.082, defaultSkuKey: "epyc-9v74" },
    ],
  },
  {
    id: "blacksmith",
    name: "Blacksmith",
    status: "active",
    hostingModel: "third-party-hosted",
    billingGranularity: "second",
    pricingAsOf: PRICING_AS_OF,
    hasNativeCache: true,
    cacheNotes: "Colocated NVMe sticky disks and managed cache on Blacksmith VMs (requires migrating runs-on).",
    freeAllowanceNote: "3,000 free 2-vCPU minutes/month; flex scheduling offers ~40% discount for non-urgent jobs.",
    website: "https://www.blacksmith.sh/",
    tiers: [
      { id: "bs-x64-2c", label: "blacksmith-2vcpu-ubuntu-2404", arch: "x86_64", vcpus: 2, ramGib: 8, diskGib: 100, diskTransport: "nvme", ratePerMinUsd: 0.004, defaultSkuKey: "ryzen-9-7950x" },
      { id: "bs-x64-4c", label: "blacksmith-4vcpu-ubuntu-2404", arch: "x86_64", vcpus: 4, ramGib: 16, diskGib: 150, diskTransport: "nvme", ratePerMinUsd: 0.008, defaultSkuKey: "ryzen-9-7950x" },
      { id: "bs-x64-8c", label: "blacksmith-8vcpu-ubuntu-2404", arch: "x86_64", vcpus: 8, ramGib: 32, diskGib: 250, diskTransport: "nvme", ratePerMinUsd: 0.016, defaultSkuKey: "ryzen-9-9950x" },
      { id: "bs-x64-16c", label: "blacksmith-16vcpu-ubuntu-2404", arch: "x86_64", vcpus: 16, ramGib: 64, diskGib: 400, diskTransport: "nvme", ratePerMinUsd: 0.032, defaultSkuKey: "ryzen-9-9950x" },
      { id: "bs-x64-32c", label: "blacksmith-32vcpu-ubuntu-2404", arch: "x86_64", vcpus: 32, ramGib: 128, diskGib: 600, diskTransport: "nvme", ratePerMinUsd: 0.064, defaultSkuKey: "ryzen-9-9950x" },
      { id: "bs-mac-arm-6c", label: "blacksmith-6vcpu-macos-latest", os: "macos", arch: "arm64", vcpus: 6, ramGib: 14, diskGib: 100, diskTransport: "nvme", ratePerMinUsd: 0.050, defaultSkuKey: "cobalt-100" },
    ],
  },
  {
    id: "namespace",
    name: "Namespace",
    status: "active",
    hostingModel: "third-party-hosted",
    billingGranularity: "second",
    pricingAsOf: PRICING_AS_OF,
    hasNativeCache: true,
    cacheNotes: "Hypervisor-attached NVMe Cache Volumes via NSC_CACHE_PATH (requires Namespace runners).",
    freeAllowanceNote: "Prepaid unit pricing (~$0.001/unit where 1 unit = 1 vCPU + 2 GiB RAM); overage rates higher.",
    website: "https://namespace.so/",
    tiers: [
      { id: "ns-x64-2c-4g", label: "nscloud 2 vCPU / 4 GiB", arch: "x86_64", vcpus: 2, ramGib: 4, diskGib: 100, diskTransport: "nvme", ratePerMinUsd: 0.002, defaultSkuKey: "epyc-9654", notes: "Prepaid effective rate (overage ~$0.003/min)." },
      { id: "ns-x64-4c-8g", label: "nscloud 4 vCPU / 8 GiB", arch: "x86_64", vcpus: 4, ramGib: 8, diskGib: 150, diskTransport: "nvme", ratePerMinUsd: 0.004, defaultSkuKey: "epyc-9654" },
      { id: "ns-x64-4c-16g", label: "nscloud 4 vCPU / 16 GiB", arch: "x86_64", vcpus: 4, ramGib: 16, diskGib: 200, diskTransport: "nvme", ratePerMinUsd: 0.008, defaultSkuKey: "epyc-9654" },
      { id: "ns-x64-8c-16g", label: "nscloud 8 vCPU / 16 GiB", arch: "x86_64", vcpus: 8, ramGib: 16, diskGib: 250, diskTransport: "nvme", ratePerMinUsd: 0.012, defaultSkuKey: "epyc-9654" },
      { id: "ns-x64-8c-32g", label: "nscloud 8 vCPU / 32 GiB", arch: "x86_64", vcpus: 8, ramGib: 32, diskGib: 300, diskTransport: "nvme", ratePerMinUsd: 0.016, defaultSkuKey: "epyc-9654" },
      { id: "ns-x64-16c-32g", label: "nscloud 16 vCPU / 32 GiB", arch: "x86_64", vcpus: 16, ramGib: 32, diskGib: 400, diskTransport: "nvme", ratePerMinUsd: 0.024, defaultSkuKey: "epyc-9654" },
    ],
  },
  {
    id: "warpbuild",
    name: "WarpBuild",
    status: "active",
    hostingModel: "third-party-hosted",
    billingGranularity: "minute_ceil",
    pricingAsOf: PRICING_AS_OF,
    hasNativeCache: true,
    cacheNotes: "Managed WarpCache (metered per-GB-month plus read/write operations on hosted runners).",
    website: "https://www.warpbuild.com/",
    tiers: [
      { id: "wb-x64-2c", label: "warp-ubuntu-latest-x64-2x", arch: "x86_64", vcpus: 2, ramGib: 8, diskGib: 75, diskTransport: "nvme", ratePerMinUsd: 0.004, defaultSkuKey: "ryzen-9-7950x" },
      { id: "wb-x64-4c-xfast", label: "warp-ubuntu-xfast-4c/8g", arch: "x86_64", vcpus: 4, ramGib: 8, diskGib: 120, diskTransport: "nvme", ratePerMinUsd: 0.006, defaultSkuKey: "ryzen-9-7950x" },
      { id: "wb-x64-4c", label: "warp-ubuntu-latest-x64-4x", arch: "x86_64", vcpus: 4, ramGib: 16, diskGib: 150, diskTransport: "nvme", ratePerMinUsd: 0.008, defaultSkuKey: "epyc-9654" },
      { id: "wb-x64-8c", label: "warp-ubuntu-latest-x64-8x", arch: "x86_64", vcpus: 8, ramGib: 32, diskGib: 250, diskTransport: "nvme", ratePerMinUsd: 0.016, defaultSkuKey: "epyc-9654" },
      { id: "wb-x64-16c", label: "warp-ubuntu-latest-x64-16x", arch: "x86_64", vcpus: 16, ramGib: 64, diskGib: 400, diskTransport: "nvme", ratePerMinUsd: 0.032, defaultSkuKey: "epyc-9654" },
      { id: "wb-x64-32c", label: "warp-ubuntu-latest-x64-32x", arch: "x86_64", vcpus: 32, ramGib: 128, diskGib: 600, diskTransport: "nvme", ratePerMinUsd: 0.064, defaultSkuKey: "epyc-9654" },
      { id: "wb-arm-2c", label: "warp-ubuntu-latest-arm64-2x", arch: "arm64", vcpus: 2, ramGib: 8, diskGib: 75, diskTransport: "nvme", ratePerMinUsd: 0.003, defaultSkuKey: "graviton-3" },
      { id: "wb-arm-4c", label: "warp-ubuntu-latest-arm64-4x", arch: "arm64", vcpus: 4, ramGib: 16, diskGib: 150, diskTransport: "nvme", ratePerMinUsd: 0.006, defaultSkuKey: "graviton-3" },
      { id: "wb-arm-8c", label: "warp-ubuntu-latest-arm64-8x", arch: "arm64", vcpus: 8, ramGib: 32, diskGib: 250, diskTransport: "nvme", ratePerMinUsd: 0.012, defaultSkuKey: "graviton-3" },
      { id: "wb-mac-arm-6c", label: "warp-macos-15-arm64-6x", os: "macos", arch: "arm64", vcpus: 6, ramGib: 14, diskGib: 100, diskTransport: "nvme", ratePerMinUsd: 0.080, defaultSkuKey: "cobalt-100" },
    ],
  },
  {
    id: "ubicloud",
    name: "Ubicloud",
    status: "active",
    hostingModel: "third-party-hosted",
    billingGranularity: "second",
    pricingAsOf: PRICING_AS_OF,
    hasNativeCache: false,
    cacheNotes: "Standard actions/cache or WarmStash; pairs very well with warmstash/cache@v1 for low compute + instant CoW cache.",
    freeAllowanceNote: "1,250 free standard 2-vCPU minutes/month.",
    website: "https://www.ubicloud.com/",
    tiers: [
      { id: "ub-x64-2c", label: "ubicloud-standard-2", arch: "x86_64", vcpus: 2, ramGib: 8, diskGib: 75, diskTransport: "nvme", ratePerMinUsd: 0.00125, defaultSkuKey: "epyc-9454" },
      { id: "ub-x64-4c", label: "ubicloud-standard-4", arch: "x86_64", vcpus: 4, ramGib: 16, diskGib: 150, diskTransport: "nvme", ratePerMinUsd: 0.0025, defaultSkuKey: "epyc-9454" },
      { id: "ub-x64-8c", label: "ubicloud-standard-8", arch: "x86_64", vcpus: 8, ramGib: 32, diskGib: 300, diskTransport: "nvme", ratePerMinUsd: 0.005, defaultSkuKey: "epyc-9454" },
      { id: "ub-x64-16c", label: "ubicloud-standard-16", arch: "x86_64", vcpus: 16, ramGib: 64, diskGib: 600, diskTransport: "nvme", ratePerMinUsd: 0.010, defaultSkuKey: "epyc-9454" },
      { id: "ub-prem-2c", label: "ubicloud-premium-2 (Ryzen)", arch: "x86_64", vcpus: 2, ramGib: 8, diskGib: 100, diskTransport: "nvme", ratePerMinUsd: 0.002, defaultSkuKey: "ryzen-9-7950x" },
      { id: "ub-prem-4c", label: "ubicloud-premium-4 (Ryzen)", arch: "x86_64", vcpus: 4, ramGib: 16, diskGib: 200, diskTransport: "nvme", ratePerMinUsd: 0.004, defaultSkuKey: "ryzen-9-7950x" },
    ],
  },
  {
    id: "runs-on",
    name: "RunsOn (AWS BYOC)",
    status: "active",
    hostingModel: "byoc-aws",
    billingGranularity: "second",
    pricingAsOf: PRICING_AS_OF,
    hasNativeCache: true,
    cacheNotes: "Magic Cache (Cache v2 Twirp proxy to VPC-local S3, .tar.zst). Note: excludes annual RunsOn software license & VPC NAT fees.",
    website: "https://runs-on.com/",
    tiers: [
      { id: "ro-x64-2c", label: "AWS EC2 Spot ~2 vCPU (c7a/c7i)", arch: "x86_64", vcpus: 2, ramGib: 4, diskGib: 80, diskTransport: "nvme", ratePerMinUsd: 0.0011, defaultSkuKey: "epyc-9r14", notes: "Estimated EC2 Spot compute only; excludes RunsOn license." },
      { id: "ro-x64-4c", label: "AWS EC2 Spot ~4 vCPU (c7a/c7i)", arch: "x86_64", vcpus: 4, ramGib: 8, diskGib: 120, diskTransport: "nvme", ratePerMinUsd: 0.0022, defaultSkuKey: "epyc-9r14" },
      { id: "ro-x64-8c", label: "AWS EC2 Spot ~8 vCPU (c7a/c7i)", arch: "x86_64", vcpus: 8, ramGib: 16, diskGib: 160, diskTransport: "nvme", ratePerMinUsd: 0.0044, defaultSkuKey: "epyc-9r14" },
      { id: "ro-x64-16c", label: "AWS EC2 Spot ~16 vCPU (c7a/c7i)", arch: "x86_64", vcpus: 16, ramGib: 32, diskGib: 250, diskTransport: "nvme", ratePerMinUsd: 0.0088, defaultSkuKey: "epyc-9r14" },
      { id: "ro-x64-32c", label: "AWS EC2 Spot ~32 vCPU (c7a/c7i)", arch: "x86_64", vcpus: 32, ramGib: 64, diskGib: 400, diskTransport: "nvme", ratePerMinUsd: 0.0176, defaultSkuKey: "epyc-9r14" },
    ],
  },
  {
    id: "depot",
    name: "Depot",
    status: "active",
    hostingModel: "third-party-hosted",
    billingGranularity: "second",
    pricingAsOf: PRICING_AS_OF,
    hasNativeCache: true,
    cacheNotes: "Strongest for remote Docker BuildKit layer caching; pairs with language cache for non-Docker builds.",
    website: "https://depot.dev/",
    tiers: [
      { id: "dp-x64-2c", label: "depot-ubuntu-24.04-2", arch: "x86_64", vcpus: 2, ramGib: 8, diskGib: 100, diskTransport: "nvme", ratePerMinUsd: 0.004, defaultSkuKey: "ryzen-9-9950x" },
      { id: "dp-x64-4c", label: "depot-ubuntu-24.04-4", arch: "x86_64", vcpus: 4, ramGib: 16, diskGib: 150, diskTransport: "nvme", ratePerMinUsd: 0.008, defaultSkuKey: "ryzen-9-9950x" },
      { id: "dp-x64-8c", label: "depot-ubuntu-24.04-8", arch: "x86_64", vcpus: 8, ramGib: 32, diskGib: 250, diskTransport: "nvme", ratePerMinUsd: 0.016, defaultSkuKey: "ryzen-9-9950x" },
      { id: "dp-x64-16c", label: "depot-ubuntu-24.04-16", arch: "x86_64", vcpus: 16, ramGib: 64, diskGib: 400, diskTransport: "nvme", ratePerMinUsd: 0.032, defaultSkuKey: "ryzen-9-9950x" },
    ],
  },
  {
    id: "tenki",
    name: "Tenki",
    status: "active",
    hostingModel: "third-party-hosted",
    billingGranularity: "second",
    pricingAsOf: PRICING_AS_OF,
    hasNativeCache: true,
    cacheNotes: "Block-level CoW sticky disks on Tenki microVMs (requires migrating runs-on).",
    website: "https://tenki.cloud/",
    tiers: [
      { id: "tk-x64-2c", label: "tenki 2 vCPU", arch: "x86_64", vcpus: 2, ramGib: 8, diskGib: 100, diskTransport: "nvme", ratePerMinUsd: 0.004, defaultSkuKey: "epyc-9654" },
      { id: "tk-x64-4c", label: "tenki 4 vCPU", arch: "x86_64", vcpus: 4, ramGib: 16, diskGib: 150, diskTransport: "nvme", ratePerMinUsd: 0.008, defaultSkuKey: "epyc-9654" },
      { id: "tk-x64-8c", label: "tenki 8 vCPU", arch: "x86_64", vcpus: 8, ramGib: 32, diskGib: 250, diskTransport: "nvme", ratePerMinUsd: 0.016, defaultSkuKey: "epyc-9654" },
      { id: "tk-x64-16c", label: "tenki 16 vCPU", arch: "x86_64", vcpus: 16, ramGib: 64, diskGib: 400, diskTransport: "nvme", ratePerMinUsd: 0.032, defaultSkuKey: "epyc-9654" },
      { id: "tk-mac-arm-4c", label: "tenki-macos-4c", os: "macos", arch: "arm64", vcpus: 4, ramGib: 14, diskGib: 100, diskTransport: "nvme", ratePerMinUsd: 0.040, defaultSkuKey: "cobalt-100" },
    ],
  },
  {
    id: "buildjet",
    name: "BuildJet (Deprecated)",
    status: "deprecated",
    hostingModel: "third-party-hosted",
    billingGranularity: "second",
    pricingAsOf: PRICING_AS_OF,
    hasNativeCache: true,
    cacheNotes: "Historical reference only; BuildJet wound down operations.",
    website: "https://buildjet.com/",
    tiers: [
      { id: "bj-x64-2c", label: "buildjet-2vcpu-ubuntu-2204", arch: "x86_64", vcpus: 2, ramGib: 8, diskGib: 75, diskTransport: "nvme", ratePerMinUsd: 0.004, defaultSkuKey: "ryzen-9-7950x" },
      { id: "bj-x64-4c", label: "buildjet-4vcpu-ubuntu-2204", arch: "x86_64", vcpus: 4, ramGib: 16, diskGib: 150, diskTransport: "nvme", ratePerMinUsd: 0.008, defaultSkuKey: "ryzen-9-7950x" },
      { id: "bj-x64-8c", label: "buildjet-8vcpu-ubuntu-2204", arch: "x86_64", vcpus: 8, ramGib: 32, diskGib: 250, diskTransport: "nvme", ratePerMinUsd: 0.016, defaultSkuKey: "ryzen-9-7950x" },
      { id: "bj-x64-16c", label: "buildjet-16vcpu-ubuntu-2204", arch: "x86_64", vcpus: 16, ramGib: 64, diskGib: 400, diskTransport: "nvme", ratePerMinUsd: 0.032, defaultSkuKey: "ryzen-9-7950x" },
    ],
  },
  {
    id: "self-hosted",
    name: "Self-Hosted Fleet",
    status: "active",
    hostingModel: "self-hosted",
    billingGranularity: "second",
    pricingAsOf: PRICING_AS_OF,
    hasNativeCache: false,
    cacheNotes: "Supply customRatePerMin for accurate cost modeling; pairs cleanly with warmstash/cache@v1.",
    website: "https://docs.github.com/en/actions/hosting-your-own-runners",
    tiers: [
      { id: "sh-x64-2c", label: "Self-hosted 2 vCPU", arch: "x86_64", vcpus: 2, ramGib: 8, diskGib: 100, diskTransport: "nvme", ratePerMinUsd: 0.0015, defaultSkuKey: "epyc-7r13" },
      { id: "sh-x64-4c", label: "Self-hosted 4 vCPU", arch: "x86_64", vcpus: 4, ramGib: 16, diskGib: 150, diskTransport: "nvme", ratePerMinUsd: 0.003, defaultSkuKey: "epyc-7r13" },
      { id: "sh-x64-8c", label: "Self-hosted 8 vCPU", arch: "x86_64", vcpus: 8, ramGib: 32, diskGib: 250, diskTransport: "nvme", ratePerMinUsd: 0.006, defaultSkuKey: "epyc-9r14" },
      { id: "sh-x64-16c", label: "Self-hosted 16 vCPU", arch: "x86_64", vcpus: 16, ramGib: 64, diskGib: 400, diskTransport: "nvme", ratePerMinUsd: 0.012, defaultSkuKey: "epyc-9r14" },
    ],
  },
];

const PROVIDER_BY_ID = new Map(RUNNER_PROVIDER_CATALOG.map((p) => [p.id, p]));

export function getProviderSpec(providerId: string): RunnerProviderSpec {
  const exact = PROVIDER_BY_ID.get(providerId);
  if (exact) return exact;
  if (providerId.startsWith("self-hosted")) {
    return PROVIDER_BY_ID.get("self-hosted")!;
  }
  return PROVIDER_BY_ID.get("github-hosted")!;
}

export interface DetectedProvider {
  provider: string;
  confidence: "high" | "medium" | "low";
  evidence: string[];
}

function matchThirdPartyString(low: string): string | null {
  if (low.includes("blacksmith")) return "blacksmith";
  if (low.includes("nscloud") || low.includes("namespace")) return "namespace";
  if (low.includes("runs-on") || low.includes("runson")) return "runs-on";
  if (low.includes("warpbuild") || low.startsWith("warp-")) return "warpbuild";
  if (low.includes("ubicloud")) return "ubicloud";
  if (low.includes("depot")) return "depot";
  if (low.includes("tenki")) return "tenki";
  if (low.includes("buildjet")) return "buildjet";
  if (low.includes("cirrus")) return "cirrus";
  return null;
}

export function detectProviderFromReport(
  report: XrayReport,
  enrichment?: ReportEnrichment,
): DetectedProvider {
  const rc = report.run_context;
  if (rc.runner_provider && rc.runner_provider !== "unknown") {
    const conf =
      rc.runner_provider_confidence === "high" ||
      rc.runner_provider_confidence === "medium" ||
      rc.runner_provider_confidence === "low"
        ? rc.runner_provider_confidence
        : "high";
    return {
      provider: rc.runner_provider,
      confidence: conf,
      evidence:
        rc.runner_provider_evidence.length > 0
          ? rc.runner_provider_evidence
          : [`report.run_context.runner_provider=${rc.runner_provider}`],
    };
  }

  const ann = report.annotations["runner_provider"] ?? report.annotations["provider"];
  if (ann?.trim()) {
    return {
      provider: ann.trim().toLowerCase(),
      confidence: "high",
      evidence: [`annotation:${ann.trim()}`],
    };
  }

  const labels = [
    ...rc.runner_labels,
    ...(enrichment?.runnerLabels ?? []),
  ];
  let hasSelfHosted = rc.runner_environment?.toLowerCase() === "self-hosted";
  let standardGhLabel: string | null = null;

  for (const label of labels) {
    const low = label.trim().toLowerCase();
    if (!low) continue;
    if (low === "self-hosted") {
      hasSelfHosted = true;
      continue;
    }
    const thirdParty = matchThirdPartyString(low);
    if (thirdParty) {
      return {
        provider: thirdParty,
        confidence: "high",
        evidence: [`label:${label}`],
      };
    }
    if (
      !standardGhLabel &&
      (low.startsWith("ubuntu-") || low.startsWith("macos-") || low.startsWith("windows-"))
    ) {
      standardGhLabel = label;
    }
  }
  if (standardGhLabel && !hasSelfHosted) {
    return {
      provider: "github-hosted",
      confidence: "high",
      evidence: [`label:${standardGhLabel}`],
    };
  }

  const runnerName = rc.runner_name?.trim() ?? "";
  if (runnerName) {
    const lowName = runnerName.toLowerCase();
    if (lowName.startsWith("github actions")) {
      return {
        provider: "github-hosted",
        confidence: "high",
        evidence: [`runner_name:${runnerName}`],
      };
    }
    const tp = matchThirdPartyString(lowName);
    if (tp) {
      return {
        provider: tp,
        confidence: "medium",
        evidence: [`runner_name:${runnerName}`],
      };
    }
  }

  if (rc.runner_environment?.toLowerCase() === "github-hosted") {
    return {
      provider: "github-hosted",
      confidence: "high",
      evidence: ["env:RUNNER_ENVIRONMENT=github-hosted"],
    };
  }

  const jobNameLow = (rc.job_name ?? "").toLowerCase();
  const jobTp = matchThirdPartyString(jobNameLow);
  if (jobTp) {
    return {
      provider: jobTp,
      confidence: "medium",
      evidence: [`job_name:${rc.job_name}`],
    };
  }

  const hw = report.hardware;
  const dmi = `${hw.dmi_sys_vendor ?? ""} ${hw.dmi_product_name ?? ""} ${hw.hypervisor ?? ""}`.toLowerCase();
  if (dmi.includes("firecracker") && (hasSelfHosted || dmi.includes("namespace"))) {
    return { provider: "self-hosted-aws", confidence: "medium", evidence: [`dmi:${hw.hypervisor ?? hw.dmi_product_name}`] };
  }
  if (hasSelfHosted) {
    if (dmi.includes("amazon") || dmi.includes("ec2") || dmi.includes("aws nitro")) {
      return { provider: "self-hosted-aws", confidence: "medium", evidence: [`dmi:${hw.dmi_sys_vendor ?? "AWS"}`] };
    }
    if (dmi.includes("google")) {
      return { provider: "self-hosted-gcp", confidence: "medium", evidence: [`dmi:${hw.dmi_sys_vendor ?? "GCP"}`] };
    }
    if (dmi.includes("microsoft") || dmi.includes("hyper-v")) {
      return { provider: "self-hosted-azure", confidence: "medium", evidence: [`dmi:${hw.dmi_sys_vendor ?? "Azure"}`] };
    }
    if (dmi.includes("hetzner")) {
      return { provider: "self-hosted-hetzner", confidence: "medium", evidence: [`dmi:${hw.dmi_sys_vendor ?? "Hetzner"}`] };
    }
    return { provider: "self-hosted", confidence: "medium", evidence: ["env:RUNNER_ENVIRONMENT=self-hosted"] };
  }

  // Legacy v0.1-v0.3 inference when runner_name is absent but DMI clearly matches GHA Azure runners.
  if (dmi.includes("microsoft") && rc.runner_image_os) {
    return {
      provider: "github-hosted",
      confidence: "medium",
      evidence: [`dmi:Microsoft+${rc.runner_image_os}`],
    };
  }

  return { provider: "unknown", confidence: "low", evidence: [] };
}

export function normalizeOs(raw: string | null | undefined): "linux" | "macos" | "windows" {
  const low = (raw ?? "").toLowerCase();
  if (low.includes("darwin") || low.includes("mac")) return "macos";
  if (low.includes("win")) return "windows";
  return "linux";
}

export function findClosestTier(
  providerId: string,
  vcpus: number,
  arch: "x86_64" | "arm64" = "x86_64",
  os: "linux" | "macos" | "windows" = "linux",
): RunnerTierSpec {
  const spec = getProviderSpec(providerId);
  const osTiers = spec.tiers.filter((t) => (t.os ?? "linux") === os);
  const osPool = osTiers.length > 0 ? osTiers : spec.tiers;
  const archTiers = osPool.filter((t) => t.arch === arch);
  const pool = archTiers.length > 0 ? archTiers : osPool;
  let best = pool[0]!;
  let bestDist = Math.abs(best.vcpus - vcpus);
  for (const t of pool) {
    const dist = Math.abs(t.vcpus - vcpus);
    if (dist < bestDist || (dist === bestDist && t.ramGib > best.ramGib)) {
      best = t;
      bestDist = dist;
    }
  }
  return best;
}

export function normalizeArch(raw: string | null | undefined): "x86_64" | "arm64" {
  const low = (raw ?? "").toLowerCase();
  if (low.includes("arm") || low.includes("aarch64")) return "arm64";
  return "x86_64";
}

export function computeBilledMinutes(
  durationMs: number,
  granularity: BillingGranularity,
): number {
  const secs = Math.max(0, durationMs) / 1000;
  if (secs === 0) return 0;
  if (granularity === "minute_ceil") {
    return Math.ceil(secs / 60);
  }
  return secs / 60;
}

export function computeRunCostUsd(
  durationMs: number,
  providerId: string,
  tier: RunnerTierSpec,
  customRatePerMin?: number,
): { costUsd: number; billedMinutes: number; ratePerMinUsd: number; billingGranularity: BillingGranularity } {
  const spec = getProviderSpec(providerId);
  const rate =
    customRatePerMin !== undefined && customRatePerMin >= 0
      ? customRatePerMin
      : tier.ratePerMinUsd;
  const billedMinutes = computeBilledMinutes(durationMs, spec.billingGranularity);
  return {
    costUsd: Number((billedMinutes * rate).toFixed(6)),
    billedMinutes: Number(billedMinutes.toFixed(3)),
    ratePerMinUsd: rate,
    billingGranularity: spec.billingGranularity,
  };
}

export function getTierSkuLabel(tier: RunnerTierSpec): string {
  return getCpuSkuByKey(tier.defaultSkuKey)?.label ?? tier.defaultSkuKey;
}
