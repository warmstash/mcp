import * as crypto from "node:crypto";
import * as path from "node:path";
import type { LoadedReport, ReportEnrichment, XrayReport } from "../schema/xray.js";
import { detectProviderFromReport } from "../analysis/provider-catalog.js";

export interface AddReportOptions {
  source: string;
  report: XrayReport;
  alias?: string;
  enrichment?: ReportEnrichment;
}

export interface ListReportsFilter {
  provider?: string;
  repository?: string;
  workflow?: string;
  job?: string;
  sku?: string;
  failedOnly?: boolean;
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

function computeContentHash(report: XrayReport): string {
  const sig = JSON.stringify({
    repo: report.run_context.repository,
    run: report.run_context.run_id,
    attempt: report.run_context.run_attempt,
    job: report.run_context.job_name ?? report.run_context.job_id_hint,
    started: report.run_context.pre_started_at_utc,
    dur: report.run_context.job_duration_ms,
    cpu: report.hardware.cpu_model,
    steps: report.steps.length,
    samples: report.samples.length,
  });
  return crypto.createHash("sha256").update(sig).digest("hex").slice(0, 8);
}

function deriveReportId(report: XrayReport, source: string): string {
  const hash = computeContentHash(report);
  const rc = report.run_context;
  if (rc.repository && rc.run_id) {
    const repoSlug = slugify(rc.repository.replace("/", "-"));
    const jobSlug = slugify(rc.job_name ?? rc.job_id_hint ?? "job");
    return `${repoSlug}-run${rc.run_id}-${jobSlug}-${hash}`;
  }
  const baseName = path.basename(source.split("::")[0] ?? source, path.extname(source));
  return `${slugify(baseName || "xray-report")}-${hash}`;
}

export function isReportFailed(report: XrayReport, enrichment?: ReportEnrichment): boolean {
  if (report.failure_autopsy) return true;
  if (enrichment?.jobConclusion?.toLowerCase() === "failure") return true;
  return report.steps.some((s) => s.conclusion?.toLowerCase() === "failure");
}

const DEFAULT_MAX_REPORTS = 200;

export class ReportStore {
  private readonly items = new Map<string, LoadedReport>();
  private readonly aliases = new Map<string, string>();
  private readonly contentHashes = new Map<string, string>();
  private readonly maxReports: number;

  constructor(maxReports = DEFAULT_MAX_REPORTS) {
    this.maxReports = maxReports;
  }

  add(opts: AddReportOptions): { entry: LoadedReport; deduplicated: boolean } {
    const contentHash = computeContentHash(opts.report);
    const existingId = this.contentHashes.get(contentHash);
    if (existingId) {
      const existing = this.items.get(existingId);
      if (existing) {
        if (opts.alias && !existing.alias) {
          existing.alias = opts.alias;
          this.aliases.set(opts.alias, existing.id);
        }
        if (opts.enrichment) {
          existing.enrichment = { ...existing.enrichment, ...opts.enrichment };
        }
        return { entry: existing, deduplicated: true };
      }
    }

    if (this.items.size >= this.maxReports) {
      throw new Error(`Report store limit (${this.maxReports}) reached`);
    }

    const baseId = deriveReportId(opts.report, opts.source);
    let id = baseId;
    let suffix = 2;
    while (this.items.has(id)) {
      id = `${baseId}-${suffix}`;
      suffix += 1;
    }

    const entry: LoadedReport = {
      id,
      alias: opts.alias,
      source: opts.source,
      loadedAt: new Date().toISOString(),
      enrichment: opts.enrichment,
      report: opts.report,
    };

    this.items.set(id, entry);
    this.contentHashes.set(contentHash, id);
    if (opts.alias) {
      this.aliases.set(opts.alias, id);
    }
    return { entry, deduplicated: false };
  }

  get(idOrAlias: string): LoadedReport | undefined {
    const direct = this.items.get(idOrAlias);
    if (direct) return direct;
    const mapped = this.aliases.get(idOrAlias);
    if (mapped) return this.items.get(mapped);
    return undefined;
  }

  require(idOrAlias: string): LoadedReport {
    const entry = this.get(idOrAlias);
    if (!entry) {
      if (this.size === 0) {
        throw new Error(
          `Report "${idOrAlias}" not found because no X-Ray reports are loaded. Call fetch_warmstash_cloud_reports (after "npx @warmstash/mcp login"), fetch_github_xray_reports (repository: 'owner/repo'), or load_xray_reports (local .json/.zip/dir or inlineJson) first.`,
        );
      }
      const known = this.list().map((r) => r.id).slice(0, 8);
      throw new Error(
        `Report "${idOrAlias}" not found. Call list_reports to inspect all ${this.size} loaded report(s). Loaded IDs: ${known.join(", ")}`,
      );
    }
    return entry;
  }

  remove(idOrAlias: string): LoadedReport | undefined {
    const entry = this.get(idOrAlias);
    if (!entry) return undefined;
    this.items.delete(entry.id);
    for (const [alias, targetId] of this.aliases.entries()) {
      if (targetId === entry.id) {
        this.aliases.delete(alias);
      }
    }
    for (const [hash, targetId] of this.contentHashes.entries()) {
      if (targetId === entry.id) {
        this.contentHashes.delete(hash);
      }
    }
    return entry;
  }

  removeMany(ids?: string[]): { removedIds: string[]; notFound: string[] } {
    if (!ids || ids.length === 0) {
      const removedIds = Array.from(this.items.keys());
      this.clear();
      return { removedIds, notFound: [] };
    }
    const removedIds: string[] = [];
    const notFound: string[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const removed = this.remove(id);
      if (removed) {
        removedIds.push(removed.id);
      } else {
        notFound.push(id);
      }
    }
    return { removedIds, notFound };
  }

  resolveMany(ids?: string[]): LoadedReport[] {
    if (!ids || ids.length === 0) {
      return this.list();
    }
    return ids.map((id) => this.require(id));
  }

  list(filter?: ListReportsFilter): LoadedReport[] {
    const all = Array.from(this.items.values());
    if (!filter) return all;
    return all.filter((entry) => {
      const r = entry.report;
      if (filter.provider) {
        const det = detectProviderFromReport(r, entry.enrichment);
        if (det.provider.toLowerCase() !== filter.provider.toLowerCase()) return false;
      }
      if (filter.repository) {
        const repo = (r.run_context.repository ?? "").toLowerCase();
        if (!repo.includes(filter.repository.toLowerCase())) return false;
      }
      if (filter.workflow) {
        const wf = (r.run_context.workflow ?? "").toLowerCase();
        if (!wf.includes(filter.workflow.toLowerCase())) return false;
      }
      if (filter.job) {
        const jn = (r.run_context.job_name ?? r.run_context.job_id_hint ?? "").toLowerCase();
        if (!jn.includes(filter.job.toLowerCase())) return false;
      }
      if (filter.sku) {
        const sku = (r.hardware.cpu_sku_key ?? r.hardware.cpu_model).toLowerCase();
        if (!sku.includes(filter.sku.toLowerCase())) return false;
      }
      if (filter.failedOnly && !isReportFailed(r, entry.enrichment)) {
        return false;
      }
      return true;
    });
  }

  get size(): number {
    return this.items.size;
  }

  clear(): void {
    this.items.clear();
    this.aliases.clear();
    this.contentHashes.clear();
  }

  /** Creates an isolated store seeded with independent copies of current entries. */
  clone(): ReportStore {
    const copy = new ReportStore(this.maxReports);
    for (const [id, entry] of this.items.entries()) {
      copy.items.set(id, { ...entry });
    }
    for (const [alias, id] of this.aliases.entries()) {
      copy.aliases.set(alias, id);
    }
    for (const [hash, id] of this.contentHashes.entries()) {
      copy.contentHashes.set(hash, id);
    }
    return copy;
  }
}
