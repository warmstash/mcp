# Architecture (`@warmstash/mcp`)

## Overview

`@warmstash/mcp` is a pure TypeScript (ESM, strict mode) MCP server built on `@modelcontextprotocol/sdk` and `zod` with **zero additional runtime dependencies** (built-in `node:zlib`, `node:http`, `node:fs`, `node:crypto`, and native `fetch`).

```text
src/
├── schema/
│   ├── xray.ts                    # Canonical xray-report.json v1.0 Zod schemas (incl. runner provider fields)
│   └── outputs.ts                 # Strict flat outputSchema definitions for all 13 MCP tools
├── telemetry/
│   └── session-logger.ts          # Opt-in local-only JSONL diagnostics, goal enum, and intent scrubber
├── ingest/
│   ├── zip.ts                     # Hardened zero-dep PKZIP extractor (Store + Deflate, zip-slip & size caps)
│   ├── loader.ts                  # Local .json / .zip / recursive directory / inline JSON loader
│   ├── github.ts                  # GitHub Actions artifacts + Jobs API enrichment + local disk cache
│   └── store.ts                   # Content-hashed deduplicating in-memory session store
├── analysis/
│   ├── cpu-skus.ts                # CI CPU SKU profiles & relative single/multi-thread indices
│   ├── provider-catalog.ts        # Versioned runner provider catalog, detection, and billing math
│   ├── build-analyzer.ts          # Single-report vital signs, Amdahl ceiling, forensics, health
│   ├── step-analyzer.ts           # Step ranking/filtering + 1 Hz concurrency/memory drill-down
│   ├── rightsizing-engine.ts      # Smaller/larger runner simulator with hard OOM & disk safety gates
│   ├── provider-comparator.ts     # Empirical + modeled provider comparison & bake-off YAML generator
│   ├── report-diff.ts             # SKU-normalized pair/cohort A/B diff & attribution
│   ├── fleet-analyzer.ts          # Fleet SKU lottery spread, health rates, chronic bottlenecks
│   ├── cache-advisor.ts           # Honest Amdahl-bounded cache forensics & WarmStash ROI engine
│   ├── optimization-playbook.ts   # Deduplicated impact-ranked optimization plan
│   └── format.ts                  # Dual Markdown + structuredContent response helpers
├── server.ts                      # McpServer registering 13 tools, 4 resources, 4 prompts, completions, and logging
├── cli.ts                         # Dual-transport CLI (stdio default, --http [port], --http-session-ttl-ms, --session-log)
└── index.ts                       # Library exports
```

## Multi-Provider Support Alignment

Companion branch `feat/runner-provider-support` in `warmstash/xray` adds additive, backward-compatible `schema_version: "1.0"` fields (`runner_environment`, `runner_labels`, `runner_group`, `runner_provider`, `runner_provider_confidence`, `runner_provider_evidence`). When older `v0.1`–`v0.3` reports are loaded, `detectProviderFromReport()` gracefully infers the provider from Jobs API enrichment, `runner_name`, annotations, and DMI/hypervisor hints.

## Testing Pyramid

1. **Unit Tests (`tests/unit/*.test.ts`):** Pure math, zip security guards, provider detection, billing rounding (`minute_ceil` vs `second`), sizing OOM gates, SKU-normalized diffs, fleet lottery spread, and honest cache ROI verdicts across 10 fixtures.
2. **Stdio E2E (`tests/e2e/mcp-stdio.e2e.test.ts`):** Real compiled `dist/cli.mjs` over stdio verifying all 13 tools (annotations, strict input/output schemas, descriptions), 4 resources, 4 prompts, completions, list-changed notifications, pagination, concise/detailed modes, local `--session-log`, and error resilience.
3. **Streamable HTTP E2E (`tests/e2e/mcp-http.e2e.test.ts`):** Real `dist/cli.js --http 0` verifying `/healthz`, `/mcp`, tools, resources, and clean `SIGTERM` shutdown.
4. **GitHub Ingestion E2E (`tests/e2e/github-ingest.e2e.test.ts`):** Mock GitHub REST API serving real PKZIP artifacts and Jobs API metadata, verifying enrichment, disk cache hits, and cross-provider comparison.
5. **Live `xray` Binary E2E (`tests/e2e/xray-binary-live.e2e.test.ts`):** Spawns the real compiled Rust `xray` binary against a live CPU+disk workload, then analyzes the generated `xray-report.json` through the real `warmstash-mcp` stdio server.
