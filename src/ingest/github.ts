import { execFileSync } from "node:child_process";
import * as dns from "node:dns";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  isLikelyXrayReport,
  parseXrayReport,
  type ReportEnrichment,
  type XrayReport,
} from "../schema/xray.js";
import { extractZipEntries } from "./zip.js";

const MAX_JSON_BYTES = 10 * 1024 * 1024;
const MAX_ZIP_BYTES = 100 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 5;

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number.parseInt(p, 10);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (!ip) return true;
  if (ip === "::" || ip === "::1") return true;
  // IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (ip.startsWith("::ffff:")) {
    const rest = ip.slice("::ffff:".length);
    if (rest.includes(".")) return isBlockedIp(rest);
    const hexParts = rest.split(":");
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0] || "0", 16);
      const lo = Number.parseInt(hexParts[1] || "0", 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        return isBlockedIp(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
      }
    }
    return true;
  }
  if (net.isIPv6(ip)) {
    // fc00::/7 (ULA), fe80::/10 (link-local), ff00::/8 (multicast)
    const firstHextet = Number.parseInt(ip.split(":")[0] || "0", 16);
    if ((firstHextet & 0xfe00) === 0xfc00) return true;
    if ((firstHextet & 0xffc0) === 0xfe80) return true;
    if ((firstHextet & 0xff00) === 0xff00) return true;
    return false;
  }
  const v4 = parseIpv4(ip);
  if (!v4) return true;
  const [a, b] = v4;
  if (a === 0 || a === 10 || a === 127) return true; // 0/8, 10/8, 127/8
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a >= 224) return true; // multicast/reserved
  return false;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "127.0.0.1" || h === "::1";
}

export function compileSafePatternMatcher(rawPattern: string): (value: string) => boolean {
  const trimmed = rawPattern.trim().slice(0, 128);
  if (!trimmed) {
    return () => true;
  }
  const branches = trimmed
    .split("|")
    .map((b) => b.trim())
    .filter(Boolean)
    .slice(0, 16);
  if (branches.length === 0) {
    return () => true;
  }
  // Convert each branch into a guaranteed linear-time literal/wildcard matcher (`*` and `?`).
  const matchBranch = (branch: string, text: string): boolean => {
    const p = branch.toLowerCase();
    const s = text.toLowerCase();
    if (!p.includes("*") && !p.includes("?")) {
      return s.includes(p);
    }
    let pi = 0;
    let si = 0;
    let starIdx = -1;
    let matchIdx = 0;
    while (si < s.length) {
      if (pi < p.length && (p[pi] === "?" || p[pi] === s[si])) {
        pi += 1;
        si += 1;
      } else if (pi < p.length && p[pi] === "*") {
        starIdx = pi;
        matchIdx = si;
        pi += 1;
      } else if (starIdx !== -1) {
        pi = starIdx + 1;
        matchIdx += 1;
        si = matchIdx;
      } else {
        return false;
      }
    }
    while (pi < p.length && p[pi] === "*") {
      pi += 1;
    }
    return pi === p.length;
  };
  return (value: string) => branches.some((b) => matchBranch(b, value));
}

export async function validateRemoteUrl(
  rawUrl: string,
  label: string,
  allowInsecureLoopback = process.env["WARMSTASH_MCP_ALLOW_INSECURE_HTTP"] === "1",
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid ${label} URL "${rawUrl}"`);
  }
  const isLoopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol === "https:") {
    // ok
  } else if (parsed.protocol === "http:" && isLoopback && allowInsecureLoopback) {
    return parsed;
  } else {
    throw new Error(
      `Disallowed ${label} URL scheme "${parsed.protocol}" (https:// required; loopback http:// requires WARMSTASH_MCP_ALLOW_INSECURE_HTTP=1)`,
    );
  }
  const bareHost = parsed.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(bareHost)) {
    if (isBlockedIp(bareHost)) {
      throw new Error(`Blocked private/reserved IP for ${label}: ${bareHost}`);
    }
    return parsed;
  }
  if (isLoopback) {
    throw new Error(`Blocked loopback host for ${label}: ${bareHost}`);
  }
  const addrs = await dns.promises.lookup(bareHost, { all: true });
  if (addrs.length === 0) {
    throw new Error(`DNS resolution returned no addresses for ${bareHost}`);
  }
  for (const addr of addrs) {
    if (isBlockedIp(addr.address)) {
      throw new Error(`Blocked resolved private/reserved IP (${addr.address}) for ${label}`);
    }
  }
  return parsed;
}

export function validatePositiveSafeInt(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid ${label}: expected positive integer`);
  }
  return value;
}

async function readResponseBytesBounded(
  res: Response,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const clHeader = res.headers.get("content-length");
  if (clHeader) {
    const cl = Number.parseInt(clHeader, 10);
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new Error(`${label} response Content-Length (${cl}) exceeds cap (${maxBytes})`);
    }
  }
  if (!res.body) {
    return Buffer.alloc(0);
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`${label} response exceeded max size limit (${maxBytes} bytes)`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function assertSafeCachePath(cacheDir: string, targetPath: string): string {
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  const realRoot = fs.realpathSync(cacheDir);
  const parentDir = path.dirname(targetPath);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const parentStat = fs.lstatSync(parentDir);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error(`Refusing symlink or non-directory cache parent: ${parentDir}`);
  }
  const realParent = fs.realpathSync(parentDir);
  if (realParent !== realRoot && !realParent.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error(`Cache path escapes cacheDir: ${targetPath}`);
  }
  if (fs.existsSync(targetPath)) {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing symlink or non-file cache entry: ${targetPath}`);
    }
  }
  return path.join(realParent, path.basename(targetPath));
}

export interface FetchGithubProgress {
  completed: number;
  total: number;
  message: string;
}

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
  concurrency?: number;
  signal?: AbortSignal;
  onProgress?: (progress: FetchGithubProgress) => void | Promise<void>;
  fetchImpl?: typeof fetch;
}

function combineSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results: Array<R | undefined> = Array.from({ length: items.length });
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx]!, idx);
    }
  });
  await Promise.all(workers);
  return results as R[];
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
  allowedAuthOrigin: string,
  token: string | null,
  baseHeaders: Record<string, string>,
  timeoutMs: number,
  allowInsecureLoopback: boolean,
  signal?: AbortSignal,
): Promise<T> {
  let currentUrl = url;
  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop++) {
    signal?.throwIfAborted();
    const parsed = await validateRemoteUrl(currentUrl, "GitHub API", allowInsecureLoopback);
    const headers: Record<string, string> = { ...baseHeaders };
    if (token && parsed.origin === allowedAuthOrigin) {
      headers["Authorization"] = `Bearer ${token}`;
    } else {
      delete headers["Authorization"];
    }
    const res = await fetchImpl(parsed.toString(), {
      method: "GET",
      headers,
      redirect: "manual",
      signal: combineSignals(timeoutMs, signal),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) {
        throw new Error(`GitHub API redirect (${res.status}) missing Location header`);
      }
      currentUrl = new URL(location, parsed).toString();
      continue;
    }
    if (!res.ok) {
      throw new Error(`GitHub API HTTP ${res.status} for ${parsed.pathname}`);
    }
    const raw = await readResponseBytesBounded(res, MAX_JSON_BYTES, "GitHub API JSON");
    return JSON.parse(raw.toString("utf8")) as T;
  }
  throw new Error("GitHub API exceeded maximum redirect hops");
}

/**
 * Fetches an artifact ZIP safely: validates every hop against SSRF/private IPs,
 * strips Authorization on any origin other than the validated apiBaseOrigin (including hop 0),
 * and enforces a hard streaming byte cap.
 */
async function fetchZipSafely(
  fetchImpl: typeof fetch,
  url: string,
  apiBaseOrigin: string,
  token: string | null,
  timeoutMs: number,
  allowInsecureLoopback: boolean,
  signal?: AbortSignal,
): Promise<Buffer> {
  let currentUrl = url;

  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop++) {
    signal?.throwIfAborted();
    const parsed = await validateRemoteUrl(currentUrl, "artifact download", allowInsecureLoopback);
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "warmstash-mcp/0.1",
    };
    if (token && parsed.origin === apiBaseOrigin) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    const res = await fetchImpl(parsed.toString(), {
      method: "GET",
      headers,
      redirect: "manual",
      signal: combineSignals(timeoutMs, signal),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) {
        throw new Error(`Artifact redirect (${res.status}) missing Location header`);
      }
      currentUrl = new URL(location, parsed).toString();
      continue;
    }
    if (!res.ok) {
      throw new Error(`Artifact download HTTP ${res.status}`);
    }
    return readResponseBytesBounded(res, MAX_ZIP_BYTES, "Artifact ZIP");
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
  const signal = options.signal;
  signal?.throwIfAborted();

  const repo = options.repository.trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error(`Invalid repository "${repo}" (expected "owner/repo")`);
  }

  const rawApiBase = (
    options.apiBaseUrl ??
    process.env["GITHUB_API_URL"] ??
    "https://api.github.com"
  ).replace(/\/+$/, "");
  const allowInsecureLoopback = process.env["WARMSTASH_MCP_ALLOW_INSECURE_HTTP"] === "1";
  const parsedApiBase = await validateRemoteUrl(rawApiBase, "GITHUB_API_URL", allowInsecureLoopback);
  const apiBase = parsedApiBase.toString().replace(/\/+$/, "");
  const apiBaseOrigin = parsedApiBase.origin;
  const token = resolveGithubToken(options.token);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxRuns = Math.min(Math.max(options.maxRuns ?? 10, 1), 50);
  const concurrency = Math.min(Math.max(Math.trunc(options.concurrency ?? 4), 1), 8);
  const useCache = options.useCache ?? true;
  const cacheDir = options.cacheDir ?? resolveDefaultCacheDir();
  const artifactMatches = options.artifactNamePattern
    ? compileSafePatternMatcher(options.artifactNamePattern)
    : (name: string) => name.toLowerCase().includes("xray");

  const baseHeaders: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "warmstash-mcp/0.1",
  };

  let runs: RawRun[] = [];
  if (options.runId) {
    const safeRunId = validatePositiveSafeInt(options.runId, "runId");
    const single = await fetchJson<RawRun>(
      fetchImpl,
      `${apiBase}/repos/${repo}/actions/runs/${safeRunId}`,
      apiBaseOrigin,
      token,
      baseHeaders,
      timeoutMs,
      allowInsecureLoopback,
      signal,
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
      apiBaseOrigin,
      token,
      baseHeaders,
      timeoutMs,
      allowInsecureLoopback,
      signal,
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

  const totalRuns = Math.max(1, runs.length);
  await options.onProgress?.({
    completed: 0,
    total: totalRuns,
    message: `Listed ${runs.length} run(s) for ${repo}`,
  });

  interface PerRunResult {
    reports: FetchedGithubReport[];
    warnings: string[];
    artifactsDownloaded: number;
    cacheHits: number;
  }

  let completedRuns = 0;
  const perRunResults = await mapWithConcurrency(runs, concurrency, async (run): Promise<PerRunResult> => {
    signal?.throwIfAborted();
    const runOut: PerRunResult = {
      reports: [],
      warnings: [],
      artifactsDownloaded: 0,
      cacheHits: 0,
    };

    let runId: number;
    try {
      runId = validatePositiveSafeInt(run.id, "run.id");
    } catch (err) {
      runOut.warnings.push(`Skipped run with invalid ID: ${err instanceof Error ? err.message : String(err)}`);
      completedRuns += 1;
      await options.onProgress?.({
        completed: completedRuns,
        total: totalRuns,
        message: `Skipped invalid run (${completedRuns}/${totalRuns})`,
      });
      return runOut;
    }

    let artifacts: RawArtifact[] = [];
    try {
      const artResp = await fetchJson<{ artifacts?: RawArtifact[] }>(
        fetchImpl,
        `${apiBase}/repos/${repo}/actions/runs/${runId}/artifacts?per_page=100`,
        apiBaseOrigin,
        token,
        baseHeaders,
        timeoutMs,
        allowInsecureLoopback,
        signal,
      );
      artifacts = (artResp.artifacts ?? []).filter(
        (a) => !a.expired && artifactMatches(a.name),
      );
    } catch (err) {
      if (signal?.aborted) throw err;
      runOut.warnings.push(
        `Run ${runId}: failed listing artifacts (${err instanceof Error ? err.message : String(err)})`,
      );
      completedRuns += 1;
      await options.onProgress?.({
        completed: completedRuns,
        total: totalRuns,
        message: `Inspected run ${runId} (${completedRuns}/${totalRuns})`,
      });
      return runOut;
    }
    if (artifacts.length === 0) {
      completedRuns += 1;
      await options.onProgress?.({
        completed: completedRuns,
        total: totalRuns,
        message: `Inspected run ${runId} (${completedRuns}/${totalRuns})`,
      });
      return runOut;
    }

    let jobs: RawJob[] = [];
    try {
      const jobsResp = await fetchJson<{ jobs?: RawJob[] }>(
        fetchImpl,
        `${apiBase}/repos/${repo}/actions/runs/${runId}/jobs?per_page=100`,
        apiBaseOrigin,
        token,
        baseHeaders,
        timeoutMs,
        allowInsecureLoopback,
        signal,
      );
      jobs = jobsResp.jobs ?? [];
    } catch (err) {
      if (signal?.aborted) throw err;
      runOut.warnings.push(
        `Run ${runId}: jobs metadata unavailable (${err instanceof Error ? err.message : String(err)})`,
      );
    }

    for (const artifact of artifacts) {
      signal?.throwIfAborted();
      let artifactId: number;
      try {
        artifactId = validatePositiveSafeInt(artifact.id, "artifact.id");
      } catch (err) {
        runOut.warnings.push(`Run ${runId}: skipped artifact with invalid ID (${err instanceof Error ? err.message : String(err)})`);
        continue;
      }
      const cacheFile = buildCacheFilePath(cacheDir, repo, runId, artifactId);
      if (useCache) {
        try {
          const safeReadPath = assertSafeCachePath(cacheDir, cacheFile);
          if (fs.existsSync(safeReadPath)) {
            const cached = JSON.parse(fs.readFileSync(safeReadPath, "utf8")) as {
              source: string;
              report: unknown;
              enrichment: ReportEnrichment;
            };
            const parsedReport = parseXrayReport(cached.report, safeReadPath);
            runOut.reports.push({
              source: cached.source,
              report: parsedReport,
              enrichment: cached.enrichment,
              fromCache: true,
            });
            runOut.cacheHits += 1;
            continue;
          }
        } catch {
          // Corrupted cache entry; fall through and re-download.
        }
      }

      try {
        const downloadUrl =
          artifact.archive_download_url ||
          `${apiBase}/repos/${repo}/actions/artifacts/${artifactId}/zip`;
        const zipBuf = await fetchZipSafely(
          fetchImpl,
          downloadUrl,
          apiBaseOrigin,
          token,
          timeoutMs,
          allowInsecureLoopback,
          signal,
        );
        runOut.artifactsDownloaded += 1;
        const entries = extractZipEntries(zipBuf, { jsonOnly: true });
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

          const source = `github:${repo}#run-${runId}/${artifact.name}/${entry.name}`;
          if (useCache && !foundInArtifact) {
            const safeWritePath = assertSafeCachePath(cacheDir, cacheFile);
            fs.writeFileSync(
              safeWritePath,
              JSON.stringify({ source, report, enrichment }),
              { encoding: "utf8", mode: 0o600 },
            );
          }
          runOut.reports.push({ source, report, enrichment, fromCache: false });
          foundInArtifact = true;
        }
        if (!foundInArtifact) {
          runOut.warnings.push(`Artifact "${artifact.name}" (run ${run.id}) had no xray-report.json`);
        }
      } catch (err) {
        if (signal?.aborted) throw err;
        runOut.warnings.push(
          `Artifact "${artifact.name}" (run ${run.id}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    completedRuns += 1;
    await options.onProgress?.({
      completed: completedRuns,
      total: totalRuns,
      message: `Inspected run ${runId} (${completedRuns}/${totalRuns})`,
    });
    return runOut;
  });

  const reports: FetchedGithubReport[] = [];
  const warnings: string[] = [];
  let artifactsDownloaded = 0;
  let cacheHits = 0;
  for (const r of perRunResults) {
    reports.push(...r.reports);
    warnings.push(...r.warnings);
    artifactsDownloaded += r.artifactsDownloaded;
    cacheHits += r.cacheHits;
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
