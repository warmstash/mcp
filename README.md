# `@warmstash/mcp`

[![WarmStash MCP server](https://glama.ai/mcp/servers/warmstash/mcp/badges/score.svg)](https://glama.ai/mcp/servers/warmstash/mcp)

Model Context Protocol (MCP) server and companion agent skill for deep analysis of [WarmStash X-Ray](https://github.com/warmstash/xray) CI flight-recorder reports (`xray-report.json`), multi-provider GitHub Actions runner comparisons, step-level bottleneck forensics, Amdahl-bounded machine rightsizing, and honest cache ROI analysis.

> **Companion to WarmStash Cloud:** Configure `warmstash/xray@v1` with job-level `permissions: { contents: read, actions: read, id-token: write }` and install the read-only WarmStash GitHub App (strictly `Metadata: Read-only` — zero source code, zero build logs, zero artifacts, zero secrets, zero write access) at [app.warmstash.com/xray](https://app.warmstash.com/xray) ([install App](https://github.com/apps/warmstash/installations/new)) for continuous 30-day fleet trends, unmonitored repository coverage, interactive 1 Hz timelines, and 1-click Cache admission. Authenticate once with `npx @warmstash/mcp login` to query up to 90 days of verified reports directly via `fetch_warmstash_cloud_reports` (zero GitHub Artifacts required).

## Capabilities

- **In-Depth Build & Step Forensics:** Dissects hardware fingerprints, CPU SKU class/lottery spread, kernel advisories (including Linux `7.0.0`), storage topology (`/mnt` ephemeral NVMe, cross-device `/tmp`), 1 Hz concurrency histograms, memory trajectories (`MemUsed`, `Shmem`, `Dirty`, `Swap`, PSI), per-device disk I/O + `io_ms`, per-interface net RX/TX, grouped tool rollups, process spans, and trailing-10s failure autopsies.
- **Multi-Provider GitHub Runner Comparison:** Empirically compares loaded runs across providers/SKUs and models what-if latency and spend across **GitHub-Hosted** (x64 & ARM64), **Blacksmith**, **Namespace**, **WarpBuild**, **Ubicloud**, **RunsOn (AWS BYOC)**, **Depot**, **Tenki**, **Self-Hosted**, and historical **BuildJet** — plus a ready-to-paste matrix bake-off workflow using `warmstash/xray@v1`.
- **Physics-Grounded Machine Rightsizing:** Simulates smaller and larger vCPU/RAM tiers using 1 Hz concurrency traces, diminishing-returns multi-core scaling, Amdahl bounds on single-core/network/I/O phases, and **hard OOM/disk safety gates** (never recommends downsizing into a memory-constrained tier).
- **Honest Cache Forensics & ROI Analysis:** Evaluates cache restore/save overhead, heavy `CacheSave` TX, uncached tool dirs (`.eslintcache`, `.next/cache`, `.turbo`, `target`, `ccache`), uniform git `mtime` resets with native compilers, disk unpack tax, and GitHub's 10 GB repo eviction cliff. Strictly bounded by Amdahl's law — when caching will not meaningfully move the needle, it says so honestly (`LOW_CACHE_IMPACT_FIX_OTHER_FIRST`).
- **Dual Transport:** Runs over `stdio` (default, zero stdout contamination) or localhost Streamable HTTP (`--http [port]`).
- **WarmStash Cloud Sync (Recommended):** Authenticate once with `npx @warmstash/mcp login` (or `WARMSTASH_TOKEN` from [app.warmstash.com/settings#mcp](https://app.warmstash.com/settings#mcp)) and call `fetch_warmstash_cloud_reports` to query up to 90 days of verified org X-Ray runs and `Metadata: Read-only` repository coverage with zero GitHub Artifacts required.
- **GitHub Artifact Ingestion (Fallback):** Fetches X-Ray `.zip` artifacts directly from GitHub Actions runs (zero-dependency hardened PKZIP extractor), enriches with Jobs API `labels`, `runner_group_name`, and queue duration, and caches locally on disk.

## Data Handling & Privacy

- **100% local execution:** Runs on your machine over `stdio` (or loopback-only Streamable HTTP when `--http` is passed) on Node.js 20+ under Apache-2.0.
- **No required sign-up or telemetry:** Requires no WarmStash account or environment variables for local analysis, and sends zero telemetry or unrequested report data to WarmStash servers.
- **Opt-in WarmStash Cloud read-only access:** Calling `fetch_warmstash_cloud_reports` (after explicit `npx @warmstash/mcp login` or setting `WARMSTASH_TOKEN`) performs read-only queries against `app.warmstash.com` to fetch up to 90 days of verified X-Ray reports and repository coverage.
- **GitHub access only on request:** Calling `fetch_github_xray_reports` fetches workflow run metadata and X-Ray `.zip` artifacts directly from GitHub (`api.github.com` and `*.githubusercontent.com`) using your existing local `gh auth token` session or an optional read-only token (`GITHUB_TOKEN` / `GH_TOKEN`). Local `.json`/`.zip` files need no network access.
- **Opt-in local diagnostics:** `--session-log` / `WARMSTASH_MCP_SESSION_LOG` writes scrubbed JSONL traces solely to a local file path you choose.

## Quick Start

```bash
npm install
npm run build
npm run check
```

### CLI Options

```bash
warmstash-mcp login                            # browser login to app.warmstash.com (or --token <ws_mcp_...>)
warmstash-mcp status                           # verify WarmStash Cloud token & org scope
warmstash-mcp logout                           # remove saved credentials
warmstash-mcp --reports ./xray-reports/        # pre-load local .json, .zip, or directory
warmstash-mcp --reports a.json --reports b.zip # repeatable
warmstash-mcp --http 3333                      # Streamable HTTP on http://127.0.0.1:3333/mcp (Bearer token printed to stderr)
warmstash-mcp --http 3333 --http-token "$TOK" --allowed-origin http://127.0.0.1:5173
warmstash-mcp --http 3333 --http-session-ttl-ms 1800000 # idle session eviction timeout (default 30 min)
warmstash-mcp --session-log ./mcp-trace.jsonl  # opt-in local-only JSONL diagnostics (zero network egress)
warmstash-mcp --cache-dir ~/.cache/warmstash-mcp # override GitHub artifact cache dir
```

Environment variables: `WARMSTASH_TOKEN` (read-only token for `fetch_warmstash_cloud_reports`), `WARMSTASH_CLOUD_URL` (default `https://app.warmstash.com`), `WARMSTASH_MCP_CREDENTIALS_PATH`, `WARMSTASH_MCP_REPORTS` (fallback `XRAY_MCP_REPORTS`), `WARMSTASH_MCP_ALLOWED_DIRS`, `WARMSTASH_MCP_HTTP_TOKEN` (explicit Bearer token for `--http`, min 16 chars; auto-generated and printed to stderr when omitted), `WARMSTASH_MCP_HTTP_SESSION_TTL_MS` (idle HTTP session timeout in ms, default `1800000`), `WARMSTASH_MCP_ALLOWED_ORIGINS` (comma-separated exact localhost CORS origins allowed by `--http`; cross-origin requests are denied by default), `WARMSTASH_MCP_SESSION_LOG` (opt-in local-only JSONL diagnostic trace path; zero telemetry leaves your machine), `WARMSTASH_MCP_CACHE_DIR` (fallback `XRAY_MCP_CACHE_DIR`), `GITHUB_TOKEN` (or `GH_TOKEN` / `gh auth token` CLI fallback).

## One-Click & Local Install

[![Install in Cursor](https://img.shields.io/badge/Cursor-Install_MCP-000000?style=flat-square&logo=cursor)](cursor://anysphere.cursor-deeplink/mcp/install?name=warmstash&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkB3YXJtc3Rhc2gvbWNwIl19)
[![Install in VS Code](https://img.shields.io/badge/VS_Code-Install_MCP-007ACC?style=flat-square&logo=visualstudiocode)](vscode:mcp/install?%7B%22name%22%3A%22warmstash%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40warmstash%2Fmcp%22%5D%7D)

### Agent Skill (`skills.sh`)

Install the `xray-ci-forensics` companion skill into your agent harness:

```bash
npx skills add warmstash/mcp
# Or target the skill directly
npx skills add warmstash/mcp --skill xray-ci-forensics
```

### Built-In Multi-Agent Installer (recommended)

Auto-detects installed agents (Antigravity, Claude Code, OpenAI Codex, Cursor, VS Code, Gemini CLI, Windsurf, Claude Desktop) and safely merges local `stdio` config without clobbering existing entries:

```bash
# User-scope install across detected agents
npx -y @warmstash/mcp install

# Project-scope team setup (.mcp.json, .vscode/mcp.json, .codex/config.toml, .agents/plugins/warmstash/)
npx -y @warmstash/mcp install --project

# Local checkout install (points agents directly at dist/cli.mjs)
node /absolute/path/to/mcp/dist/cli.mjs install --local
```

Supported flags: `--client <id|csv|all>`, `--scope <user|project>`, `--project`, `--local`, `--reports <path>` (repeatable), `--cwd <dir>`, `--dry-run`, `--uninstall`, `--json`.

### Manual Setup by Agent / Provider

#### Antigravity

Project plugin (team-shared): `.agents/plugins/warmstash/` (or run `warmstash-mcp install --project --client antigravity`).
Global config (`~/.gemini/config/mcp_config.json`):

```json
{
  "mcpServers": {
    "warmstash": {
      "command": "npx",
      "args": ["-y", "@warmstash/mcp"]
    }
  }
}
```

#### Claude Code (CLI, Plugin Marketplace, or `.mcp.json`)

```bash
# One-step plugin + companion skill install from this repo
/plugin install warmstash --marketplace warmstash/mcp

# Or add the marketplace explicitly, then install
/plugin marketplace add warmstash/mcp
/plugin install warmstash@warmstash

# Or standalone MCP CLI install
claude mcp add warmstash -- npx -y @warmstash/mcp
```

Project-scoped `.mcp.json`:

```json
{
  "mcpServers": {
    "warmstash": {
      "command": "npx",
      "args": ["-y", "@warmstash/mcp"]
    }
  }
}
```

#### OpenAI Codex (CLI & IDE)

```bash
codex mcp add warmstash -- npx -y @warmstash/mcp
```

Or in `~/.codex/config.toml` / `.codex/config.toml`:

```toml
[mcp_servers.warmstash]
command = "npx"
args = ["-y", "@warmstash/mcp"]
```

#### Gemini CLI

```bash
gemini extensions install https://github.com/warmstash/mcp
```

#### Cursor (`.cursor/mcp.json` / `~/.cursor/mcp.json`) & Windsurf (`~/.codeium/windsurf/mcp_config.json`)

```json
{
  "mcpServers": {
    "warmstash": {
      "command": "npx",
      "args": ["-y", "@warmstash/mcp"]
    }
  }
}
```

GitHub artifact fetching is optional and automatically uses your local `gh auth token` session, or an optional read-only `GITHUB_TOKEN` / `GH_TOKEN` environment variable (`actions:read`).

#### VS Code / GitHub Copilot (`.vscode/mcp.json`)

Note that VS Code uses `"servers"` (not `"mcpServers"`) and `"type": "stdio"`:

```json
{
  "servers": {
    "warmstash": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@warmstash/mcp"]
    }
  }
}
```

#### Claude Desktop (`.mcpb` bundle or JSON)

Build a single-file desktop extension bundle with `npm run pack:mcpb` (`dist/warmstash-mcp.mcpb`), or add the `mcpServers` block above to `claude_desktop_config.json`.

### Local Checkout Config (`stdio`)

```json
{
  "mcpServers": {
    "warmstash": {
      "command": "node",
      "args": [
        "/absolute/path/to/mcp/dist/cli.mjs",
        "--reports",
        "/path/to/your/xray-reports"
      ]
    }
  }
}
```

To fetch private or rate-limited GitHub Actions artifacts, authenticate with `gh auth login` or set an optional read-only `GITHUB_TOKEN` / `GH_TOKEN` (`actions:read`) in your shell environment.

### Docker (Docker Hub — zero Node install)

Multi-arch (`linux/amd64`, `linux/arm64`) non-root `node:20-alpine` image published at [hub.docker.com/r/boazberman/warmstash-mcp](https://hub.docker.com/r/boazberman/warmstash-mcp) with embedded SBOM and provenance:

```bash
docker run -i --rm boazberman/warmstash-mcp
```

MCP client config (`stdio`):

```json
{
  "mcpServers": {
    "warmstash": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "boazberman/warmstash-mcp"]
    }
  }
}
```

Docker Desktop MCP Toolkit (custom OCI catalog):

```bash
docker mcp catalog create boazberman/warmstash-mcp --title "WarmStash MCP"
docker mcp catalog server add boazberman/warmstash-mcp --server docker://boazberman/warmstash-mcp:latest
```

## Tools (14)

| Tool | Purpose |
| :--- | :--- |
| `load_xray_reports` | Load local `.json`, `.zip`, directories, or inline JSON into the session store |
| `fetch_warmstash_cloud_reports` | Query up to 90 days of verified org X-Ray reports and `Metadata: Read-only` repository coverage from WarmStash Cloud (zero GitHub Artifacts) |
| `fetch_github_xray_reports` | Download X-Ray artifacts from GitHub Actions + Jobs API enrichment + disk cache (with progress & cancellation) |
| `list_reports` | List and filter loaded reports with `limit`/`offset` pagination |
| `clear_reports` | Remove specific report IDs/aliases or clear the entire session store |
| `analyze_build` | Deep single-report metadata, hardware, storage, vital signs, Amdahl, forensics, and findings (`detail`: `concise`/`detailed`) |
| `analyze_steps` | Rank/filter steps or drill into one step's 1 Hz concurrency histogram, memory trajectory, and bounded tool/span rollups |
| `analyze_machine_sizing` | Simulate smaller/larger vCPU/RAM tiers with Amdahl scaling and hard OOM/disk safety gates (`detail`: `concise`/`detailed`) |
| `compare_runner_providers` | Empirical + what-if comparison across runner providers; optional matrix bake-off YAML (`includeBenchmarkWorkflow`) |
| `compare_runs` | SKU-normalized pair or cohort A/B diff with provider/kernel mismatch checks and attribution |
| `analyze_fleet` | Aggregate SKU lottery variance, provider/kernel mix, steal/OOM/failure rates, and chronic bottlenecks (`detail`: `concise`/`detailed`) |
| `analyze_cache_opportunity` | Honest cache forensics and Amdahl-bounded savings analysis (`detail`: `concise`/`detailed`) |
| `generate_optimization_playbook` | Single deduplicated, impact-ranked optimization plan (supports optional `goal` ranking preference) |
| `get_runner_catalog` | Inspect embedded runner provider tiers, pricing snapshot (`2026-12`), and optional CPU SKU profiles (`detail`: `concise`/`detailed`) |

Analysis tools accept optional `goal` (closed enum used to tailor highlights/playbook ranking) and `intent` (short generic task summary, scrubbed before writing to opt-in local `--session-log` JSONL). Nothing is uploaded over the network.

## Resources (4) & Prompts (4)

- **Resources:** `xray://reports`, `xray://report/{reportId}`, `xray://catalog/providers`, `xray://catalog/skus`
- **Prompts:** `ci-deep-dive`, `runner-provider-bakeoff`, `rightsize-ci-runners`, `cache-roi-audit`

## Security

See [SECURITY.md](SECURITY.md). All analysis runs locally against sanitized `xray-report.json` payloads.

## WarmStash X-Ray & MCP

- [warmstash.com/mcp](https://warmstash.com/mcp/) — Documentation and overview for `@warmstash/mcp`
- [Verified Benchmarks](https://warmstash.com/benchmarks/) · [Privacy Policy](https://warmstash.com/privacy/) · [Terms of Service](https://warmstash.com/terms/)
- [`warmstash/xray`](https://github.com/warmstash/xray) · [`warmstash/mcp`](https://github.com/warmstash/mcp)

## License

Apache-2.0 — see [LICENSE](LICENSE).
