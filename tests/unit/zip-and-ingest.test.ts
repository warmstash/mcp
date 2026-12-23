import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { extractZipEntries } from "../../src/ingest/zip.js";
import { loadReportFromInlineJson, loadReportsFromPath } from "../../src/ingest/loader.js";
import { ReportStore } from "../../src/ingest/store.js";
import { buildTestZip } from "../helpers/zip-builder.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures");

describe("zip extractor and report ingestion", () => {
  it("extracts both Store (0) and Deflate (8) entries accurately", () => {
    const raw1 = Buffer.from('{"hello":"store"}', "utf8");
    const raw2 = Buffer.from("deflate payload ".repeat(100), "utf8");
    const zip = buildTestZip([
      { name: "a.json", data: raw1, method: 0 },
      { name: "nested/b.txt", data: raw2, method: 8 },
    ]);
    const entries = extractZipEntries(zip);
    assert.equal(entries.length, 2);
    assert.equal(entries[0]?.name, "a.json");
    assert.deepEqual(entries[0]?.data, raw1);
    assert.equal(entries[1]?.name, "nested/b.txt");
    assert.deepEqual(entries[1]?.data, raw2);
  });

  it("rejects zip-slip traversal and absolute entry paths", () => {
    const traversal = buildTestZip([{ name: "../evil.json", data: Buffer.from("{}") }]);
    assert.throws(() => extractZipEntries(traversal), /zip-slip/i);

    const abs = buildTestZip([{ name: "/etc/passwd", data: Buffer.from("x") }]);
    assert.throws(() => extractZipEntries(abs), /absolute/i);
  });

  it("loads all 10 JSON fixtures, skips non-xray JSON, and deduplicates cleanly", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "warmstash-mcp-load-"));
    try {
      const sampleJson = fs.readFileSync(path.join(FIXTURES_DIR, "ts-monorepo-gha-4c.json"));
      const zipPath = path.join(tmp, "artifact.zip");
      fs.writeFileSync(zipPath, buildTestZip([{ name: "xray-report.json", data: sampleJson }]));
      fs.writeFileSync(path.join(tmp, "unrelated.json"), JSON.stringify({ not: "xray" }));

      const dirRes = loadReportsFromPath(FIXTURES_DIR);
      assert.equal(dirRes.loaded.length, 10);
      assert.equal(dirRes.skipped.length, 0);

      const tmpRes = loadReportsFromPath(tmp);
      assert.equal(tmpRes.loaded.length, 1);
      assert.equal(tmpRes.skipped.length, 1);

      const store = new ReportStore();
      for (const item of dirRes.loaded) {
        store.add({ source: item.source, report: item.report });
      }
      assert.equal(store.size, 10);

      // Re-adding same report via ZIP deduplicates.
      const dup = store.add({ source: tmpRes.loaded[0]!.source, report: tmpRes.loaded[0]!.report, alias: "web" });
      assert.equal(dup.deduplicated, true);
      assert.equal(store.size, 10);
      assert.equal(store.require("web").id, dup.entry.id);

      // Inline loading works too.
      const inline = loadReportFromInlineJson(JSON.parse(sampleJson.toString("utf8")), "inline-web");
      assert.equal(inline.report.run_context.repository, "acme/web-monorepo");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
