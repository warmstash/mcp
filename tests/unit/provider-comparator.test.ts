import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compareRunnerProviders } from "../../src/analysis/provider-comparator.js";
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

describe("runner provider comparator", () => {
  it("runs hybrid empirical + modeled comparison across GitHub, Blacksmith, Ubicloud, and Namespace", () => {
    const entries = loadFixtures([
      "rust-tauri-gha-4c-slow-sku.json",
      "rust-tauri-blacksmith-4c.json",
      "rust-tauri-ubicloud-8c.json",
      "rust-tauri-namespace-4c.json",
    ]);
    const res = compareRunnerProviders(entries, { runsPerMonth: 500 });
    assert.equal(res.mode, "hybrid");
    assert.equal(res.empiricalGroups.length, 4);
    assert.equal(res.empiricalGroups[0]?.provider, "ubicloud");
    assert.ok(res.stepComparison.length > 0);
    assert.ok(res.modeledProjections.some((p) => p.isHybridStayOnGithub === true));
    assert.ok(res.benchmarkWorkflowYaml?.includes("uses: warmstash/xray@v1"));
  });

  it("models single-provider report and includes zero-migration GitHub + WarmStash option", () => {
    const entries = loadFixtures(["ts-monorepo-gha-4c.json"]);
    const res = compareRunnerProviders(entries, { runsPerMonth: 1000 });
    assert.equal(res.mode, "modeled");
    const hybrid = res.modeledProjections.find((p) => p.isHybridStayOnGithub);
    assert.ok(hybrid);
    assert.ok(hybrid.deltaMsVsCurrent < 0);
    assert.ok(res.modeledProjections.some((p) => p.provider === "ubicloud"));
    assert.ok(res.modeledProjections.some((p) => p.provider === "runs-on"));
  });
});
