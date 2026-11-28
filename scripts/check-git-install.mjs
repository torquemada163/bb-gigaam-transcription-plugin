import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = process.cwd();
const tmp = mkdtempSync(path.join(os.tmpdir(), "bb-stt-git-install-"));

try {
  // Simulate BB's managed Git install: copy tracked source (excluding node_modules/dist/.git)
  // and verify `npm install --omit=dev --omit=optional --ignore-scripts` + `bb plugin build`.
  const copyList = [
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "components.json",
    "server.ts",
    "app.tsx",
    "src",
    "components",
    "hooks",
    "lib",
    "python",
    "assets",
    "skills",
    "docs",
    "README.md",
    "CHANGELOG.md",
    "PLUGIN_OVERVIEW.md",
    "LICENSE",
  ];

  for (const entry of copyList) {
    cpSync(path.join(root, entry), path.join(tmp, entry), { recursive: true });
  }

  execFileSync(
    "npm",
    ["install", "--omit=dev", "--omit=optional", "--ignore-scripts"],
    { cwd: tmp, stdio: "inherit" },
  );
  execFileSync("bb", ["plugin", "build"], { cwd: tmp, stdio: "inherit" });
  console.log("check:install passed (production-only install + bb plugin build succeeded)");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
