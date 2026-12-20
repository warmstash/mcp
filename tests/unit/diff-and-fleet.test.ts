import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeFleet } from "../../src/analysis/fleet-analyzer.js";
import { compareRuns } from "../../src/analysis/report-diff.js";
import { ReportStore } from "../../src/ingest/store.js";
import { parseXrayReport } from "../../src/schema/xray.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures");

function loadFixtures(names: string[]) {
  const store = new ReportStore();
  return names.map((name) => {
    const raw = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, name), "utf8")) as unknown;
    return store.add({ source: name, report: parseXrayReport(raw, name) }).entry;
  });
}

describe("run diff and fleet analyzer", () => {
  it("flags SKU, provider, and kernel mismatches and attributes wall deltas", () => {
    const [base, head] = loadFixtures([
      "rust-tauri-gha-4c-slow-sku.json",
      "rust-tauri-blacksmith-4c.json",
    ]);
    const diff = compareRuns([base!], [head!]);
    assert.equal(diff.mode, "single_pair");
    assert.equal(diff.environmentChanges.skuMismatch, true);
    assert.equal(diff.environmentChanges.providerMismatch, true);
    assert.equal(diff.environmentChanges.kernelChanged, true);
    assert.ok(diff.totals.rawDeltaMs < 0);
    assert.ok(diff.stepDiffs.length > 0);
    assert.ok(diff.resolvedFindings.length > 0);
  });

  it("supports cohort A/B diffs", () => {
    const entries = loadFixtures([
      "rust-tauri-gha-4c-slow-sku.json",
      "ts-monorepo-gha-4c.json",
      "rust-tauri-blacksmith-4c.json",
      "rust-tauri-ubicloud-8c.json",
    ]);
    const diff = compareRuns([entries[0]!, entries[1]!], [entries[2]!, entries[3]!]);
    assert.equal(diff.mode, "cohort");
    assert.equal(diff.baseCount, 2);
    assert.equal(diff.headCount, 2);
  });

  it("aggregates fleet SKU lottery spread, health rates, and recurring findings", () => {
    const entries = loadFixtures([
      "rust-tauri-gha-4c-slow-sku.json",
      "rust-tauri-blacksmith-4c.json",
      "rust-tauri-ubicloud-8c.json",
      "memory-constrained-oom-failure.json",
    ]);
    const fleet = analyzeFleet(entries);
    assert.equal(fleet.reportCount, 4);
    assert.ok(fleet.wallMsSummary.lotterySpreadPct > 100);
    assert.equal(fleet.health.failureCount, 1);
    assert.equal(fleet.health.linux700Count, 1);
    assert.equal(fleet.health.lowRamIncidenceCount, 1);
    assert.ok(fleet.health.highCpuStealCount >= 1);
    assert.ok(fleet.cpuSkuMix.length === 4);
  });
});
