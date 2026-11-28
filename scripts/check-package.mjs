import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf-8"));

const requiredFiles = [
  "server.ts",
  "app.tsx",
  "assets/stt-center.svg",
  "python/stt_worker.py",
  "python/requirements.txt",
  "skills/stt-center/SKILL.md",
  "README.md",
  "CHANGELOG.md",
  "PLUGIN_OVERVIEW.md",
  "LICENSE",
  "dist/server.js",
  "dist/server.meta.json",
  "dist/app.js",
  "dist/app.css",
  "dist/app.meta.json",
];

for (const rel of requiredFiles) {
  if (!existsSync(path.join(root, rel))) {
    console.error(`Missing required package file: ${rel}`);
    process.exit(1);
  }
}

const packRaw = execFileSync("npm", ["pack", "--dry-run", "--json"], {
  cwd: root,
  encoding: "utf-8",
});
const packInfo = JSON.parse(packRaw);
const files = new Set((packInfo[0]?.files ?? []).map((f) => f.path));

const forbiddenPatterns = [/^\.env$/, /MEMORY\.md$/, /AGENTS\.md$/, /\.db$/];
for (const file of files) {
  if (forbiddenPatterns.some((re) => re.test(file))) {
    console.error(`Forbidden file included in npm pack: ${file}`);
    process.exit(1);
  }
}

for (const rel of ["server.ts", "app.tsx", "python/stt_worker.py", "dist/app.js"]) {
  if (!files.has(rel)) {
    console.error(`Expected file missing from npm pack: ${rel}`);
    process.exit(1);
  }
}

console.log(
  `check:package passed for ${pkg.name}@${pkg.version} (${files.size} packaged files)`,
);
