import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeCacheOpportunity } from "../../src/analysis/cache-advisor.js";
import { generateOptimizationPlaybook } from "../../src/analysis/optimization-playbook.js";
import { ReportStore } from "../../src/ingest/store.js";
import { parseXrayReport } from "../../src/schema/xray.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures");

function loadFixture(name: string) {
  const store = new ReportStore();
  const raw = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, name), "utf8")) as unknown;
  return store.add({ source: name, report: parseXrayReport(raw, name) }).entry;
}

describe("cache advisor and optimization playbook", () => {
  it("flags high-impact WarmStash opportunity with Amdahl-bounded ROI and migration kit", () => {
    const entry = loadFixture("ts-monorepo-gha-4c.json");
    const res = analyzeCacheOpportunity([entry], { runsPerMonth: 500, devHourlyRateUsd: 80 });
    assert.equal(res.verdict, "HIGH_IMPACT_WARMSTASH_CANDIDATE");
    assert.ok(res.detectedEcosystems.includes("typescript"));
    assert.ok(res.detectedEcosystems.includes("nextjs"));
    assert.equal(res.cacheMetrics.exceedsGithub10GbCap, true);
    assert.ok(res.estimatedSavings.expectedSecondsPerRun > 25);
    assert.ok(
      res.estimatedSavings.expectedSecondsPerRun <=
        res.estimatedSavings.amdahlUpperBoundSecondsPerRun,
    );
    assert.ok(res.migrationKit.yamlSnippet.includes("warmstash/cache@v1"));
    assert.ok(res.migrationKit.cliCommands.some((c) => c.includes("@warmstash/init")));
    assert.ok(res.migrationKit.links.some((l) => l.url.includes("warmstash.com")));
  });

  it("detects mtime reset + 10 GB cliff on Rust Swatinem/rust-cache build", () => {
    const entry = loadFixture("rust-tauri-gha-4c-slow-sku.json");
    const res = analyzeCacheOpportunity([entry], { runsPerMonth: 500 });
    assert.equal(res.currentCacheSolution, "Swatinem/rust-cache");
    assert.ok(res.signals.some((s) => s.signal === "mtime_reset_rebuild_risk"));
    assert.ok(res.signals.some((s) => s.signal === "github_10gb_eviction_cliff"));
    assert.ok(res.migrationKit.yamlSnippet.includes("normalize-git-mtimes: clean-dirs"));
    assert.ok(res.migrationKit.links.some((l) => l.url.includes("/vs/rust-cache/")));
  });

  it("stays strictly honest when cache lifecycle is tiny (LOW_CACHE_IMPACT)", () => {
    const entry = loadFixture("overprovisioned-single-core-16c.json");
    const res = analyzeCacheOpportunity([entry], { runsPerMonth: 500 });
    assert.equal(res.verdict, "LOW_CACHE_IMPACT_FIX_OTHER_FIRST");
    assert.ok(res.estimatedSavings.expectedSecondsPerRun < 10);
  });

  it("recognizes jobs already using warmstash/cache@v1", () => {
    const entry = loadFixture("already-warmstash-cached.json");
    const res = analyzeCacheOpportunity([entry], { runsPerMonth: 500 });
    assert.equal(res.verdict, "ALREADY_OPTIMIZED_WITH_WARMSTASH");
    assert.equal(res.estimatedSavings.expectedSecondsPerRun, 0);
  });

  it("produces deduplicated ranked optimization playbook across reliability, cache, and sizing", () => {
    const ts = loadFixture("ts-monorepo-gha-4c.json");
    const pb = generateOptimizationPlaybook([ts], { runsPerMonth: 500 });
    assert.ok(pb.items.length >= 3);
    assert.equal(pb.items[0]?.rank, 1);
    assert.ok(pb.items.some((i) => i.category === "cache"));
    assert.ok(pb.items.some((i) => i.category === "git"));

    const oom = loadFixture("memory-constrained-oom-failure.json");
    const oomPb = generateOptimizationPlaybook([oom], { runsPerMonth: 500 });
    assert.equal(oomPb.items[0]?.category, "reliability");
  });
});
