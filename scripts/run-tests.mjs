import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mode = process.argv[2] ?? "all";

function collectTests(dirName, suffix) {
  const full = path.join(pkgDir, "tests", dirName);
  if (!fs.existsSync(full)) return [];
  return fs
    .readdirSync(full)
    .filter((name) => name.endsWith(suffix))
    .sort()
    .map((name) => path.join("tests", dirName, name));
}

let files = [];
if (mode === "unit") {
  files = collectTests("unit", ".test.ts");
} else if (mode === "e2e") {
  files = collectTests("e2e", ".e2e.test.ts");
} else if (mode === "all") {
  files = [
    ...collectTests("unit", ".test.ts"),
    ...collectTests("e2e", ".e2e.test.ts"),
  ];
} else {
  throw new Error(`Unknown test mode "${mode}" (expected unit, e2e, or all)`);
}

if (files.length === 0) {
  throw new Error(`No test files found for mode "${mode}"`);
}

const require = createRequire(import.meta.url);
const tsxCli = require.resolve("tsx/cli");

execFileSync(
  process.execPath,
  [tsxCli, "--test", "--test-concurrency=1", ...files],
  {
    cwd: pkgDir,
    stdio: "inherit",
  },
);
