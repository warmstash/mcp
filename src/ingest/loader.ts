import * as fs from "node:fs";
import * as path from "node:path";
import { isLikelyXrayReport, parseXrayReport, type XrayReport } from "../schema/xray.js";
import { extractZipEntries } from "./zip.js";

export interface LoadItemResult {
  source: string;
  report: XrayReport;
}

export interface LoadFromPathResult {
  loaded: LoadItemResult[];
  skipped: Array<{ source: string; reason: string }>;
}

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "target", ".cache"]);
const MAX_WALK_DEPTH = 6;

function collectCandidateFiles(targetPath: string, depth: number, out: string[]): void {
  if (depth > MAX_WALK_DEPTH) return;
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) {
    const low = targetPath.toLowerCase();
    if (low.endsWith(".json") || low.endsWith(".zip")) {
      out.push(targetPath);
    }
    return;
  }
  if (!stat.isDirectory()) return;

  const entries = fs.readdirSync(targetPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) {
      continue;
    }
    collectCandidateFiles(path.join(targetPath, entry.name), depth + 1, out);
  }
}

export function loadReportsFromPath(targetPath: string): LoadFromPathResult {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Path does not exist: ${resolved}`);
  }

  const stat = fs.statSync(resolved);
  const candidates: string[] = [];
  if (stat.isFile()) {
    candidates.push(resolved);
  } else {
    collectCandidateFiles(resolved, 0, candidates);
  }

  const loaded: LoadItemResult[] = [];
  const skipped: Array<{ source: string; reason: string }> = [];

  for (const file of candidates) {
    const low = file.toLowerCase();
    if (low.endsWith(".zip")) {
      try {
        const buf = fs.readFileSync(file);
        const entries = extractZipEntries(buf);
        let matchedInZip = 0;
        for (const entry of entries) {
          if (!entry.name.toLowerCase().endsWith(".json")) {
            continue;
          }
          try {
            const parsed = JSON.parse(entry.data.toString("utf8")) as unknown;
            if (!isLikelyXrayReport(parsed)) {
              skipped.push({
                source: `${file}::${entry.name}`,
                reason: "JSON entry is not an X-Ray report",
              });
              continue;
            }
            const report = parseXrayReport(parsed, `${path.basename(file)}::${entry.name}`);
            loaded.push({ source: `${file}::${entry.name}`, report });
            matchedInZip += 1;
          } catch (err) {
            skipped.push({
              source: `${file}::${entry.name}`,
              reason: err instanceof Error ? err.message : String(err),
            });
          }
        }
        if (matchedInZip === 0) {
          skipped.push({ source: file, reason: "ZIP contained no valid xray-report.json files" });
        }
      } catch (err) {
        if (stat.isFile()) {
          throw err;
        }
        skipped.push({
          source: file,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
      continue;
    }

    if (low.endsWith(".json")) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
        if (!isLikelyXrayReport(parsed)) {
          if (stat.isFile()) {
            throw new Error(`File is not a valid X-Ray report (missing schema_version/run_context/hardware): ${file}`);
          }
          skipped.push({ source: file, reason: "JSON file is not an X-Ray report" });
          continue;
        }
        const report = parseXrayReport(parsed, path.basename(file));
        loaded.push({ source: file, report });
      } catch (err) {
        if (stat.isFile()) {
          throw err;
        }
        skipped.push({
          source: file,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    } else if (stat.isFile()) {
      throw new Error(`Unsupported file type (expected .json, .zip, or directory): ${file}`);
    }
  }

  return { loaded, skipped };
}

export function loadReportFromInlineJson(raw: unknown, label = "inline"): LoadItemResult {
  const parsed = typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
  const report = parseXrayReport(parsed, label);
  return { source: `inline:${label}`, report };
}
