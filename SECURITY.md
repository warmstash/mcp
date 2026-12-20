# Security Policy

This repository is currently private and closed-source.

## Security Boundaries

- `@warmstash/xray-mcp` operates strictly on sanitized `xray-report.json` telemetry payloads (which use allowlist-only `argv` redaction and never capture env values, source code, or build logs).
- GitHub API tokens (`GITHUB_TOKEN`, `GH_TOKEN`, or `gh auth token`) are used only for read-only artifact/job downloads and are never forwarded across origins on HTTP redirects or logged to stdout/stderr.
- PKZIP extraction enforces zip-slip path rejection and strict decompression size caps (`50 MiB` per entry, `100 MiB` per archive).
- In `stdio` transport mode, stdout carries exclusively MCP protocol frames; diagnostics go to stderr.
- In Streamable HTTP mode, the server binds exclusively to `127.0.0.1` by default.

## Reporting

Please report security issues privately to `security@warmstash.com`.
