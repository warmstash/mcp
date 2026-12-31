import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeSkuRatio, resolveCpuSku } from "../../src/analysis/cpu-skus.js";
import {
  computeRunCostUsd,
  detectProviderFromReport,
  findClosestTier,
  normalizeOs,
} from "../../src/analysis/provider-catalog.js";
import { parseXrayReport } from "../../src/schema/xray.js";

function baseReport(overrides: Record<string, unknown> = {}) {
  return parseXrayReport({
    schema_version: "1.0",
    run_context: {
      step_name_source: "github_api",
      job_duration_ms: 90_000,
      ...(overrides["run_context"] as Record<string, unknown> | undefined),
    },
    hardware: {
      os_family: "linux",
      arch: "x86_64",
      cpu_model: "AMD EPYC 7763",
      logical_cpus: 4,
      kernel_release: "6.11.0",
      mem_total_mib: 16_000,
      ...(overrides["hardware"] as Record<string, unknown> | undefined),
    },
    annotations: (overrides["annotations"] as Record<string, string> | undefined) ?? {},
  });
}

describe("provider catalog, detection, billing, and SKU resolution", () => {
  it("detects providers from explicit fields, labels, runner_name, env, and legacy DMI", () => {
    const labelCases: Array<[string, string]> = [
      ["blacksmith-4vcpu-ubuntu-2404", "blacksmith"],
      ["nscloud-ubuntu-2404-4x16", "namespace"],
      ["runs-on=4cpu-linux-x64", "runs-on"],
      ["warpbuild-ubuntu-2404-x64", "warpbuild"],
      ["ubicloud-standard-4", "ubicloud"],
      ["depot-ubuntu-24.04", "depot"],
      ["tenki-linux-4c", "tenki"],
      ["buildjet-4vcpu-ubuntu-2204", "buildjet"],
      ["cirrus-linux-4c", "cirrus"],
      ["ubuntu-24.04", "github-hosted"],
    ];
    for (const [label, expected] of labelCases) {
      const r = baseReport({ run_context: { runner_labels: [label] } });
      assert.equal(detectProviderFromReport(r).provider, expected, `label=${label}`);
    }

    const legacy = baseReport({
      run_context: { runner_image_os: "ubuntu24" },
      hardware: { dmi_sys_vendor: "Microsoft Corporation", hypervisor: "Microsoft Hyper-V" },
    });
    assert.equal(detectProviderFromReport(legacy).provider, "github-hosted");

    const awsSelf = baseReport({
      run_context: { runner_environment: "self-hosted" },
      hardware: { dmi_sys_vendor: "Amazon EC2", hypervisor: "AWS Nitro" },
    });
    assert.equal(detectProviderFromReport(awsSelf).provider, "self-hosted-aws");
  });

  it("applies minute_ceil vs per-second billing accurately", () => {
    const gha4 = findClosestTier("github-hosted", 4, "x86_64");
    const bs4 = findClosestTier("blacksmith", 4, "x86_64");

    // 90s -> GitHub bills 2 full minutes ($0.024); Blacksmith bills 1.5 min ($0.012).
    const ghaCost = computeRunCostUsd(90_000, "github-hosted", gha4);
    assert.equal(ghaCost.billedMinutes, 2);
    assert.equal(ghaCost.costUsd, 0.024);

    const bsCost = computeRunCostUsd(90_000, "blacksmith", bs4);
    assert.equal(bsCost.billedMinutes, 1.5);
    assert.equal(bsCost.costUsd, 0.012);

    // Custom rate override works.
    const custom = computeRunCostUsd(120_000, "self-hosted", bs4, 0.005);
    assert.equal(custom.costUsd, 0.01);

    // OS-aware pricing matches macOS and Windows rates instead of Linux rates.
    const macTier = findClosestTier("github-hosted", 3, "arm64", normalizeOs("darwin"));
    assert.equal(macTier.os, "macos");
    assert.equal(macTier.ratePerMinUsd, 0.062);

    const win2 = findClosestTier("github-hosted", 2, "x86_64", normalizeOs("windows"));
    assert.equal(win2.os, "windows");
    assert.equal(win2.ratePerMinUsd, 0.010);

    const win4 = findClosestTier("github-hosted", 4, "x86_64", normalizeOs("windows"));
    assert.equal(win4.os, "windows");
    assert.equal(win4.ratePerMinUsd, 0.022);
  });

  it("resolves CPU SKUs and computes relative throughput ratio", () => {
    const slow = baseReport({ hardware: { cpu_model: "AMD EPYC 7763", cpu_sku_key: "epyc-7763" } });
    const fast = baseReport({ hardware: { cpu_model: "AMD Ryzen 9 7950X", cpu_sku_key: null } });
    assert.equal(resolveCpuSku(slow.hardware)?.skuKey, "epyc-7763");
    assert.equal(resolveCpuSku(fast.hardware)?.skuKey, "ryzen-9-7950x");

    const ratio = computeSkuRatio(slow.hardware, fast.hardware, "single_thread");
    assert.equal(ratio.source, "catalog");
    assert.ok(ratio.ratio > 1.5);

    const turin = baseReport({
      hardware: { cpu_model: "AMD EPYC 9V45 96-Core Processor", cpu_sku_key: null },
    });
    const gnr = baseReport({
      hardware: { cpu_model: "Intel(R) Xeon(R) 6973P-C", cpu_sku_key: null },
    });
    assert.equal(resolveCpuSku(turin.hardware)?.skuKey, "epyc-9v45");
    assert.equal(resolveCpuSku(turin.hardware)?.tier, "fast");
    assert.equal(resolveCpuSku(gnr.hardware)?.skuKey, "xeon-6973p-c");
    assert.equal(resolveCpuSku(gnr.hardware)?.tier, "fast");
  });
});
