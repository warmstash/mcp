import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { analyzeBuild } from "../../src/analysis/build-analyzer.js";
import { analyzeFleet } from "../../src/analysis/fleet-analyzer.js";
import { parseXrayReport, type LoadedReport } from "../../src/schema/xray.js";

describe("placement, collector groups, and deep telemetry", () => {
  it("parses legacy v1.0 minimal reports with defaults", () => {
    const rep = parseXrayReport({
      schema_version: "1.0",
      telemetry_level: "minimal",
      run_context: { job_duration_ms: 10_000 },
      hardware: { cpu_model: "Test CPU", logical_cpus: 2, mem_total_mib: 4096 },
    });
    assert.equal(rep.telemetry_level, "minimal");
    assert.deepEqual(rep.telemetry_groups, []);
    assert.equal(rep.placement, null);
    assert.equal(rep.cgroup, null);
    assert.equal(rep.network_health, null);
    assert.equal(rep.linker_summary, null);
    assert.equal(rep.tool_traces, null);
  });

  it("analyzes placement, cgroup, network, linker, tool traces, and fleet mixes", () => {
    const reportA = parseXrayReport({
      schema_version: "1.0",
      xray_version: "1.0.0",
      telemetry_level: "deep",
      telemetry_groups: [
        "system",
        "placement",
        "github",
        "processes",
        "network",
        "workspace",
        "tools",
      ],
      run_context: {
        repository: "acme/app",
        workflow: "CI",
        job_name: "build",
        runner_provider: "github-hosted",
        git_sha: "abc123",
        workflow_job_count: 4,
        repository_visibility: "private",
        queue_wait_ms: 3500,
        job_duration_ms: 120_000,
      },
      hardware: {
        os_family: "linux",
        arch: "x86_64",
        cpu_model: "Intel Xeon",
        logical_cpus: 4,
        mem_total_mib: 16_384,
        kernel_release: "6.11.0-azure",
      },
      placement: {
        cloud_provider: "azure",
        region: "eastus2",
        availability_zone: "2",
        instance_type: "Standard_D4s_v5",
        cf_colo: "IAD",
        country: "US",
      },
      cgroup: {
        version: 2,
        in_container: true,
        cpu_quota_cores: 4,
        mem_limit_mib: 16_000,
        cpu_throttled_ms: 1200,
        mem_oom_kill_events: 1,
      },
      storage: {
        mounts: [
          {
            path: "/",
            transport: "ublk",
            total_mib: 100_000,
            min_avail_mib: 50_000,
          },
        ],
      },
      network_health: {
        tcp_retrans_segs: 25,
        tcp_out_segs: 1000,
        tcp_retrans_pct: 2.5,
      },
      linker_summary: {
        detected_linkers: ["ld.bfd"],
        dominant_linker: "ld.bfd",
        link_invocations: 3,
        link_duration_ms: 8200,
      },
      tool_traces: {
        turbo: {
          runs_parsed: 1,
          total_tasks: 12,
          local_hits: 4,
          remote_hits: 5,
          misses: 3,
        },
      },
    });

    const loadedA: LoadedReport = {
      id: "r1",
      source: "unit",
      loadedAt: "2026-12-25T00:00:00Z",
      report: reportA,
    };
    const build = analyzeBuild(loadedA);
    assert.equal(build.identity.queueDurationMs, 3500);
    assert.equal(build.identity.gitSha, "abc123");
    assert.equal(build.identity.workflowJobCount, 4);
    assert.equal(build.identity.repositoryVisibility, "private");
    assert.equal(build.identity.telemetryGroups.includes("tools"), true);
    assert.equal(build.placement?.region, "eastus2");
    assert.equal(build.cgroup?.cpu_throttled_ms, 1200);
    assert.equal(build.networkHealth?.tcp_retrans_pct, 2.5);
    assert.equal(build.linkerSummary?.dominant_linker, "ld.bfd");
    assert.equal(build.toolTraces?.turbo?.remote_hits, 5);
    assert.ok(build.highlights.some((h) => h.includes("azure/eastus2/2")));
    assert.ok(build.highlights.some((h) => h.includes("OOM kill")));
    assert.ok(build.highlights.some((h) => h.includes("TCP retransmissions")));
    assert.ok(build.highlights.some((h) => h.includes("ld.bfd")));

    const reportB = parseXrayReport({
      schema_version: "1.0",
      run_context: { job_duration_ms: 90_000 },
      hardware: { cpu_model: "Graviton", logical_cpus: 4, mem_total_mib: 8192 },
      placement: {
        cloud_provider: "aws",
        region: "us-west-2",
        availability_zone: "us-west-2a",
        cf_colo: "PDX",
      },
    });
    const fleet = analyzeFleet([
      loadedA,
      { id: "r2", source: "unit", loadedAt: "2026-12-25T00:01:00Z", report: reportB },
    ]);
    assert.equal(fleet.cloudProviderMix.length, 2);
    assert.equal(fleet.regionMix.length, 2);
    assert.equal(fleet.zoneMix.length, 2);
    assert.equal(fleet.cfColoMix.length, 2);
    assert.equal(fleet.health.oomKillCount, 1);
    assert.equal(fleet.health.cgroupThrottledCount, 1);
  });
});
