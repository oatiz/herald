import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

const FORBIDDEN_PUBLIC_PATTERNS = [
	{ label: "local macOS home path", pattern: /\/Users\/[A-Za-z0-9._-]+\// },
	{ label: "local Linux home path", pattern: /\/home\/[A-Za-z0-9._-]+\// },
	{ label: "local Windows home path", pattern: /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\/ },
];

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
	"examples/agents/README.md",
	"examples/agents/coder.md",
	"examples/agents/reviewer.md",
	"examples/agents/verifier.md",
	"examples/agents/explorer.md",
	"profiles.example.json",
	"index.ts",
	...sources.map((file) => `src/${file}`),
]) {
	assert.ok(paths.has(file), `Missing from package: ${file}`);
}

const leakErrors = [];
for (const file of paths) {
	assert.ok(!/^(?:test|node_modules|\.pi|\.github)\//.test(file), `Unexpected package file: ${file}`);
	assert.ok(!/^docs\/design-.*\.md$/.test(file), `Internal design doc must not be packaged: ${file}`);
	assert.ok(!/^src\/bundled-agents\//.test(file), `Bundled agents must not be packaged: ${file}`);

	const content = readFileSync(file, "utf8");
	for (const { label, pattern } of FORBIDDEN_PUBLIC_PATTERNS) {
		if (pattern.test(content)) {
			leakErrors.push(`${file}: matched forbidden ${label} (${pattern})`);
		}
	}
	if (/^examples\/agents\/.*\.md$/.test(file) && file !== "examples/agents/README.md") {
		if (/\b(?:package|mcp):[A-Za-z0-9@/_-]+/.test(content)) {
			leakErrors.push(`${file}: starter agent template must use Pi core tools only (no package:/mcp: selectors)`);
		}
	}
}

assert.equal(leakErrors.length, 0, `Public package hygiene check failed:\n${leakErrors.join("\n")}`);
console.log(
	`Verified ${manifest.id}: ${paths.size} files including the MIT license, examples, all runtime sources, and zero personal leaks.`,
);
