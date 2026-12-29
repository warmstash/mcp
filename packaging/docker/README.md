# WarmStash MCP Server

Local MCP server for WarmStash CI forensics, runner comparison, rightsizing, and cache ROI.

Deep forensic analysis of [WarmStash X-Ray](https://github.com/warmstash/xray) GitHub Actions flight-recorder reports (`xray-report.json`): step-level bottleneck drilling, 1 Hz CPU/memory/PSI/IO traces, runner provider comparisons, Amdahl-bounded machine rightsizing with OOM/disk safety gates, and honest cache ROI. Syncs verified reports from WarmStash Cloud (up to 90 days, zero GitHub Artifacts) or ingests X-Ray report artifacts directly from GitHub Actions runs. **14 tools (10 read-only)**, runs locally over `stdio`, zero telemetry uploaded, non-root `node:20-alpine` image (`linux/amd64` and `linux/arm64`).

- **Docs:** [warmstash.com/mcp](https://warmstash.com/mcp/)
- **Source:** [github.com/warmstash/mcp](https://github.com/warmstash/mcp)
- **Companion Action:** [WarmStash X-Ray](https://github.com/warmstash/xray) ([GitHub Marketplace](https://github.com/marketplace/actions/warmstash-x-ray))
- **Website:** [warmstash.com](https://warmstash.com/)
- **Official MCP Registry:** `io.github.warmstash/mcp`

## Quick Run

```bash
# Minimal local stdio run (no credentials or required env vars)
docker run -i --rm boazberman/warmstash-mcp

# Pre-load local X-Ray reports from a host directory
docker run -i --rm \
  -v /path/to/xray-reports:/reports:ro \
  boazberman/warmstash-mcp --reports /reports

# Optional read-only token for fetch_warmstash_cloud_reports (from app.warmstash.com/settings#mcp)
docker run -i --rm \
  -e WARMSTASH_TOKEN \
  boazberman/warmstash-mcp

# Optional read-only token for fetch_github_xray_reports
docker run -i --rm \
  -e GITHUB_TOKEN \
  boazberman/warmstash-mcp
```

## MCP Client Config (`stdio`)

Works with Claude Code, Cursor, VS Code, Claude Desktop, and any stdio MCP client:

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

## Docker Desktop MCP Toolkit

Add the published OCI image to a custom local catalog:

```bash
docker mcp catalog create boazberman/warmstash-mcp --title "WarmStash MCP"
docker mcp catalog server add boazberman/warmstash-mcp --server docker://boazberman/warmstash-mcp:latest
```

## Tools (14)

| Tool | Purpose |
| :--- | :--- |
| `load_xray_reports` | Load local `.json`, `.zip`, directories, or inline JSON reports into the session store |
| `fetch_warmstash_cloud_reports` | Query up to 90 days of verified org X-Ray reports and `Metadata: Read-only` repository coverage from WarmStash Cloud |
| `fetch_github_xray_reports` | Download X-Ray artifacts from GitHub Actions with Jobs API enrichment and local disk cache |
| `list_reports` | List and filter loaded reports by provider, repo, workflow, job, SKU, or failed status (paginated) |
| `clear_reports` | Remove specific report IDs/aliases or clear the entire session store |
| `analyze_build` | Deep single-report metadata, hardware, storage, vital signs, Amdahl ceiling, forensics, and findings |
| `analyze_steps` | Rank/filter steps or drill into one step's 1 Hz concurrency histogram, memory trajectory, and tools |
| `analyze_machine_sizing` | Simulate smaller/larger vCPU/RAM tiers with Amdahl scaling and hard OOM/disk safety gates |
| `compare_runner_providers` | Empirical and what-if comparison across runner providers plus matrix bake-off YAML generation |
| `compare_runs` | SKU-normalized pair or cohort A/B diff with provider/kernel mismatch checks and attribution |
| `analyze_fleet` | Aggregate SKU lottery variance, provider/kernel mix, steal/OOM/failure rates, and chronic bottlenecks |
| `analyze_cache_opportunity` | Honest cache forensics and Amdahl-bounded cache ROI analysis |
| `generate_optimization_playbook` | Single deduplicated, dollar/time-ranked optimization plan across reliability, cache, sizing, and infra |
| `get_runner_catalog` | Inspect embedded runner provider tiers, pricing snapshot, and CPU SKU profiles |

## License & Security

- **License:** Apache-2.0 — see [LICENSE](https://github.com/warmstash/mcp/blob/main/LICENSE).
- **Security:** Report issues to `support@warmstash.com` or see [SECURITY.md](https://github.com/warmstash/mcp/blob/main/SECURITY.md).
