import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	clearBundledAgentCache,
	convertExternalAgentToHeraldMd,
	discoverImportableExternalAgents,
	enforceAuthorityToolCeiling,
	loadAgentCatalog,
	parseAgentMarkdown,
	parseSimpleYaml,
} from "../../src/agent-catalog.ts";
import type { PolicyTool } from "../../src/config.ts";

const tempDirs: string[] = [];
afterEach(async () => {
	for (const dir of tempDirs.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeBuiltinTool(name: string): PolicyTool {
	return {
		name,
		exposure: "direct",
		sourceInfo: { source: "builtin", path: `builtin:${name}`, scope: "user", origin: "top-level" },
	};
}

function makePackageTool(name: string, packageName: string): PolicyTool {
	return {
		name,
		exposure: "direct",
		sourceInfo: {
			source: `npm:${packageName}`,
			path: `/pkg/${packageName}/index.ts`,
			scope: "user",
			origin: "package",
		},
	};
}

function makeMcpTool(name: string, serverName: string): PolicyTool {
	return {
		name,
		exposure: "codemode",
		namespace: { name: `mcp__${serverName}` },
		sourceInfo: { source: `mcp:${serverName}`, path: `mcp:${serverName}`, scope: "user", origin: "top-level" },
	};
}

test("zero-config loadAgentCatalog loads all 7 bundled agents with expected contracts", async () => {
	clearBundledAgentCache();
	const catalog = await loadAgentCatalog();
	assert.equal(catalog.bundledCount, 7);
	assert.deepEqual(catalog.warnings, []);
	assert.deepEqual(Object.keys(catalog.agents).sort(), [
		"coder",
		"coder-fast",
		"operator",
		"researcher",
		"reviewer",
		"scout",
		"verifier",
	]);

	assert.equal(catalog.agents.coder?.authority, "write");
	assert.equal(catalog.agents.coder?.tier, "deep");
	assert.equal(catalog.agents.coder?.diversity, "inherit");
	assert.equal(catalog.agents.coder?.codemodeOnly, "lookup");
	assert.ok(catalog.agents.coder?.tools?.allow.includes("group:write"));
	assert.ok(catalog.agents.coder?.tools?.allow.includes("package:pi-smart-compact"));

	assert.equal(catalog.agents["coder-fast"]?.authority, "write");
	assert.equal(catalog.agents["coder-fast"]?.tier, "fast");
	assert.equal(catalog.agents["coder-fast"]?.codemodeOnly, "lookup");

	assert.equal(catalog.agents.reviewer?.authority, "read");
	assert.equal(catalog.agents.reviewer?.tier, "deep");
	assert.equal(catalog.agents.reviewer?.diversity, "cross-family");
	assert.equal(catalog.agents.reviewer?.allowResume, false);
	assert.equal(catalog.agents.reviewer?.codemodeOnly, false);

	assert.equal(catalog.agents.verifier?.authority, "verify");
	assert.equal(catalog.agents.verifier?.tier, "deep");
	assert.equal(catalog.agents.verifier?.diversity, "cross-family");
	assert.equal(catalog.agents.verifier?.allowResume, false);
	assert.equal(catalog.agents.verifier?.codemodeOnly, "lookup");

	assert.equal(catalog.agents.scout?.authority, "read");
	assert.equal(catalog.agents.scout?.tier, "fast");
	assert.equal(catalog.agents.scout?.codemodeOnly, true);

	assert.equal(catalog.agents.researcher?.authority, "read");
	assert.equal(catalog.agents.researcher?.tier, "balanced");
	assert.equal(catalog.agents.researcher?.codemodeOnly, "lookup");
	assert.ok(catalog.agents.researcher?.tools?.allow.includes("package:pi-web-access"));
	assert.ok(catalog.agents.researcher?.tools?.allow.includes("load_skill"));

	assert.equal(catalog.agents.operator?.authority, "write");
	assert.equal(catalog.agents.operator?.tier, "deep");
	assert.equal(catalog.agents.operator?.diversity, "cross-family");
	assert.equal(catalog.agents.operator?.exclusiveGroup, "desktop");
	assert.deepEqual(catalog.agents.operator?.tools?.allow, ["codemode", "mcp:cua-driver"]);

	for (const agent of Object.values(catalog.agents)) {
		assert.equal(agent.source, "bundled");
		assert.equal(agent.overrideKind, "full");
		assert.ok(agent.systemPrompt && agent.systemPrompt.length > 40, `bundled ${agent.name} needs prompt body`);
	}
});

test("sparse .yml overlay preserves lower-layer systemPrompt and supports null field clearing", async () => {
	const root = await makeTempDir("herald-overlay-");
	const agentDir = join(root, "agent");
	const userAgentsDir = join(agentDir, "herald", "agents");
	await mkdir(userAgentsDir, { recursive: true });

	await writeFile(
		join(userAgentsDir, "coder.yml"),
		["preset: deep-opus", "codemodeOnly: null", "preflightChecks:", "  - bun run check"].join("\n"),
	);
	await writeFile(join(userAgentsDir, "operator.yaml"), ["exclusiveGroup: null", "diversity: inherit"].join("\n"));

	const bundled = await loadAgentCatalog();
	const overlaid = await loadAgentCatalog({ agentDir });

	const coder = overlaid.agents.coder!;
	assert.equal(coder.source, "user");
	assert.equal(coder.overrideKind, "overlay");
	assert.deepEqual(coder.layers, ["bundled", "user"]);
	assert.equal(coder.preset, "deep-opus");
	assert.equal(coder.codemodeOnly, undefined);
	assert.deepEqual(coder.preflightChecks, ["bun run check"]);
	// Bundled system prompt and description are preserved intact.
	assert.equal(coder.systemPrompt, bundled.agents.coder?.systemPrompt);
	assert.equal(coder.description, bundled.agents.coder?.description);

	const operator = overlaid.agents.operator!;
	assert.equal(operator.source, "user");
	assert.equal(operator.overrideKind, "overlay");
	assert.equal(operator.exclusiveGroup, undefined);
	assert.equal(operator.diversity, "inherit");
	assert.equal(operator.systemPrompt, bundled.agents.operator?.systemPrompt);
});

test("full .md override replaces lower layer completely and project layer beats user when trusted", async () => {
	const root = await makeTempDir("herald-layers-");
	const agentDir = join(root, "agent");
	const userAgentsDir = join(agentDir, "herald", "agents");
	const projectRoot = join(root, "repo");
	const projectAgentsDir = join(projectRoot, ".pi", "herald", "agents");
	await mkdir(userAgentsDir, { recursive: true });
	await mkdir(projectAgentsDir, { recursive: true });

	await writeFile(
		join(userAgentsDir, "scout.md"),
		[
			"---",
			"name: scout",
			"description: User custom scout",
			"authority: read",
			"tier: balanced",
			"tools:",
			"  allow: [read, codemode]",
			"---",
			"",
			"User scout prompt.",
		].join("\n"),
	);

	await writeFile(join(projectAgentsDir, "scout.yml"), ["tier: fast", "codemodeOnly: true"].join("\n"));

	await writeFile(
		join(projectAgentsDir, "db-migrator.md"),
		[
			"---",
			"name: db-migrator",
			"description: Project database migration helper",
			"authority: write",
			"tier: deep",
			"---",
			"",
			"Inspect migration scripts before applying.",
		].join("\n"),
	);

	// Untrusted project MUST completely ignore <projectRoot>/.pi/herald/agents/
	const untrusted = await loadAgentCatalog({ agentDir, projectRoot, isProjectTrusted: false });
	assert.equal(untrusted.agents.scout?.source, "user");
	assert.equal(untrusted.agents.scout?.overrideKind, "full");
	assert.equal(untrusted.agents.scout?.tier, "balanced");
	assert.equal(untrusted.agents.scout?.systemPrompt, "User scout prompt.");
	assert.equal(untrusted.agents["db-migrator"], undefined);

	// Omitted isProjectTrusted also defaults to untrusted
	const omittedTrust = await loadAgentCatalog({ agentDir, projectRoot });
	assert.equal(omittedTrust.agents["db-migrator"], undefined);

	// Trusted project applies project layer on top of user layer
	const trusted = await loadAgentCatalog({ agentDir, projectRoot, isProjectTrusted: true });
	assert.equal(trusted.agents.scout?.source, "project");
	assert.equal(trusted.agents.scout?.overrideKind, "overlay");
	assert.deepEqual(trusted.agents.scout?.layers, ["bundled", "user", "project"]);
	assert.equal(trusted.agents.scout?.tier, "fast");
	assert.equal(trusted.agents.scout?.codemodeOnly, true);
	assert.equal(trusted.agents.scout?.systemPrompt, "User scout prompt.");
	assert.equal(trusted.agents["db-migrator"]?.source, "project");
	assert.equal(trusted.agents["db-migrator"]?.overrideKind, "full");
});

test("legacy config.profiles merge seamlessly alongside bundled and user agents", async () => {
	const root = await makeTempDir("herald-legacy-");
	const agentDir = join(root, "agent");
	const userAgentsDir = join(agentDir, "herald", "agents");
	await mkdir(userAgentsDir, { recursive: true });

	await writeFile(join(userAgentsDir, "legacy-ro.yml"), "tier: fast\n");

	const catalog = await loadAgentCatalog({
		agentDir,
		legacyConfig: {
			profiles: {
				coder: {
					description: "Legacy customized coder",
					model: "openai-codex/gpt-6.3-astra",
					thinking: "high",
				},
				"legacy-ro": {
					description: "Legacy read-only profile",
					tools: { allow: ["group:read", "codemode"] },
					systemPrompt: "Read only legacy prompt.",
				},
			},
		},
	});

	assert.equal(catalog.agents.coder?.source, "legacy-config");
	assert.equal(catalog.agents.coder?.overrideKind, "overlay");
	assert.equal(catalog.agents.coder?.model, "openai-codex/gpt-6.3-astra");
	assert.ok(catalog.agents.coder?.systemPrompt?.includes("Own backend"));

	assert.equal(catalog.agents["legacy-ro"]?.source, "user");
	assert.equal(catalog.agents["legacy-ro"]?.overrideKind, "overlay");
	assert.equal(catalog.agents["legacy-ro"]?.authority, "read");
	assert.equal(catalog.agents["legacy-ro"]?.tier, "fast");
	assert.equal(catalog.agents["legacy-ro"]?.systemPrompt, "Read only legacy prompt.");
});

test("rejects orphan .yml, same-scope .md + .yml conflicts, and systemPrompt in .yml overlay", async () => {
	const orphanRoot = await makeTempDir("herald-orphan-");
	await mkdir(join(orphanRoot, "herald", "agents"), { recursive: true });
	await writeFile(join(orphanRoot, "herald", "agents", "nonexistent.yml"), "tier: fast\n");
	await assert.rejects(loadAgentCatalog({ agentDir: orphanRoot }), /Orphan agent overlay/);

	const conflictRoot = await makeTempDir("herald-conflict-");
	await mkdir(join(conflictRoot, "herald", "agents"), { recursive: true });
	await writeFile(
		join(conflictRoot, "herald", "agents", "coder.md"),
		"---\nname: coder\ndescription: Custom\n---\nBody\n",
	);
	await writeFile(join(conflictRoot, "herald", "agents", "coder.yml"), "tier: fast\n");
	await assert.rejects(loadAgentCatalog({ agentDir: conflictRoot }), /Conflicting agent definitions/);

	const promptOverlayRoot = await makeTempDir("herald-prompt-overlay-");
	await mkdir(join(promptOverlayRoot, "herald", "agents"), { recursive: true });
	await writeFile(join(promptOverlayRoot, "herald", "agents", "coder.yml"), "systemPrompt: Sneaky override\n");
	await assert.rejects(loadAgentCatalog({ agentDir: promptOverlayRoot }), /\.yml overlay cannot set "systemPrompt"/);
});

test("enforceAuthorityToolCeiling strips bash/write/delegation on read & artifact while preserving web-access, codemode, and MCP read resources", async () => {
	const root = await makeTempDir("herald-ceiling-");
	const userAgentsDir = join(root, "herald", "agents");
	await mkdir(userAgentsDir, { recursive: true });

	// Overlay attempts to escalate a read-only agent with bash, write, group:write, herald_ctl, and mcp:cua-driver
	await writeFile(
		join(userAgentsDir, "researcher.yml"),
		[
			"tools:",
			"  allow:",
			"    - read",
			"    - bash",
			"    - edit",
			"    - write",
			"    - group:write",
			"    - herald",
			"    - herald_ctl",
			"    - herald_space",
			"    - codemode",
			"    - load_skill",
			"    - fffind",
			"    - ffgrep",
			"    - package:pi-web-access",
			"    - package:@ff-labs/pi-fff",
			"    - package:pi-smart-compact",
			"    - read_mcp_resource",
			"    - list_mcp_resources",
			"    - mcp:cua-driver",
		].join("\n"),
	);

	const catalog = await loadAgentCatalog({ agentDir: root });
	const researcherAllow = catalog.agents.researcher?.tools?.allow ?? [];
	for (const forbidden of [
		"bash",
		"edit",
		"write",
		"group:write",
		"herald",
		"herald_ctl",
		"herald_space",
		"mcp:cua-driver",
	]) {
		assert.equal(researcherAllow.includes(forbidden), false, `expected ${forbidden} to be stripped`);
	}
	for (const preserved of [
		"read",
		"codemode",
		"load_skill",
		"fffind",
		"ffgrep",
		"package:pi-web-access",
		"package:@ff-labs/pi-fff",
		"package:pi-smart-compact",
		"read_mcp_resource",
		"list_mcp_resources",
	]) {
		assert.equal(researcherAllow.includes(preserved), true, `expected ${preserved} to be preserved`);
	}
	assert.ok(catalog.warnings.some((w) => w.includes("researcher")));

	// Artifact authority preserves herald_artifact but still strips bash, edit, write, group:write, nested delegation
	const artifactCeiling = enforceAuthorityToolCeiling("artifact", [
		"read",
		"bash",
		"write",
		"edit",
		"group:write",
		"herald_artifact",
		"codemode",
		"package:pi-web-access",
		"herald_space",
	]);
	assert.deepEqual(artifactCeiling.allowedTools, ["read", "herald_artifact", "codemode", "package:pi-web-access"]);
	assert.deepEqual(artifactCeiling.stripped, ["bash", "write", "edit", "group:write", "herald_space"]);

	// Read authority strips herald_artifact as well as wildcards matching forbidden tools
	const readWildcard = enforceAuthorityToolCeiling("read", ["read", "*", "herald_artifact", "codemode"]);
	assert.deepEqual(readWildcard.allowedTools, ["read", "codemode"]);
	assert.deepEqual(readWildcard.stripped, ["*", "herald_artifact"]);

	// Bare host (no optional packages/MCP installed) gracefully skips uninstalled optional selectors
	const bareHostTools: PolicyTool[] = [
		makeBuiltinTool("read"),
		makeBuiltinTool("edit"),
		makeBuiltinTool("write"),
		makeBuiltinTool("bash"),
	];
	const bareCoder = enforceAuthorityToolCeiling("write", catalog.agents.coder?.tools?.allow, bareHostTools);
	assert.deepEqual(bareCoder.allowedTools, ["read", "group:write", "bash"]);
	assert.deepEqual(bareCoder.stripped, []);
	assert.ok(bareCoder.skippedUnavailable.includes("package:realtasks"));
	assert.ok(bareCoder.skippedUnavailable.includes("package:@ff-labs/pi-fff"));
	assert.ok(bareCoder.skippedUnavailable.includes("package:pi-smart-compact"));

	// Rich host keeps installed packages & MCP tools on write/operator
	const richHostTools: PolicyTool[] = [
		...bareHostTools,
		makeBuiltinTool("codemode"),
		makePackageTool("web_search", "pi-web-access"),
		makePackageTool("fffind", "@ff-labs/pi-fff"),
		makeMcpTool("cua_click", "cua-driver"),
	];
	const richResearcher = enforceAuthorityToolCeiling("read", catalog.agents.researcher?.tools?.allow, richHostTools);
	assert.ok(richResearcher.allowedTools?.includes("package:pi-web-access"));
	assert.ok(richResearcher.allowedTools?.includes("package:@ff-labs/pi-fff"));
	assert.ok(richResearcher.allowedTools?.includes("codemode"));

	const richOperator = enforceAuthorityToolCeiling("write", catalog.agents.operator?.tools?.allow, richHostTools);
	assert.deepEqual(richOperator.allowedTools, ["codemode", "mcp:cua-driver"]);
});

test("external .claude and .cursor agents are never auto-loaded and convert cleanly on explicit import", async () => {
	const root = await makeTempDir("herald-external-");
	const projectRoot = join(root, "repo");
	const homeDir = join(root, "home");

	await mkdir(join(projectRoot, ".claude", "agents"), { recursive: true });
	await mkdir(join(projectRoot, ".cursor", "agents"), { recursive: true });
	await mkdir(join(homeDir, ".claude", "agents"), { recursive: true });
	await mkdir(join(homeDir, ".cursor", "agents"), { recursive: true });
	await mkdir(join(homeDir, ".pi", "agent", "subagent-manager", "agents"), { recursive: true });

	await writeFile(
		join(projectRoot, ".claude", "agents", "sec-audit.md"),
		[
			"---",
			"name: sec-audit",
			"description: Security reviewer from Claude",
			"model: opus",
			"tools: Read, Grep, Glob, WebFetch",
			"color: red",
			"maxTurns: 12",
			"---",
			"",
			"Audit authentication boundaries carefully.",
		].join("\n"),
	);

	await writeFile(
		join(homeDir, ".cursor", "agents", "cursor-ro.md"),
		[
			"---",
			"name: Cursor Reviewer",
			"description: Cursor read-only helper",
			"readonly: true",
			"model: cursor-composer-1",
			"tools:",
			"  - Read",
			"  - Bash",
			"  - Write",
			"icon: shield",
			"---",
			"",
			"Never edit files.",
		].join("\n"),
	);

	// Create a symlink that MUST be ignored during discovery
	const outsideFile = join(root, "outside.md");
	await writeFile(outsideFile, "---\nname: linked\ndescription: Symlinked\n---\nNope\n");
	await symlink(outsideFile, join(homeDir, ".claude", "agents", "linked.md"));

	// Runtime loadAgentCatalog NEVER auto-loads .claude or .cursor agents even when trusted!
	const runtimeCatalog = await loadAgentCatalog({
		agentDir: join(homeDir, ".pi", "agent"),
		projectRoot,
		isProjectTrusted: true,
	});
	assert.equal(runtimeCatalog.agents["sec-audit"], undefined);
	assert.equal(runtimeCatalog.agents["cursor-reviewer"], undefined);

	// Untrusted discovery skips project .claude/.cursor
	const untrustedCandidates = await discoverImportableExternalAgents({
		projectRoot,
		isProjectTrusted: false,
		homeDir,
	});
	assert.equal(
		untrustedCandidates.some((c) => c.scope === "project"),
		false,
	);
	assert.equal(
		untrustedCandidates.some((c) => c.name === "linked"),
		false,
	);
	assert.equal(untrustedCandidates.length, 1);

	// Trusted discovery finds both project and user external agents, still skipping symlinks
	const trustedCandidates = await discoverImportableExternalAgents({
		projectRoot,
		isProjectTrusted: true,
		homeDir,
	});
	assert.equal(trustedCandidates.length, 2);
	assert.equal(
		trustedCandidates.some((c) => c.name === "linked"),
		false,
	);

	const claudeCandidate = trustedCandidates.find((c) => c.format === "claude")!;
	const convertedClaude = convertExternalAgentToHeraldMd(claudeCandidate);
	assert.equal(convertedClaude.targetFilename, "sec-audit.md");
	assert.ok(convertedClaude.warnings.some((w) => w.includes("color") && w.includes("maxTurns")));
	const parsedClaude = parseAgentMarkdown(convertedClaude.markdown);
	assert.equal(parsedClaude.frontmatter.authority, "read");
	assert.equal(parsedClaude.frontmatter.tier, "deep");
	assert.deepEqual((parsedClaude.frontmatter.tools as { allow: string[] }).allow, [
		"read",
		"grep",
		"find",
		"package:pi-web-access",
	]);
	assert.equal(parsedClaude.body, "Audit authentication boundaries carefully.");

	const cursorCandidate = trustedCandidates.find((c) => c.format === "cursor")!;
	const convertedCursor = convertExternalAgentToHeraldMd(cursorCandidate);
	assert.equal(convertedCursor.targetFilename, "cursor-reviewer.md");
	assert.ok(convertedCursor.warnings.some((w) => w.includes("cursor-composer-1")));
	assert.ok(convertedCursor.warnings.some((w) => w.includes("icon")));
	assert.ok(convertedCursor.warnings.some((w) => w.includes("bash") || w.includes("write")));
	const parsedCursor = parseAgentMarkdown(convertedCursor.markdown);
	assert.equal(parsedCursor.frontmatter.authority, "read");
	assert.equal(parsedCursor.frontmatter.model, undefined);
	assert.deepEqual((parsedCursor.frontmatter.tools as { allow: string[] }).allow, ["read"]);
});

test("zero-dependency YAML parser handles quoted strings, booleans, null, flow arrays, and nested maps", () => {
	const parsed = parseSimpleYaml(
		[
			"# comment line",
			'name: "quoted-agent"',
			"description: 'Single ''quoted'' value: with colon'",
			"allowResume: false",
			"exclusiveGroup: null",
			"tags: [alpha, beta, 'gamma, delta']",
			"tools:",
			"  allow:",
			"    - read",
			"    - group:write # inline comment",
			"    - package:@ff-labs/pi-fff",
		].join("\n"),
	);
	assert.deepEqual(parsed, {
		name: "quoted-agent",
		description: "Single 'quoted' value: with colon",
		allowResume: false,
		exclusiveGroup: null,
		tags: ["alpha", "beta", "gamma, delta"],
		tools: {
			allow: ["read", "group:write", "package:@ff-labs/pi-fff"],
		},
	});

	assert.throws(() => parseSimpleYaml("tools:\n\tallow: [read]\n"), /tab indentation/);
});

test("agent catalog directory scan and parse stays well under 15ms median latency", async () => {
	const root = await makeTempDir("herald-bench-");
	const agentDir = join(root, "agent");
	const projectRoot = join(root, "repo");
	await mkdir(join(agentDir, "herald", "agents"), { recursive: true });
	await mkdir(join(projectRoot, ".pi", "herald", "agents"), { recursive: true });
	await writeFile(join(agentDir, "herald", "agents", "coder.yml"), "tier: deep\n");
	await writeFile(join(projectRoot, ".pi", "herald", "agents", "reviewer.yml"), "diversity: cross-family\n");

	// Cold load
	clearBundledAgentCache();
	const coldStart = performance.now();
	await loadAgentCatalog({ agentDir, projectRoot, isProjectTrusted: true });
	const coldElapsedMs = performance.now() - coldStart;
	assert.ok(coldElapsedMs < 50, `expected cold load < 50ms, got ${coldElapsedMs.toFixed(2)}ms`);

	// Warm median over 15 runs
	const samples: number[] = [];
	for (let i = 0; i < 15; i++) {
		const start = performance.now();
		await loadAgentCatalog({ agentDir, projectRoot, isProjectTrusted: true });
		samples.push(performance.now() - start);
	}
	samples.sort((a, b) => a - b);
	const medianMs = samples[Math.floor(samples.length / 2)]!;
	assert.ok(medianMs < 15, `expected catalog scan median < 15ms, got ${medianMs.toFixed(2)}ms`);
});
