import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  ALL_INSTALL_CLIENTS,
  INSTALL_SERVER_KEY,
  installMcpConfigs,
  removeCodexTomlSection,
  upsertCodexTomlSection,
} from "../../src/install.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Multi-agent local MCP installer", () => {
  it("upserts, preserves unrelated tables, stays idempotent, and removes Codex TOML blocks", () => {
    const base = [
      "# Top comment",
      'model = "gpt-5"',
      "",
      "[mcp_servers.other]",
      'command = "other-mcp"',
      'args = ["--flag"]',
      "",
    ].join("\n");

    const cmd = { command: "npx", args: ["-y", "@warmstash/mcp"] };
    const first = upsertCodexTomlSection(base, INSTALL_SERVER_KEY, cmd);
    assert.equal(first.status, "installed");
    assert.match(first.content, /# Top comment/);
    assert.match(first.content, /\[mcp_servers\.other\]/);
    assert.match(first.content, /\[mcp_servers\.warmstash\]/);
    assert.match(first.content, /args = \["-y", "@warmstash\/mcp"\]/);

    const second = upsertCodexTomlSection(first.content, INSTALL_SERVER_KEY, cmd);
    assert.equal(second.status, "unchanged");

    const updated = upsertCodexTomlSection(first.content, INSTALL_SERVER_KEY, {
      command: "node",
      args: ["/tmp/cli.mjs"],
    });
    assert.equal(updated.status, "updated");
    assert.match(updated.content, /command = "node"/);
    assert.match(updated.content, /\[mcp_servers\.other\]/);

    const withNested = `${updated.content}\n[mcp_servers.warmstash.env]\nFOO = "bar"\n`;
    const removed = removeCodexTomlSection(withNested, INSTALL_SERVER_KEY);
    assert.equal(removed.removed, true);
    assert.doesNotMatch(removed.content, /\[mcp_servers\.warmstash/);
    assert.match(removed.content, /\[mcp_servers\.other\]/);
  });

  it("installs and uninstalls across all 8 clients in user scope and honors dry-run", () => {
    const home = makeTempDir("warmstash-mcp-install-home-");
    const appData = path.join(home, "AppData", "Roaming");
    try {
      // Pre-seed legacy Antigravity config and existing Claude Code / VS Code configs.
      fs.mkdirSync(path.join(home, ".gemini", "antigravity"), { recursive: true });
      fs.writeFileSync(
        path.join(home, ".gemini", "antigravity", "mcp_config.json"),
        JSON.stringify({ mcpServers: { existing: { command: "x", args: [] } } }),
      );
      fs.writeFileSync(
        path.join(home, ".claude.json"),
        JSON.stringify({ theme: "dark", mcpServers: { keep: { command: "keep", args: [] } } }),
      );

      // Dry-run writes nothing new.
      const dry = installMcpConfigs({
        scope: "user",
        clients: [...ALL_INSTALL_CLIENTS],
        dryRun: true,
        homeDir: home,
        platform: "linux",
        appDataDir: appData,
        hasBinary: () => false,
      });
      assert.ok(dry.results.every((r) => r.status === "installed" || r.status === "updated"));
      assert.equal(fs.existsSync(path.join(home, ".cursor", "mcp.json")), false);

      // Real install.
      const res = installMcpConfigs({
        scope: "user",
        clients: [...ALL_INSTALL_CLIENTS],
        homeDir: home,
        platform: "linux",
        appDataDir: appData,
        hasBinary: () => false,
      });
      assert.equal(res.results.length, 8);
      assert.ok(res.results.every((r) => r.status === "installed" || r.status === "updated"), JSON.stringify(res.results));

      // Verify existing keys preserved and VS Code uses "servers".
      const claudeCfg = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8")) as Record<string, unknown>;
      assert.equal(claudeCfg["theme"], "dark");
      assert.ok((claudeCfg["mcpServers"] as Record<string, unknown>)["keep"]);
      assert.ok((claudeCfg["mcpServers"] as Record<string, unknown>)[INSTALL_SERVER_KEY]);

      const vscodeCfg = JSON.parse(
        fs.readFileSync(path.join(home, ".config", "Code", "User", "mcp.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.equal("mcpServers" in vscodeCfg, false);
      const vsEntry = (vscodeCfg["servers"] as Record<string, Record<string, unknown>>)[INSTALL_SERVER_KEY]!;
      assert.equal(vsEntry["type"], "stdio");
      assert.equal(vsEntry["command"], "npx");

      // Legacy Antigravity file updated alongside primary ~/.gemini/config/mcp_config.json.
      const agLegacy = JSON.parse(
        fs.readFileSync(path.join(home, ".gemini", "antigravity", "mcp_config.json"), "utf8"),
      ) as { mcpServers: Record<string, unknown> };
      assert.ok(agLegacy.mcpServers["existing"]);
      assert.ok(agLegacy.mcpServers[INSTALL_SERVER_KEY]);

      // Idempotent second run.
      const rerun = installMcpConfigs({
        scope: "user",
        clients: [...ALL_INSTALL_CLIENTS],
        homeDir: home,
        platform: "linux",
        appDataDir: appData,
        hasBinary: () => false,
      });
      assert.ok(rerun.results.every((r) => r.status === "unchanged"));

      // Uninstall removes cleanly.
      const removed = installMcpConfigs({
        scope: "user",
        clients: [...ALL_INSTALL_CLIENTS],
        uninstall: true,
        homeDir: home,
        platform: "linux",
        appDataDir: appData,
        hasBinary: () => false,
      });
      assert.ok(removed.results.every((r) => r.status === "removed"));
      const claudeAfter = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8")) as {
        mcpServers: Record<string, unknown>;
      };
      assert.ok(claudeAfter.mcpServers["keep"]);
      assert.equal(claudeAfter.mcpServers[INSTALL_SERVER_KEY], undefined);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("scaffolds project-scope configs including Antigravity plugin bundle and skips desktop-only clients", () => {
    const project = makeTempDir("warmstash-mcp-install-proj-");
    try {
      const res = installMcpConfigs({
        scope: "project",
        clients: [...ALL_INSTALL_CLIENTS],
        local: true,
        cliScriptPath: "/opt/mcp/dist/cli.mjs",
        reportPaths: ["./reports"],
        cwd: project,
        hasBinary: () => false,
      });
      const byClient = new Map(res.results.map((r) => [r.client, r]));
      assert.equal(byClient.get("windsurf")?.status, "skipped");
      assert.equal(byClient.get("claude-desktop")?.status, "skipped");
      assert.equal(byClient.get("antigravity")?.status, "installed");
      assert.ok(fs.existsSync(path.join(project, ".agents", "plugins", "warmstash", "plugin.json")));
      assert.ok(fs.existsSync(path.join(project, ".agents", "plugins", "warmstash", "mcp_config.json")));
      assert.ok(fs.existsSync(path.join(project, ".agents", "plugins", "warmstash", "rules", "AGENTS.md")));
      assert.ok(
        fs.existsSync(
          path.join(project, ".agents", "plugins", "warmstash", "skills", "xray-ci-forensics", "SKILL.md"),
        ),
      );
      const mcpJson = JSON.parse(fs.readFileSync(path.join(project, ".mcp.json"), "utf8")) as {
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      assert.equal(mcpJson.mcpServers[INSTALL_SERVER_KEY]?.command, process.execPath);
      assert.deepEqual(mcpJson.mcpServers[INSTALL_SERVER_KEY]?.args, [
        "/opt/mcp/dist/cli.mjs",
        "--reports",
        "./reports",
      ]);
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  it("refuses malformed JSON and symlink targets", () => {
    const dir = makeTempDir("warmstash-mcp-install-safe-");
    try {
      fs.writeFileSync(path.join(dir, ".mcp.json"), "{broken json", "utf8");
      const target = path.join(dir, "real-mcp.json");
      fs.writeFileSync(target, "{}", "utf8");
      fs.mkdirSync(path.join(dir, ".cursor"), { recursive: true });
      fs.symlinkSync(target, path.join(dir, ".cursor", "mcp.json"));

      const res = installMcpConfigs({
        scope: "project",
        clients: ["claude-code", "cursor"],
        cwd: dir,
        hasBinary: () => false,
      });
      const byClient = new Map(res.results.map((r) => [r.client, r]));
      assert.equal(byClient.get("claude-code")?.status, "error");
      assert.match(byClient.get("claude-code")?.reason ?? "", /Malformed JSON/);
      assert.equal(byClient.get("cursor")?.status, "error");
      assert.match(byClient.get("cursor")?.reason ?? "", /symlink/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
