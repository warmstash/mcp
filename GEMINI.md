# WarmStash X-Ray MCP Guidance

When diagnosing GitHub Actions latency, runner sizing, CPU SKU lottery spread,
OOM failures, runner provider comparisons, or cache ROI:

1. Use the `warmstash` MCP tools instead of guessing from workflow YAML.
2. Inspect loaded runs with `list_reports`, or ingest via `load_xray_reports`
   (local `.json`/`.zip`/directory or raw JSON string) or `fetch_github_xray_reports`.
3. Distinguish empirical observations from modeled what-if projections.
4. Honor Amdahl ceilings and hard RAM/disk safety gates: never advise extra cores
   for single-core or I/O-bound phases, never advise downsizing into an OOM tier,
   and state plainly when caching will not move the needle.
