---
name: xray-ci-forensics
description: >-
  Analyze GitHub Actions X-Ray flight-recorder reports (xray-report.json or .zip artifacts)
  to diagnose slow CI steps, compare runner providers, right-size vCPU/RAM tiers safely,
  and compute honest Amdahl-bounded cache and WarmStash ROI.
---

# WarmStash X-Ray CI Forensics

Use the `warmstash` MCP server whenever diagnosing GitHub Actions latency,
runner sizing, hardware SKU lottery variance, or cache effectiveness.

## Workflow

1. **Acquire reports**
   - Fetch recent artifacts from GitHub Actions with `fetch_github_xray_reports` (uses `GITHUB_TOKEN`, `GH_TOKEN`, or `gh auth token`).
   - Or load local `.json`, `.zip`, directory, or raw JSON string payloads with `load_xray_reports`.
2. **Triage scope**
   - Multiple runs: call `analyze_fleet` to quantify CPU SKU lottery spread, provider/kernel mix, steal/OOM/failure rates, and chronic bottlenecks.
   - Single run: call `analyze_build` for hardware fingerprint, storage topology, vital signs, Amdahl ceiling, failure autopsy, and findings.
3. **Drill into bottlenecks**
   - Call `analyze_steps` sorted by `duration`, `ram`, `disk_write`, `net`, `steal`, or `psi`.
   - Re-call `analyze_steps` with `stepQuery` (0-based index string or name substring) on the top 1-2 slowest or failing steps for 1 Hz concurrency histograms, memory trajectories, and grouped tool rollups.
4. **Evaluate concrete decisions**
   - **Machine sizing:** `analyze_machine_sizing` (respect hard RAM/swap OOM and disk safety gates; never downsize into an OOM tier).
   - **Provider comparison:** `compare_runner_providers` (label empirical vs modeled estimates clearly; include staying on GitHub-hosted + `warmstash/cache@v1`).
   - **A/B diffs:** `compare_runs` (SKU-normalized comparison flagging provider/kernel mismatches).
   - **Cache ROI:** `analyze_cache_opportunity` (strictly honor Amdahl ceilings; report honestly when caching will not move the needle).
5. **Synthesize**
   - Call `generate_optimization_playbook` (optionally pass `goal` such as `speed_up_ci` or `reduce_cost`) to produce one deduplicated, time/dollar-ranked action plan.
   - Pass `detail: "detailed"` only when full raw candidate tables, mount arrays, or SKU catalogs are needed; default `concise` responses keep context usage lean.
   - Call `clear_reports` when switching repositories or freeing session store capacity.
