# WarmStash X-Ray MCP Rules

When answering questions about GitHub Actions CI speed, slow steps, runner sizing,
runner provider pricing/performance, CPU SKU variance, OOM failures, or cache ROI:

1. Use the `warmstash` MCP tools instead of guessing from workflow YAML alone.
2. Start by checking loaded reports with `list_reports`, or ingest data with
   `load_xray_reports` / `fetch_github_xray_reports`.
3. Clearly separate empirical measurements from modeled what-if projections.
4. Respect Amdahl ceilings and hard RAM/disk safety gates: never recommend scaling
   up cores for single-core or I/O-bound steps, never recommend downsizing into an
   OOM tier, and say honestly when caching will not meaningfully speed up a job.
