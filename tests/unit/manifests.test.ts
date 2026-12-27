import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { extractZipEntries } from "../../src/ingest/zip.js";
import { EMBEDDED_AGENTS_MD, EMBEDDED_SKILL_MD } from "../../src/install.js";
import { SERVER_VERSION } from "../../src/server.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readJson(relPath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8")) as Record<string, unknown>;
}

describe("Cross-agent manifests, server.json, and .mcpb bundle", () => {
  it("keeps versions, mcpName, schema limits, and referenced files aligned", () => {
    const pkg = readJson("package.json");
    const srv = readJson("server.json");
    const claudePlugin = readJson(".claude-plugin/plugin.json");
    const claudeMarket = readJson(".claude-plugin/marketplace.json");
    const claudeMcp = readJson(".mcp.json");
    const geminiExt = readJson("gemini-extension.json");
    const agPlugin = readJson("plugin.json");
    const mcpb = readJson("packaging/mcpb/manifest.json");

    const version = pkg["version"] as string;
    assert.equal(version, SERVER_VERSION);
    assert.equal(srv["version"], version);
    const packages = srv["packages"] as Array<{
      registryType: string;
      registryBaseUrl?: string;
      version?: string;
      fileSha256?: string;
      identifier: string;
      transport: { type: string };
    }>;
    assert.equal(packages[0]?.version, version);
    assert.equal(packages[0]?.identifier, pkg["name"]);
    assert.equal(packages[0]?.transport.type, "stdio");
    assert.equal(packages[1]?.registryType, "oci");
    assert.equal(packages[1]?.identifier, `docker.io/boazberman/warmstash-mcp:${version}`);
    assert.equal(packages[1]?.transport.type, "stdio");
    assert.equal(packages[1]?.version, undefined);
    assert.equal(packages[1]?.registryBaseUrl, undefined);
    assert.equal(packages[1]?.fileSha256, undefined);
    assert.equal(pkg["mcpName"], srv["name"]);
    assert.ok((srv["description"] as string).length <= 100, "server.json description must be <= 100 chars");

    assert.equal(claudePlugin["version"], version);
    assert.equal(claudePlugin["icon"], "./.claude-plugin/icon.png");
    assert.ok(fs.existsSync(path.join(REPO_ROOT, claudePlugin["icon"] as string)), "Missing plugin icon");
    assert.equal(typeof claudePlugin["documentationUrl"], "string");
    assert.equal(typeof claudePlugin["supportUrl"], "string");
    assert.equal(typeof claudePlugin["privacyPolicyUrl"], "string");
    assert.equal(typeof claudePlugin["termsOfServiceUrl"], "string");

    const claudeMcpServers = claudeMcp["mcpServers"] as Record<string, { args?: string[] }>;
    assert.ok(
      claudeMcpServers["warmstash"]?.args?.includes(`${pkg["name"]}@${version}`),
      `.mcp.json must pin ${pkg["name"]}@${version}`,
    );

    assert.equal(geminiExt["version"], version);
    const allowedGeminiExtKeys = new Set([
      "name",
      "version",
      "description",
      "mcpServers",
      "contextFileName",
      "excludeTools",
      "settings",
      "themes",
      "plan",
      "migratedTo",
    ]);
    for (const key of Object.keys(geminiExt)) {
      assert.ok(allowedGeminiExtKeys.has(key), `Unexpected key in gemini-extension.json: ${key}`);
    }
    assert.equal(geminiExt["skills"], undefined);
    assert.equal(mcpb["version"], version);
    assert.equal(agPlugin["name"], "warmstash");
    assert.equal(agPlugin["$schema"], "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
    assert.equal(agPlugin["version"], version);
    assert.equal(typeof agPlugin["repository"], "string");
    assert.equal(agPlugin["license"], "Apache-2.0");
    const allowedAgentPluginKeys = new Set([
      "$schema",
      "name",
      "version",
      "description",
      "author",
      "homepage",
      "repository",
      "license",
      "keywords",
      "extensions",
    ]);
    for (const key of Object.keys(agPlugin)) {
      assert.ok(allowedAgentPluginKeys.has(key), `Unexpected key in plugin.json: ${key}`);
    }
    assert.equal(claudeMarket["name"], "warmstash");
    assert.ok(
      typeof claudeMarket["description"] === "string" && claudeMarket["description"].trim().length > 0,
      "marketplace.json must include a non-empty description",
    );

    const agentMcp = readJson("mcp.json");
    assert.equal(agentMcp["$schema"], "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json");
    const agentMcpServers = agentMcp["mcpServers"] as Record<string, { type?: string }>;
    assert.equal(agentMcpServers["warmstash"]?.type, "stdio");

    // Verify referenced companion files exist.
    for (const rel of [
      "skills/xray-ci-forensics/SKILL.md",
      "rules/AGENTS.md",
      "GEMINI.md",
      "mcp_config.json",
      ".mcp.json",
      ".claude-plugin/icon.png",
      ".claude-plugin/plugin.json",
      ".claude-plugin/marketplace.json",
      "gemini-extension.json",
      "plugin.json",
      "mcp.json",
      "server.json",
      "packaging/mcpb/manifest.json",
    ]) {
      assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `Missing manifest/asset: ${rel}`);
    }

    // Verify package.json ships all manifests with Apache-2.0 public release metadata.
    assert.equal(pkg["private"], undefined);
    assert.equal(pkg["license"], "Apache-2.0");
    assert.equal((pkg["publishConfig"] as Record<string, unknown> | undefined)?.["access"], "public");
    assert.equal(claudePlugin["license"], "Apache-2.0");
    const licenseText = fs.readFileSync(path.join(REPO_ROOT, "LICENSE"), "utf8");
    assert.match(licenseText, /Apache License/);
    assert.match(licenseText, /Version 2\.0/);
    assert.equal((pkg["bin"] as Record<string, string>)["warmstash-mcp"], "dist/cli.mjs");
  });

  it("packs a valid .mcpb PKZIP archive containing manifest.json and server/cli.mjs", () => {
    execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts", "pack-mcpb.mjs")], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });
    const mcpbPath = path.join(REPO_ROOT, "dist", "warmstash-mcp.mcpb");
    assert.ok(fs.existsSync(mcpbPath));
    const entries = extractZipEntries(fs.readFileSync(mcpbPath));
    const names = entries.map((e) => e.name).sort();
    assert.deepEqual(names, ["manifest.json", "server/cli.mjs"]);
    const manifest = JSON.parse(entries.find((e) => e.name === "manifest.json")!.data.toString("utf8")) as {
      manifest_version: string;
      version: string;
    };
    assert.equal(manifest.manifest_version, "0.2");
    assert.equal(manifest.version, SERVER_VERSION);
    const cli = entries.find((e) => e.name === "server/cli.mjs")!.data.toString("utf8");
    assert.ok(cli.startsWith("#!/usr/bin/env node\n"));
  });

  it("keeps embedded installer skill and agents rules in sync with repository files", () => {
    const repoSkill = fs.readFileSync(
      path.join(REPO_ROOT, "skills/xray-ci-forensics/SKILL.md"),
      "utf8",
    );
    const repoAgents = fs.readFileSync(path.join(REPO_ROOT, "rules/AGENTS.md"), "utf8");
    assert.equal(EMBEDDED_SKILL_MD.trim(), repoSkill.trim());
    assert.equal(EMBEDDED_AGENTS_MD.trim(), repoAgents.trim());
    assert.doesNotMatch(repoSkill, /warmstash\/cache|warmstash\/init/i);
  });
});
