import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  isLikelyXrayReport,
  parseXrayReport,
  type ReportEnrichment,
  type XrayReport,
} from "../schema/xray.js";
import { extractZipEntries } from "./zip.js";

export interface FetchGithubOptions {
  repository: string;
  token?: string;
  apiBaseUrl?: string;
  workflow?: string;
  branch?: string;
  event?: string;
  runId?: number;
  maxRuns?: number;
  artifactNamePattern?: string;
  cacheDir?: string;
  useCache?: boolean;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface FetchedGithubReport {
  source: string;
  report: XrayReport;
  enrichment: ReportEnrichment;
  fromCache: boolean;
}

export interface FetchGithubResult {
  repository: string;
  runsInspected: number;
  artifactsDownloaded: number;
  cacheHits: number;
  reports: FetchedGithubReport[];
  warnings: string[];
}

interface RawRun {
  id: number;
  name?: string | null;
  head_branch?: string | null;
  event?: string | null;
  status?: string | null;
  conclusion?: string | null;
  path?: string | null;
}

interface RawArtifact {
  id: number;
  name: string;
  expired?: boolean;
  size_in_bytes?: number;
  archive_download_url?: string;
}

interface RawJob {
  id: number;
  name?: string | null;
  runner_name?: string | null;
  runner_group_name?: string | null;
  labels?: string[] | null;
  conclusion?: string | null;
  created_at?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
}

export function resolveDefaultCacheDir(): string {
  const fromEnv =
    process.env["WARMSTASH_MCP_CACHE_DIR"]?.trim() ||
    process.env["XRAY_MCP_CACHE_DIR"]?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  return path.join(os.homedir(), ".cache", "warmstash-mcp", "reports");
}

function resolveGithubToken(explicit?: string): string | null {
  if (explicit?.trim()) return explicit.trim();
  const envTok = process.env["GITHUB_TOKEN"]?.trim() || process.env["GH_TOKEN"]?.trim();
  if (envTok) return envTok;
  try {
    const out = execFileSync("gh", ["auth", "token"], {
      timeout: 2000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

async function fetchJson<T>(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<T> {
  const res = await fetchImpl(url, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`GitHub API HTTP ${res.status} for ${new URL(url).pathname}`);
  }
  return (await res.json()) as T;
}

/**
 * Fetches an artifact ZIP without forwarding the Authorization header across origin redirects.
 */
async function fetchZipSafely(
  fetchImpl: typeof fetch,
  url: string,
  token: string | null,
  timeoutMs: number,
): Promise<Buffer> {
  const targetOrigin = new URL(url).origin;
  let currentUrl = url;

  for (let hop = 0; hop < 5; hop++) {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "warmstash-mcp/0.1",
    };
    if (token && new URL(currentUrl).origin === targetOrigin) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    const res = await fetchImpl(currentUrl, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) {
        throw new Error(`Artifact redirect (${res.status}) missing Location header`);
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    if (!res.ok) {
      throw new Error(`Artifact download HTTP ${res.status}`);
    }
    const arr = await res.arrayBuffer();
    return Buffer.from(arr);
  }
  throw new Error("Artifact download exceeded maximum redirect hops");
}

function matchJobForReport(jobs: RawJob[], report: XrayReport, artifactName: string): RawJob | null {
  if (jobs.length === 0) return null;
  const rn = report.run_context.runner_name;
  if (rn) {
    const exact = jobs.filter((j) => j.runner_name === rn);
    if (exact.length === 1) return exact[0] ?? null;
    if (exact.length > 1) {
      const jn = report.run_context.job_name;
      const byName = jn ? exact.find((j) => j.name === jn) : undefined;
      if (byName) return byName;
      return exact[0] ?? null;
    }
  }
  if (report.run_context.job_name) {
    const byName = jobs.find((j) => j.name === report.run_context.job_name);
    if (byName) return byName;
  }
  const lowArt = artifactName.toLowerCase();
  const byArtHint = jobs.find((j) => {
    const jn = (j.name ?? "").toLowerCase();
    return jn.length > 0 && lowArt.includes(jn);
  });
  if (byArtHint) return byArtHint;
  if (jobs.length === 1) return jobs[0] ?? null;
  return null;
}

function computeQueueDurationMs(job: RawJob | null): number | null {
  if (!job?.created_at || !job.started_at) return null;
  const created = Date.parse(job.created_at);
  const started = Date.parse(job.started_at);
  if (!Number.isFinite(created) || !Number.isFinite(started)) return null;
  return Math.max(0, started - created);
}

function buildCacheFilePath(cacheDir: string, repo: string, runId: number, artifactId: number): string {
  const safeRepo = repo.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(cacheDir, safeRepo, `run-${runId}-artifact-${artifactId}.json`);
}

export async function fetchGithubXrayReports(
  options: FetchGithubOptions,
): Promise<FetchGithubResult> {
  const repo = options.repository.trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`Invalid repository "${repo}" (expected "owner/repo")`);
  }

  const apiBase = (
    options.apiBaseUrl ??
    process.env["GITHUB_API_URL"] ??
    "https://api.github.com"
  ).replace(/\/+$/, "");
  const token = resolveGithubToken(options.token);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxRuns = Math.min(Math.max(options.maxRuns ?? 10, 1), 50);
  const useCache = options.useCache ?? true;
  const cacheDir = options.cacheDir ?? resolveDefaultCacheDir();
  const artifactRegex = options.artifactNamePattern
    ? new RegExp(options.artifactNamePattern, "i")
    : /xray/i;

  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "warmstash-mcp/0.1",
  };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  const warnings: string[] = [];
  let runs: RawRun[] = [];
  if (options.runId) {
    const single = await fetchJson<RawRun>(
      fetchImpl,
      `${apiBase}/repos/${repo}/actions/runs/${options.runId}`,
      headers,
      timeoutMs,
    );
    runs = [single];
  } else {
    const params = new URLSearchParams({
      status: "completed",
      per_page: String(Math.min(maxRuns * 3, 100)),
    });
    if (options.branch) params.set("branch", options.branch);
    if (options.event) params.set("event", options.event);
    const listResp = await fetchJson<{ workflow_runs?: RawRun[] }>(
      fetchImpl,
      `${apiBase}/repos/${repo}/actions/runs?${params.toString()}`,
      headers,
      timeoutMs,
    );
    runs = listResp.workflow_runs ?? [];
    if (options.workflow) {
      const wfLow = options.workflow.toLowerCase();
      runs = runs.filter(
        (r) =>
          (r.name ?? "").toLowerCase().includes(wfLow) ||
          (r.path ?? "").toLowerCase().includes(wfLow),
      );
    }
    runs = runs.slice(0, maxRuns);
  }

  const reports: FetchedGithubReport[] = [];
  let artifactsDownloaded = 0;
  let cacheHits = 0;

  for (const run of runs) {
    let artifacts: RawArtifact[] = [];
    try {
      const artResp = await fetchJson<{ artifacts?: RawArtifact[] }>(
        fetchImpl,
        `${apiBase}/repos/${repo}/actions/runs/${run.id}/artifacts?per_page=100`,
        headers,
        timeoutMs,
      );
      artifacts = (artResp.artifacts ?? []).filter(
        (a) => !a.expired && artifactRegex.test(a.name),
      );
    } catch (err) {
      warnings.push(
        `Run ${run.id}: failed listing artifacts (${err instanceof Error ? err.message : String(err)})`,
      );
      continue;
    }
    if (artifacts.length === 0) continue;

    let jobs: RawJob[] = [];
    try {
      const jobsResp = await fetchJson<{ jobs?: RawJob[] }>(
        fetchImpl,
        `${apiBase}/repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`,
        headers,
        timeoutMs,
      );
      jobs = jobsResp.jobs ?? [];
    } catch (err) {
      warnings.push(
        `Run ${run.id}: jobs metadata unavailable (${err instanceof Error ? err.message : String(err)})`,
      );
    }

    for (const artifact of artifacts) {
      const cacheFile = buildCacheFilePath(cacheDir, repo, run.id, artifact.id);
      if (useCache && fs.existsSync(cacheFile)) {
        try {
          const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as {
            source: string;
            report: unknown;
            enrichment: ReportEnrichment;
          };
          const parsedReport = parseXrayReport(cached.report, cacheFile);
          reports.push({
            source: cached.source,
            report: parsedReport,
            enrichment: cached.enrichment,
            fromCache: true,
          });
          cacheHits += 1;
          continue;
        } catch {
          // Corrupted cache entry; fall through and re-download.
        }
      }

      try {
        const downloadUrl =
          artifact.archive_download_url ||
          `${apiBase}/repos/${repo}/actions/artifacts/${artifact.id}/zip`;
        const zipBuf = await fetchZipSafely(fetchImpl, downloadUrl, token, timeoutMs);
        artifactsDownloaded += 1;
        const entries = extractZipEntries(zipBuf);
        const jsonEntries = entries.filter((e) => e.name.toLowerCase().endsWith(".json"));
        let foundInArtifact = false;

        for (const entry of jsonEntries) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(entry.data.toString("utf8"));
          } catch {
            continue;
          }
          if (!isLikelyXrayReport(parsed)) continue;
          const report = parseXrayReport(parsed, `${artifact.name}::${entry.name}`);
          const job = matchJobForReport(jobs, report, artifact.name);
          const runnerLabels = Array.isArray(job?.labels)
            ? job.labels.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
            : [];
          const enrichment: ReportEnrichment = {
            githubJobId: job?.id,
            runnerGroup: job?.runner_group_name ?? report.run_context.runner_group ?? null,
            runnerLabels:
              runnerLabels.length > 0 ? runnerLabels : report.run_context.runner_labels,
            queueDurationMs: computeQueueDurationMs(job),
            jobConclusion: job?.conclusion ?? null,
            artifactId: artifact.id,
            artifactName: artifact.name,
          };

          // Fill missing run_context metadata non-destructively from Jobs API.
          if (!report.run_context.repository) report.run_context.repository = repo;
          if (!report.run_context.run_id) report.run_context.run_id = run.id;
          if (!report.run_context.job_name && job?.name) report.run_context.job_name = job.name;
          if (!report.run_context.runner_name && job?.runner_name) {
            report.run_context.runner_name = job.runner_name;
          }
          if (!report.run_context.runner_group && enrichment.runnerGroup) {
            report.run_context.runner_group = enrichment.runnerGroup;
          }
          if (report.run_context.runner_labels.length === 0 && enrichment.runnerLabels?.length) {
            report.run_context.runner_labels = enrichment.runnerLabels;
          }

          const source = `github:${repo}#run-${run.id}/${artifact.name}/${entry.name}`;
          if (useCache && !foundInArtifact) {
            fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
            fs.writeFileSync(
              cacheFile,
              JSON.stringify({ source, report, enrichment }),
              "utf8",
            );
          }
          reports.push({ source, report, enrichment, fromCache: false });
          foundInArtifact = true;
        }
        if (!foundInArtifact) {
          warnings.push(`Artifact "${artifact.name}" (run ${run.id}) had no xray-report.json`);
        }
      } catch (err) {
        warnings.push(
          `Artifact "${artifact.name}" (run ${run.id}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  return {
    repository: repo,
    runsInspected: runs.length,
    artifactsDownloaded,
    cacheHits,
    reports,
    warnings,
  };
}
