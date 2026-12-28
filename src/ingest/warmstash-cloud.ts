import * as fs from "node:fs";
import * as path from "node:path";
import { parseXrayReport, type ReportEnrichment, type XrayReport } from "../schema/xray.js";
import {
  CLOUD_TOKEN_SETUP_URL,
  GITHUB_APP_INSTALL_URL,
  resolveCloudConfig,
} from "./cloud-auth.js";
import { resolveDefaultCacheDir, validateRemoteUrl } from "./github.js";

const MAX_CLOUD_RESPONSE_BYTES = 10 * 1024 * 1024;

interface CloudJobSummary {
  id: string;
  repo_slug?: string | null;
  workflow?: string | null;
  job_name?: string | null;
  queue_wait_ms?: number | null;
  runner_provider?: string | null;
}

interface CloudRepoCoverageItem {
  repo_slug: string;
  instrumented: boolean;
}

interface CloudRepoCoverageSummary {
  installed_repos: number;
  monitored_repos: number;
  unmonitored_repos: number;
  repos: CloudRepoCoverageItem[];
}

interface CloudFleetPayload {
  days: number;
  jobs: CloudJobSummary[];
  repo_coverage?: CloudRepoCoverageSummary | null;
}

export interface RepoCoverageSummary {
  installedRepos: number;
  monitoredRepos: number;
  unmonitoredRepos: number;
  unmonitoredRepoSlugs: string[];
}

export interface FetchWarmstashCloudOptions {
  repository?: string;
  workflow?: string;
  job?: string;
  days?: number;
  maxReports?: number;
  useCache?: boolean;
  cloudBaseUrl?: string;
  token?: string;
  cacheDir?: string;
  signal?: AbortSignal;
  onProgress?: (info: { completed: number; total: number; message: string }) => Promise<void> | void;
}

export interface FetchedCloudReport {
  source: string;
  report: XrayReport;
  enrichment: ReportEnrichment;
  fromCache: boolean;
  cloudJobId: string;
}

export interface FetchWarmstashCloudResult {
  cloudUrl: string;
  days: number;
  matchedJobs: number;
  reportsDownloaded: number;
  cacheHits: number;
  reports: FetchedCloudReport[];
  repoCoverage: RepoCoverageSummary | null;
  warnings: string[];
}

function safeCacheFileName(jobId: string): string {
  const cleaned = jobId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "report.json";
  }
  return `${cleaned}.json`;
}

async function readBoundedText(res: Response, maxBytes: number, label: string): Promise<string> {
  const cl = res.headers.get("content-length");
  if (cl) {
    const parsed = Number.parseInt(cl, 10);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw new Error(`${label} exceeds maximum size of ${maxBytes} bytes`);
    }
  }
  const reader = res.body?.getReader();
  if (!reader) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`${label} exceeds maximum size of ${maxBytes} bytes`);
    }
    return text;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`${label} exceeds maximum size of ${maxBytes} bytes`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function mapRepoCoverage(
  rc: CloudRepoCoverageSummary | null | undefined,
): RepoCoverageSummary | null {
  if (!rc || typeof rc !== "object") return null;
  const unmonitoredRepoSlugs = Array.isArray(rc.repos)
    ? rc.repos
        .filter((r) => r && !r.instrumented && typeof r.repo_slug === "string")
        .slice(0, 20)
        .map((r) => r.repo_slug)
    : [];
  return {
    installedRepos: rc.installed_repos ?? 0,
    monitoredRepos: rc.monitored_repos ?? 0,
    unmonitoredRepos: rc.unmonitored_repos ?? 0,
    unmonitoredRepoSlugs,
  };
}

export async function fetchWarmstashCloudReports(
  options: FetchWarmstashCloudOptions,
): Promise<FetchWarmstashCloudResult> {
  const { cloudUrl, token } = resolveCloudConfig({
    cloudUrl: options.cloudBaseUrl,
    token: options.token,
  });
  if (!token) {
    throw new Error(
      `Not authenticated with WarmStash Cloud. Run "npx @warmstash/mcp login" (or set WARMSTASH_TOKEN from ${CLOUD_TOKEN_SETUP_URL}). First-time setup: install the read-only GitHub App at ${GITHUB_APP_INSTALL_URL}.`,
    );
  }

  const days = Math.max(1, Math.min(90, Math.floor(options.days ?? 30)));
  const maxReports = Math.max(1, Math.min(50, Math.floor(options.maxReports ?? 15)));
  const useCache = options.useCache !== false;
  const cacheDir = path.join(options.cacheDir ?? resolveDefaultCacheDir(), "cloud");

  const params = new URLSearchParams();
  params.set("days", String(days));
  params.set("limit", "250");
  if (options.repository?.trim()) params.set("repository", options.repository.trim());
  if (options.workflow?.trim()) params.set("workflow", options.workflow.trim());
  if (options.job?.trim()) params.set("job", options.job.trim());

  const fleetUrl = await validateRemoteUrl(
    `${cloudUrl}/api/org/xray/fleet?${params.toString()}`,
    "WarmStash Cloud fleet",
  );
  const fleetResp = await fetch(fleetUrl.toString(), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    },
    redirect: "manual",
    signal: options.signal,
  });
  if (fleetResp.status >= 300 && fleetResp.status < 400) {
    throw new Error(
      `WarmStash Cloud fleet returned unexpected redirect (HTTP ${fleetResp.status}); refusing to forward credentials.`,
    );
  }
  if (fleetResp.status === 401) {
    throw new Error(
      `WarmStash Cloud token rejected (HTTP 401). Run "npx @warmstash/mcp login" or rotate your token at ${CLOUD_TOKEN_SETUP_URL}.`,
    );
  }
  if (fleetResp.status === 403) {
    throw new Error(
      `WarmStash Cloud denied access (HTTP 403). Verify the read-only GitHub App is installed and active at ${GITHUB_APP_INSTALL_URL}.`,
    );
  }
  if (!fleetResp.ok) {
    throw new Error(`WarmStash Cloud fleet request failed (HTTP ${fleetResp.status}).`);
  }

  const fleetText = await readBoundedText(fleetResp, MAX_CLOUD_RESPONSE_BYTES, "WarmStash Cloud fleet");
  const fleet = JSON.parse(fleetText) as CloudFleetPayload;
  const allJobs = Array.isArray(fleet.jobs) ? fleet.jobs : [];
  const selected = allJobs.slice(0, maxReports);
  const warnings: string[] = [];
  const reports: FetchedCloudReport[] = [];
  let reportsDownloaded = 0;
  let cacheHits = 0;

  if (useCache && selected.length > 0) {
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  }

  for (let i = 0; i < selected.length; i++) {
    const job = selected[i]!;
    if (!job.id || typeof job.id !== "string") continue;
    if (options.onProgress) {
      await options.onProgress({
        completed: i,
        total: selected.length,
        message: `Loading ${job.repo_slug ?? "org"} · ${job.job_name ?? job.id}`,
      });
    }

    const cacheFile = path.join(cacheDir, safeCacheFileName(job.id));
    let rawText: string | null = null;
    let fromCache = false;

    if (useCache && fs.existsSync(cacheFile)) {
      try {
        rawText = fs.readFileSync(cacheFile, "utf8");
        fromCache = true;
        cacheHits += 1;
      } catch {
        rawText = null;
      }
    }

    if (rawText === null) {
      const rawUrl = await validateRemoteUrl(
        `${cloudUrl}/api/org/xray/jobs/${encodeURIComponent(job.id)}/raw`,
        "WarmStash Cloud raw report",
      );
      const rawResp = await fetch(rawUrl.toString(), {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        redirect: "manual",
        signal: options.signal,
      });
      if (rawResp.status >= 300 && rawResp.status < 400) {
        warnings.push(`Skipped ${job.id}: unexpected redirect (HTTP ${rawResp.status}).`);
        continue;
      }
      if (!rawResp.ok) {
        warnings.push(`Skipped ${job.id}: HTTP ${rawResp.status}.`);
        continue;
      }
      rawText = await readBoundedText(rawResp, MAX_CLOUD_RESPONSE_BYTES, `Cloud report ${job.id}`);
      reportsDownloaded += 1;
      if (useCache) {
        try {
          fs.writeFileSync(cacheFile, rawText, { encoding: "utf8", mode: 0o600 });
          fs.chmodSync(cacheFile, 0o600);
        } catch {
          // Best-effort local caching only.
        }
      }
    }

    try {
      const parsedJson = JSON.parse(rawText) as unknown;
      const report = parseXrayReport(parsedJson, `cloud:${job.id}`);
      const enrichment: ReportEnrichment = {
        ...(typeof job.queue_wait_ms === "number" ? { queueDurationMs: job.queue_wait_ms } : {}),
        ...(typeof job.repo_slug === "string" && job.repo_slug ? { repository: job.repo_slug } : {}),
        ...(typeof job.workflow === "string" && job.workflow ? { workflow: job.workflow } : {}),
        ...(typeof job.job_name === "string" && job.job_name ? { jobName: job.job_name } : {}),
      };
      reports.push({
        source: `cloud:${job.id}`,
        report,
        enrichment,
        fromCache,
        cloudJobId: job.id,
      });
    } catch (err) {
      warnings.push(
        `Failed parsing cloud report ${job.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    cloudUrl,
    days,
    matchedJobs: allJobs.length,
    reportsDownloaded,
    cacheHits,
    reports,
    repoCoverage: mapRepoCoverage(fleet.repo_coverage),
    warnings,
  };
}
