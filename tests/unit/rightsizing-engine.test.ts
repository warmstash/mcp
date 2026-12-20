import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeMachineSizing } from "../../src/analysis/rightsizing-engine.js";
import { ReportStore } from "../../src/ingest/store.js";
import { parseXrayReport } from "../../src/schema/xray.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures");

function loadFixture(name: string) {
  const store = new ReportStore();
  const raw = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, name), "utf8")) as unknown;
  return store.add({ source: name, report: parseXrayReport(raw, name) }).entry;
}

describe("machine sizing simulator", () => {
  it("recommends downsizing overprovisioned 16-core single-core job safely", () => {
    const entry = loadFixture("overprovisioned-single-core-16c.json");
    const res = analyzeMachineSizing([entry], { runsPerMonth: 500 });
    assert.equal(res.verdict, "DOWNSIZE_RECOMMENDED");
    assert.ok(res.recommendedTier !== null);
    assert.ok(res.recommendedTier.vcpus < 16);
    assert.ok(res.recommendedTier.monthlyComputeCostUsd < res.currentMonthlyComputeUsd);
  });

  it("recommends upsizing multi-core saturated Rust build", () => {
    const entry = loadFixture("rust-tauri-gha-4c-slow-sku.json");
    const res = analyzeMachineSizing([entry], { runsPerMonth: 500 });
    assert.equal(res.verdict, "UPSIZE_RECOMMENDED");
    assert.ok(res.recommendedTier !== null);
    assert.ok(res.recommendedTier.vcpus > 4);
    assert.ok(res.recommendedTier.wallDeltaMs < 0);
  });

  it("enforces hard OOM safety gate and refuses to downsize memory-pressured job", () => {
    const entry = loadFixture("memory-constrained-oom-failure.json");
    const res = analyzeMachineSizing([entry], { runsPerMonth: 500 });
    assert.equal(res.verdict, "UPGRADE_RAM_FOR_OOM_SAFETY");
    const smallTiers = res.candidates.filter((c) => c.ramGib <= 16);
    assert.ok(smallTiers.every((c) => !c.feasible && c.risk === "oom_risk"));
  });

  it("falls back cleanly on reports without 1 Hz samples", () => {
    const entry = loadFixture("macos-fallback-report.json");
    const res = analyzeMachineSizing([entry], { runsPerMonth: 100 });
    assert.ok(res.candidates.length > 0);
  });
});
