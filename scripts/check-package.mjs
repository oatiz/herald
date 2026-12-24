import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";

const [manifest] = JSON.parse(
	execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--offline", "--json"], {
		encoding: "utf8",
	}),
);
const paths = new Set(manifest.files.map((file) => file.path));
const sources = readdirSync("src", { recursive: true }).filter((file) => file.endsWith(".ts"));
for (const file of [
	"package.json",
	"LICENSE",
	"README.md",
	"CONTRIBUTING.md",
	"docs/architecture.md",
	"docs/commands.md",
	"docs/configuration.md",
	"docs/delegation.md",
	"docs/models.md",
	"profiles.example.json",
	"strategies.example.json",
	"index.ts",
	...sources.map((file) => `src/${file}`),
]) {
	assert.ok(paths.has(file), `Missing from package: ${file}`);
}
for (const file of paths) {
	assert.ok(!/^(?:test|node_modules|\.pi|\.github)\//.test(file), `Unexpected package file: ${file}`);
}
console.log(`Verified ${manifest.id}: ${paths.size} files including the MIT license and all runtime sources.`);
