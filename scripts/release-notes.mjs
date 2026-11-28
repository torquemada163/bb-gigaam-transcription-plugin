import { readFileSync } from "node:fs";
import path from "node:path";

const tag = process.argv[2];
if (!tag) {
  console.error("Usage: node scripts/release-notes.mjs v0.1.0");
  process.exit(1);
}

const version = tag.replace(/^v/, "");
const changelog = readFileSync(path.join(process.cwd(), "CHANGELOG.md"), "utf-8");
const headingRe = new RegExp(`^##\\s+${version.replace(/\./g, "\\.")}\\b.*$`, "m");
const match = headingRe.exec(changelog);
if (!match) {
  console.error(`No changelog section found for version ${version}`);
  process.exit(1);
}

const afterStart = changelog.slice(match.index + match[0].length);
const nextHeading = afterStart.search(/^##\s+/m);
const section = (
  nextHeading === -1 ? afterStart : afterStart.slice(0, nextHeading)
).trim();

process.stdout.write(section + "\n");
