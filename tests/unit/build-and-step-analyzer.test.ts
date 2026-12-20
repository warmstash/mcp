import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeBuild } from "../../src/analysis/build-analyzer.js";
import { inspectStep, listAnalyzedSteps } from "../../src/analysis/step-analyzer.js";
import { ReportStore } from "../../src/ingest/store.js";
import { parseXrayReport } from "../../src/schema/xray.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures");

function loadFixture(name: string) {
  const store = new ReportStore();
  const raw = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, name), "utf8")) as unknown;
  return store.add({ source: name, report: parseXrayReport(raw, name) }).entry;
}

describe("build and step analyzers", () => {
  it("dissects full Linux build metadata, Amdahl ceiling, and forensics", () => {
    const entry = loadFixture("ts-monorepo-gha-4c.json");
    const analysis = analyzeBuild(entry);

    assert.equal(analysis.provider.provider, "github-hosted");
    assert.equal(analysis.hardware.cpuSkuKey, "xeon-8573c");
    assert.equal(analysis.storage.hasUnusedEphemeralNvme, true);
    assert.equal(analysis.forensics.fetchDepthZeroSuspected, true);
    assert.ok(analysis.amdahl.cacheLifecycleMs > 80_000);
    assert.ok((analysis.amdahl.cacheZeroCeilingSpeedup ?? 1) > 1.25);
    assert.equal(analysis.findings.length, 3);
    assert.ok(analysis.highlights.length >= 3);
  });

  it("handles macOS fallback report without samples gracefully", () => {
    const entry = loadFixture("macos-fallback-report.json");
    const analysis = analyzeBuild(entry);
    assert.equal(analysis.vitalSigns.hasTimeSeries, false);
    assert.equal(analysis.hardware.osFamily, "darwin");
    assert.equal(analysis.identity.conclusion, "success");
  });

  it("ranks steps and drills into single-core step concurrency histogram and tools", () => {
    const entry = loadFixture("ts-monorepo-gha-4c.json");
    const byNet = listAnalyzedSteps(entry, { sortBy: "net", limit: 3 });
    assert.equal(byNet.returnedSteps, 3);
    assert.equal(byNet.steps[0]?.name, "Restore actions/cache");

    const singleCore = listAnalyzedSteps(entry, { badge: "single_core_bound" });
    assert.equal(singleCore.totalSteps, 2);

    const drill = inspectStep(entry, "Typecheck");
    assert.equal(drill.step.name, "Typecheck (tsc)");
    assert.ok(drill.concurrencyHistogram.singleCoreBoundSamplePct > 80);
    assert.equal(drill.tools[0]?.comm, "tsc");
    assert.ok(drill.recommendations.some((r) => r.toLowerCase().includes("single-core")));
  });

  it("surfaces failure autopsy for OOM-failed job", () => {
    const entry = loadFixture("memory-constrained-oom-failure.json");
    const analysis = analyzeBuild(entry);
    assert.equal(analysis.identity.conclusion, "failure");
    assert.equal(analysis.failureAutopsy?.likely_cause, "oom_or_memory_pressure");
  });
});
