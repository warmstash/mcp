import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { validateRemoteUrl } from "./github.js";

export const DEFAULT_WARMSTASH_CLOUD_URL = "https://app.warmstash.com";
export const CLOUD_TOKEN_SETUP_URL = "https://app.warmstash.com/settings#mcp";
export const GITHUB_APP_INSTALL_URL = "https://github.com/apps/warmstash/installations/new";

export interface SavedCloudCredentials {
  cloudUrl: string;
  token: string;
  userLogin?: string;
  ownerId?: string;
  ownerLogin?: string;
  savedAt: string;
}

export interface CloudWhoami {
  user_id: number;
  user_login: string;
  owner_id: string;
  owner_login: string;
  is_org_admin: boolean;
  scopes: string[];
  token_id: string | null;
  expires_at: number | null;
}

export function resolveCredentialsPath(): string {
  const override = process.env["WARMSTASH_MCP_CREDENTIALS_PATH"]?.trim();
  if (override) {
    return path.resolve(override);
  }
  const xdg = process.env["XDG_CONFIG_HOME"]?.trim();
  const base = xdg || path.join(os.homedir(), ".config");
  return path.join(base, "warmstash", "credentials.json");
}

export function loadCloudCredentials(): SavedCloudCredentials | null {
  const credPath = resolveCredentialsPath();
  if (!fs.existsSync(credPath)) {
    return null;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(credPath, "utf8")) as Partial<SavedCloudCredentials>;
    if (typeof raw.token !== "string" || !raw.token.trim()) {
      return null;
    }
    const cloudUrl =
      typeof raw.cloudUrl === "string" && raw.cloudUrl.trim()
        ? raw.cloudUrl.trim().replace(/\/+$/, "")
        : DEFAULT_WARMSTASH_CLOUD_URL;
    return {
      cloudUrl,
      token: raw.token.trim(),
      userLogin: typeof raw.userLogin === "string" ? raw.userLogin : undefined,
      ownerId: typeof raw.ownerId === "string" ? raw.ownerId : undefined,
      ownerLogin: typeof raw.ownerLogin === "string" ? raw.ownerLogin : undefined,
      savedAt: typeof raw.savedAt === "string" ? raw.savedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function saveCloudCredentials(creds: SavedCloudCredentials): string {
  const credPath = resolveCredentialsPath();
  const dir = path.dirname(credPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify(
    {
      ...creds,
      cloudUrl: creds.cloudUrl.trim().replace(/\/+$/, ""),
      token: creds.token.trim(),
      savedAt: creds.savedAt || new Date().toISOString(),
    },
    null,
    2,
  )}\n`;
  fs.writeFileSync(credPath, payload, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(credPath, 0o600);
  } catch {
    // Ignore chmod failures on non-POSIX filesystems.
  }
  return credPath;
}

export function clearCloudCredentials(): { removed: boolean; path: string } {
  const credPath = resolveCredentialsPath();
  if (!fs.existsSync(credPath)) {
    return { removed: false, path: credPath };
  }
  fs.unlinkSync(credPath);
  return { removed: true, path: credPath };
}

export function resolveCloudConfig(overrides?: {
  cloudUrl?: string;
  token?: string;
}): {
  cloudUrl: string;
  token: string | null;
  tokenSource: "override" | "env" | "credentials" | "none";
} {
  const saved = loadCloudCredentials();
  const cloudUrl = (
    overrides?.cloudUrl?.trim() ||
    process.env["WARMSTASH_CLOUD_URL"]?.trim() ||
    saved?.cloudUrl ||
    DEFAULT_WARMSTASH_CLOUD_URL
  ).replace(/\/+$/, "");

  const overrideTok = overrides?.token?.trim();
  if (overrideTok) {
    return { cloudUrl, token: overrideTok, tokenSource: "override" };
  }
  const envTok = process.env["WARMSTASH_TOKEN"]?.trim();
  if (envTok) {
    return { cloudUrl, token: envTok, tokenSource: "env" };
  }
  if (saved?.token) {
    return { cloudUrl, token: saved.token, tokenSource: "credentials" };
  }
  return { cloudUrl, token: null, tokenSource: "none" };
}

export async function verifyCloudWhoami(
  cloudUrl: string,
  token: string,
  signal?: AbortSignal,
): Promise<CloudWhoami> {
  const trimmedBase = cloudUrl.trim().replace(/\/+$/, "");
  const target = await validateRemoteUrl(`${trimmedBase}/api/mcp/whoami`, "WarmStash Cloud");
  const resp = await fetch(target.toString(), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token.trim()}`,
      Accept: "application/json",
    },
    redirect: "manual",
    signal,
  });
  if (resp.status >= 300 && resp.status < 400) {
    throw new Error(
      `WarmStash Cloud returned unexpected redirect (HTTP ${resp.status}); refusing to forward credentials.`,
    );
  }
  if (resp.status === 401) {
    throw new Error(
      `WarmStash Cloud authentication failed (HTTP 401). Run "npx @warmstash/mcp login" or create a read-only token at ${CLOUD_TOKEN_SETUP_URL}.`,
    );
  }
  if (!resp.ok) {
    throw new Error(`WarmStash Cloud whoami failed (HTTP ${resp.status}).`);
  }
  const parsed = (await resp.json()) as Partial<CloudWhoami>;
  if (
    typeof parsed.owner_id !== "string" ||
    typeof parsed.owner_login !== "string" ||
    typeof parsed.user_login !== "string"
  ) {
    throw new Error("WarmStash Cloud whoami returned unexpected response shape.");
  }
  return {
    user_id: typeof parsed.user_id === "number" ? parsed.user_id : 0,
    user_login: parsed.user_login,
    owner_id: parsed.owner_id,
    owner_login: parsed.owner_login,
    is_org_admin: Boolean(parsed.is_org_admin),
    scopes: Array.isArray(parsed.scopes) ? parsed.scopes.filter((s): s is string => typeof s === "string") : [],
    token_id: typeof parsed.token_id === "string" ? parsed.token_id : null,
    expires_at: typeof parsed.expires_at === "number" ? parsed.expires_at : null,
  };
}
