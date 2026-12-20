# `@warmstash/xray-mcp`

> **Status:** Private / closed-source during active development. A permissive open-source release is planned once the API and telemetry schema stabilize.

Model Context Protocol (MCP) server for deep analysis of [WarmStash X-Ray](https://github.com/warmstash/xray) CI flight-recorder reports (`xray-report.json`), multi-provider GitHub Actions runner comparisons, step-level bottleneck forensics, Amdahl-bounded machine rightsizing, and honest cache / [WarmStash](https://warmstash.com/) ROI analysis.

## Capabilities

- **In-Depth Build & Step Forensics:** Dissects hardware fingerprints, CPU SKU class/lottery spread, kernel advisories (including Linux `7.0.0`), storage topology (`/mnt` ephemeral NVMe, cross-device `/tmp`), 1 Hz concurrency histograms, memory trajectories (`MemUsed`, `Shmem`, `Dirty`, `Swap`, PSI), per-device disk I/O + `io_ms`, per-interface net RX/TX, grouped tool rollups, process spans, and trailing-10s failure autopsies.
- **Multi-Provider GitHub Runner Comparison:** Empirically compares loaded runs across providers/SKUs and models what-if latency and spend across **GitHub-Hosted** (x64 & ARM64), **Blacksmith**, **Namespace**, **WarpBuild**, **Ubicloud**, **RunsOn (AWS BYOC)**, **Depot**, **Tenki**, **Self-Hosted**, and historical **BuildJet** — plus a zero-migration **Stay on GitHub-Hosted + WarmStash Cache** option and a ready-to-paste matrix bake-off workflow using `warmstash/xray@v1`.
- **Physics-Grounded Machine Rightsizing:** Simulates smaller and larger vCPU/RAM tiers using 1 Hz concurrency traces, diminishing-returns multi-core scaling, Amdahl bounds on single-core/network/I/O phases, and **hard OOM/disk safety gates** (never recommends downsizing into a memory-constrained tier).
- **Honest Cache Forensics & WarmStash ROI:** Evaluates cache restore/save overhead, heavy `CacheSave` TX, uncached tool dirs (`.eslintcache`, `.next/cache`, `.turbo`, `target`, `ccache`), uniform git `mtime` resets with native compilers, disk unpack tax, and GitHub's 10 GB repo eviction cliff. Strictly bounded by Amdahl's law — when caching will not meaningfully move the needle, it says so honestly (`LOW_CACHE_IMPACT_FIX_OTHER_FIRST`). When upside is real, it computes tier ROI and emits ready-to-paste `warmstash/cache@v1` YAML and `npx @warmstash/init` commands.
- **Dual Transport:** Runs over `stdio` (default, zero stdout contamination) or localhost Streamable HTTP (`--http [port]`).
- **GitHub Artifact Ingestion:** Fetches X-Ray `.zip` artifacts directly from GitHub Actions runs (zero-dependency hardened PKZIP extractor), enriches with Jobs API `labels`, `runner_group_name`, and queue duration, and caches locally on disk.

## Quick Start

```bash
npm install
npm run build
npm run check
```

### CLI Options

```bash
warmstash-xray-mcp --reports ./xray-reports/        # pre-load local .json, .zip, or directory
warmstash-xray-mcp --reports a.json --reports b.zip # repeatable
warmstash-xray-mcp --http 3333                      # Streamable HTTP on http://127.0.0.1:3333/mcp
warmstash-xray-mcp --cache-dir ~/.cache/xray-mcp    # override GitHub artifact cache dir
```

Environment variables: `XRAY_MCP_REPORTS`, `XRAY_MCP_CACHE_DIR`, `GITHUB_TOKEN` (or `GH_TOKEN` / `gh auth token` CLI fallback).

## MCP Client Configuration

### Claude Desktop / Cursor / Windsurf / VS Code / Antigravity (`stdio`)

```json
{
  "mcpServers": {
    "warmstash-xray": {
      "command": "node",
      "args": [
        "/absolute/path/to/xray-mcp/dist/cli.js",
        "--reports",
        "/path/to/your/xray-reports"
      ],
      "env": {
        "GITHUB_TOKEN": "ghp_optional_read_only_actions_token"
      }
    }
  }
}
```

### Claude Code

```bash
claude mcp add warmstash-xray -- node /absolute/path/to/xray-mcp/dist/cli.js
```

## Tools (12)

| Tool | Purpose |
| :--- | :--- |
| `load_xray_reports` | Load local `.json`, `.zip`, directories, or inline JSON into the session store |
| `fetch_github_xray_reports` | Download X-Ray artifacts from GitHub Actions + Jobs API enrichment + disk cache |
| `list_reports` | List and filter loaded reports by provider, repo, workflow, job, SKU, or failed status |
| `analyze_build` | Deep single-report metadata, hardware, storage, vital signs, Amdahl, forensics, and findings |
| `analyze_steps` | Rank/filter steps or drill into one step's 1 Hz concurrency histogram, memory trajectory, and tools |
| `analyze_machine_sizing` | Simulate smaller/larger vCPU/RAM tiers with Amdahl scaling and hard OOM/disk safety gates |
| `compare_runner_providers` | Empirical + what-if comparison across runner providers + matrix bake-off YAML generator |
| `compare_runs` | SKU-normalized pair or cohort A/B diff with provider/kernel mismatch checks and attribution |
| `analyze_fleet` | Aggregate SKU lottery variance, provider/kernel mix, steal/OOM/failure rates, and chronic bottlenecks |
| `analyze_cache_opportunity` | Honest cache forensics, Amdahl-bounded WarmStash ROI, migration YAML, and `@warmstash/init` CLI |
| `generate_optimization_playbook` | Single deduplicated, dollar/time-ranked optimization plan across reliability, cache, sizing, and infra |
| `get_runner_catalog` | Inspect embedded runner provider tiers, pricing snapshot (`2026-12`), and CPU SKU profiles |

## Resources (4) & Prompts (4)

- **Resources:** `xray://reports`, `xray://report/{reportId}`, `xray://catalog/providers`, `xray://catalog/skus`
- **Prompts:** `ci-deep-dive`, `runner-provider-bakeoff`, `rightsize-ci-runners`, `cache-roi-audit`

## Security

See [SECURITY.md](SECURITY.md). All analysis runs locally against sanitized `xray-report.json` payloads.

## WarmStash Ecosystem

- [warmstash.com](https://warmstash.com/) — Fast copy-on-write caching for GitHub Actions
- [Workflow Migrator](https://warmstash.com/migrate/) · [Verified Benchmarks](https://warmstash.com/benchmarks/) · [Pricing](https://warmstash.com/pricing/)
- [`warmstash/xray`](https://github.com/warmstash/xray) · [`warmstash/cache`](https://github.com/warmstash/cache) · [`warmstash/init`](https://github.com/warmstash/init)

## License

Currently proprietary and closed-source — see [LICENSE](LICENSE).
