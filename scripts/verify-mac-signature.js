import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const releaseDir = path.join(rootDir, "release");

function findApps(dir) {
  if (!fs.existsSync(dir)) return [];

  const apps = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name.endsWith(".app")) {
      apps.push(entryPath);
      continue;
    }
    if (entry.isDirectory()) apps.push(...findApps(entryPath));
  }
  return apps;
}

const apps = findApps(releaseDir).filter((appPath) => path.basename(appPath) === "8-forge-ai.app");

if (!apps.length) {
  console.error("[verify-mac-signature] no 8-forge-ai.app found under release/");
  process.exit(1);
}

for (const appPath of apps) {
  try {
    execFileSync("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath], {
      stdio: "inherit",
    });
    const details = spawnSync("codesign", ["-dv", "--verbose=4", appPath], {
      encoding: "utf8",
    });
    console.log(`[verify-mac-signature] ok: ${appPath}`);
    console.log(`${details.stdout}${details.stderr}`.trim());
  } catch (err) {
    console.error(`[verify-mac-signature] failed: ${appPath}`);
    console.error(err.message);
    process.exit(1);
  }
}
