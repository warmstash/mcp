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
const MAX_CANDIDATE_FILES = 500;
const MAX_JSON_FILE_BYTES = 10 * 1024 * 1024;
const MAX_ZIP_FILE_BYTES = 100 * 1024 * 1024;

export interface LoadFromPathOptions {
  allowedDirs?: string[];
}

function isWithinRoot(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return !rel || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function assertWithinAllowedDirs(targetRealPath: string, allowedDirs?: string[]): void {
  if (!allowedDirs || allowedDirs.length === 0) return;
  const resolvedRoots: string[] = [];
  for (const dir of allowedDirs) {
    try {
      resolvedRoots.push(fs.realpathSync(path.resolve(dir)));
    } catch {
      resolvedRoots.push(path.resolve(dir));
    }
  }
  if (!resolvedRoots.some((root) => isWithinRoot(targetRealPath, root))) {
    throw new Error(
      `Path "${targetRealPath}" is outside allowed directories. Pass a path inside the workspace or cache directory, provide raw JSON via inlineJson, or restart warmstash-mcp with --allowed-dir <dir>.`,
    );
  }
}

function collectCandidateFiles(targetPath: string, depth: number, out: string[]): void {
  if (depth > MAX_WALK_DEPTH || out.length >= MAX_CANDIDATE_FILES) return;
  const stat = fs.lstatSync(targetPath);
  if (stat.isSymbolicLink()) return;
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
    if (out.length >= MAX_CANDIDATE_FILES) break;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) {
      continue;
    }
    collectCandidateFiles(path.join(targetPath, entry.name), depth + 1, out);
  }
}

export function loadReportsFromPath(
  targetPath: string,
  options: LoadFromPathOptions = {},
): LoadFromPathResult {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Path does not exist: ${resolved}`);
  }

  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to follow symlink: ${resolved}`);
  }
  const realTarget = fs.realpathSync(resolved);
  assertWithinAllowedDirs(realTarget, options.allowedDirs);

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
        const fst = fs.lstatSync(file);
        if (fst.isSymbolicLink() || !fst.isFile()) continue;
        if (fst.size > MAX_ZIP_FILE_BYTES) {
          throw new Error(`ZIP file exceeds ${MAX_ZIP_FILE_BYTES} byte limit`);
        }
        const buf = fs.readFileSync(file);
        const entries = extractZipEntries(buf, { jsonOnly: true });
        let matchedInZip = 0;
        for (const entry of entries) {
          if (!entry.name.toLowerCase().endsWith(".json")) {
            continue;
          }
          try {
            if (entry.data.length > MAX_JSON_FILE_BYTES) {
              throw new Error(`JSON entry exceeds ${MAX_JSON_FILE_BYTES} byte limit`);
            }
            let parsed: unknown;
            try {
              parsed = JSON.parse(entry.data.toString("utf8")) as unknown;
            } catch {
              throw new Error(`Malformed JSON in ${path.basename(file)}::${entry.name}`);
            }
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
        const fst = fs.lstatSync(file);
        if (fst.isSymbolicLink() || !fst.isFile()) continue;
        if (fst.size > MAX_JSON_FILE_BYTES) {
          throw new Error(`JSON file exceeds ${MAX_JSON_FILE_BYTES} byte limit`);
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
        } catch {
          throw new Error(`Malformed JSON in ${path.basename(file)}`);
        }
        if (!isLikelyXrayReport(parsed)) {
          if (stat.isFile()) {
            throw new Error(`File is not a valid X-Ray report (missing schema_version/run_context/hardware): ${path.basename(file)}`);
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
      throw new Error(`Unsupported file type (expected .json, .zip, or directory): ${path.basename(file)}`);
    }
  }

  return { loaded, skipped };
}

export function loadReportFromInlineJson(raw: unknown, label = "inline"): LoadItemResult {
  if (typeof raw === "string" && Buffer.byteLength(raw, "utf8") > MAX_JSON_FILE_BYTES) {
    throw new Error(`Inline JSON exceeds ${MAX_JSON_FILE_BYTES} byte limit`);
  }
  let parsed: unknown;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new Error(`Malformed JSON in ${label}`);
    }
  } else {
    parsed = raw;
  }
  const report = parseXrayReport(parsed, label);
  return { source: `inline:${label}`, report };
}
