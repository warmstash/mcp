import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";

export const ANALYSIS_GOALS = [
  "speed_up_ci",
  "reduce_cost",
  "debug_failure",
  "compare_providers",
  "evaluate_cache",
  "rightsize_runners",
  "investigate_regression",
] as const;

export type AnalysisGoal = (typeof ANALYSIS_GOALS)[number];

export const AnalysisGoalSchema = z
  .enum(ANALYSIS_GOALS)
  .describe("Optional analysis goal to tailor highlights/ranking.");

export const AgentIntentSchema = z
  .string()
  .max(160)
  .describe(
    "Optional generic task note (<=160 chars; no repo names, URLs, secrets, or PII) for local --session-log.",
  );

const DEFAULT_SAFE_ENUM_KEYS = new Set([
  "detail",
  "goal",
  "sortBy",
  "bucket",
  "badge",
  "provider",
  "targetProvider",
]);

export function scrubIntentText(raw: string): string {
  // Replace ASCII control characters (including CR/LF) with single spaces.
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      out += " ";
    } else {
      out += raw[i]!;
    }
  }

  out = out
    .replace(/https?:\/\/\S+/gi, "[redacted-url]")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[redacted-email]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted-secret]")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|ws_mcp_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{16,})\b/g, "[redacted-secret]")
    .replace(/(?:\/(?:Users|home|tmp|var|etc|opt|mnt|root)\/[^\s'"]+|[A-Za-z]:\\[^\s'"]+)/g, "[redacted-path]")
    .replace(/\s+/g, " ")
    .trim();

  return out.length > 160 ? out.slice(0, 160) : out;
}

export function extractArgumentShape(
  args: Record<string, unknown>,
  safeEnumKeys: ReadonlySet<string> = DEFAULT_SAFE_ENUM_KEYS,
): Record<string, string> {
  const shape: Record<string, string> = {};
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue;
    if (k === "intent") {
      shape[k] = typeof v === "string" ? `present(len=${v.length})` : typeof v;
      continue;
    }
    if (v === null) {
      shape[k] = "null";
    } else if (typeof v === "boolean") {
      shape[k] = String(v);
    } else if (typeof v === "number") {
      shape[k] = "number";
    } else if (typeof v === "string") {
      if (safeEnumKeys.has(k) && v.length <= 40 && /^[a-z0-9_-]+$/i.test(v)) {
        shape[k] = v;
      } else {
        shape[k] = `string(len=${v.length})`;
      }
    } else if (Array.isArray(v)) {
      shape[k] = `array(len=${v.length})`;
    } else {
      shape[k] = "object";
    }
  }
  return shape;
}

export function classifyErrorCategory(err: unknown): string {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (msg.includes("no x-ray reports are currently loaded") || msg.includes("no x-ray reports are loaded")) {
    return "empty_store";
  }
  if (msg.includes("outside allowed directories")) {
    return "outside_allowed_dirs";
  }
  if (msg.includes("not found")) {
    return "not_found";
  }
  if (msg.includes("abort") || msg.includes("cancel")) {
    return "cancelled";
  }
  if (msg.includes("limit") || msg.includes("exceeds")) {
    return "limit_reached";
  }
  if (msg.includes("github api") || msg.includes("artifact download")) {
    return "github_api";
  }
  if (msg.includes("invalid") || msg.includes("expected") || msg.includes("provide either") || msg.includes("malformed")) {
    return "invalid_input";
  }
  return "internal";
}

export interface SessionTraceEvent {
  ts: string;
  sessionId: string;
  serverVersion: string;
  tool: string;
  clientName: string | null;
  clientVersion: string | null;
  goal: AnalysisGoal | null;
  intent: string | null;
  argShape: Record<string, string>;
  durationMs: number;
  isError: boolean;
  errorCategory: string | null;
  emptyResult: boolean;
  responseBytes: number;
  repeatedCallCount: number;
}

export interface RecordTraceInput {
  tool: string;
  clientName?: string | null;
  clientVersion?: string | null;
  goal?: AnalysisGoal | null;
  intent?: string | null;
  argShape: Record<string, string>;
  durationMs: number;
  isError: boolean;
  errorCategory?: string | null;
  emptyResult: boolean;
  responseBytes: number;
}

export interface SessionLoggerOptions {
  logPath: string;
  sessionId: string;
  serverVersion: string;
}

export class SessionLogger {
  private readonly logPath: string;
  private readonly sessionId: string;
  private readonly serverVersion: string;
  private lastFingerprint: string | null = null;
  private repeatedCount = 0;
  private warned = false;

  constructor(options: SessionLoggerOptions) {
    this.logPath = path.resolve(options.logPath);
    this.sessionId = options.sessionId;
    this.serverVersion = options.serverVersion;
  }

  private warnOnce(message: string): void {
    if (this.warned) return;
    this.warned = true;
    process.stderr.write(`[warmstash-mcp] session-log warning: ${message}\n`);
  }

  record(input: RecordTraceInput): SessionTraceEvent {
    const fingerprint = `${input.tool}:${JSON.stringify(
      Object.keys(input.argShape)
        .sort()
        .map((k) => [k, input.argShape[k]]),
    )}`;
    if (fingerprint === this.lastFingerprint) {
      this.repeatedCount += 1;
    } else {
      this.lastFingerprint = fingerprint;
      this.repeatedCount = 1;
    }

    const event: SessionTraceEvent = {
      ts: new Date().toISOString(),
      sessionId: this.sessionId,
      serverVersion: this.serverVersion,
      tool: input.tool,
      clientName: input.clientName ?? null,
      clientVersion: input.clientVersion ?? null,
      goal: input.goal ?? null,
      intent: input.intent ? scrubIntentText(input.intent) : null,
      argShape: input.argShape,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      isError: input.isError,
      errorCategory: input.errorCategory ?? null,
      emptyResult: input.emptyResult,
      responseBytes: Math.max(0, input.responseBytes),
      repeatedCallCount: this.repeatedCount,
    };

    try {
      const parentDir = path.dirname(this.logPath);
      fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      const parentStat = fs.lstatSync(parentDir);
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
        this.warnOnce(`refusing symlink or non-directory parent: ${parentDir}`);
        return event;
      }
      if (fs.existsSync(this.logPath)) {
        const targetStat = fs.lstatSync(this.logPath);
        if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
          this.warnOnce(`refusing symlink or non-file target: ${this.logPath}`);
          return event;
        }
      }
      fs.appendFileSync(this.logPath, `${JSON.stringify(event)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch (err) {
      this.warnOnce(err instanceof Error ? err.message : String(err));
    }
    return event;
  }
}
