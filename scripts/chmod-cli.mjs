import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(pkgDir, "dist", "cli.js");

if (fs.existsSync(cliPath)) {
  fs.chmodSync(cliPath, 0o755);
}
