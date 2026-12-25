import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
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

test("zero-config loadAgentCatalog ships zero bundled agents", async () => {
	const catalog = await loadAgentCatalog();
	assert.deepEqual(catalog.warnings, []);
	assert.deepEqual(Object.keys(catalog.agents), []);
});

test("sparse .yml project overlay preserves lower-layer user systemPrompt and supports null field clearing", async () => {
	const root = await makeTempDir("herald-overlay-");
	const agentDir = join(root, "agent");
	const userAgentsDir = join(agentDir, "herald", "agents");
	const projectRoot = join(root, "repo");
	const projectAgentsDir = join(projectRoot, ".pi", "herald", "agents");
	await mkdir(userAgentsDir, { recursive: true });
	await mkdir(projectAgentsDir, { recursive: true });

	await writeFile(
		join(userAgentsDir, "coder.md"),
		[
			"---",
			"name: coder",
			"description: User default coder",
			"authority: write",
			"tier: deep",
			"codemodeOnly: lookup",
			"---",
			"",
			"User coder system prompt.",
		].join("\n"),
	);
	await writeFile(
		join(userAgentsDir, "gui-worker.md"),
		[
			"---",
			"name: gui-worker",
			"description: User GUI worker",
			"authority: write",
			"tier: deep",
			"diversity: cross-family",
			"exclusiveGroup: desktop",
			"---",
			"",
			"User GUI worker prompt.",
		].join("\n"),
	);

	await writeFile(
		join(projectAgentsDir, "coder.yml"),
		["preset: deep-primary", "codemodeOnly: null", "preflightChecks:", "  - bun run check"].join("\n"),
	);
	await writeFile(join(projectAgentsDir, "gui-worker.yaml"), ["exclusiveGroup: null", "diversity: inherit"].join("\n"));

	const base = await loadAgentCatalog({ agentDir });
	const overlaid = await loadAgentCatalog({ agentDir, projectRoot, isProjectTrusted: true });

	const coder = overlaid.agents.coder!;
	assert.equal(coder.source, "project");
	assert.equal(coder.overrideKind, "overlay");
	assert.deepEqual(coder.layers, ["user", "project"]);
	assert.equal(coder.preset, "deep-primary");
	assert.equal(coder.codemodeOnly, undefined);
	assert.deepEqual(coder.preflightChecks, ["bun run check"]);
	assert.equal(coder.systemPrompt, base.agents.coder?.systemPrompt);
	assert.equal(coder.description, base.agents.coder?.description);

	const guiWorker = overlaid.agents["gui-worker"]!;
	assert.equal(guiWorker.source, "project");
	assert.equal(guiWorker.overrideKind, "overlay");
	assert.equal(guiWorker.exclusiveGroup, undefined);
	assert.equal(guiWorker.diversity, "inherit");
	assert.equal(guiWorker.systemPrompt, base.agents["gui-worker"]?.systemPrompt);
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
		join(userAgentsDir, "explorer.md"),
		[
			"---",
			"name: explorer",
			"description: User custom explorer",
			"authority: read",
			"tier: balanced",
			"tools:",
			"  allow: [group:read, codemode]",
			"---",
			"",
			"User explorer prompt.",
		].join("\n"),
	);

	await writeFile(join(projectAgentsDir, "explorer.yml"), ["tier: fast", "codemodeOnly: true"].join("\n"));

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
	assert.equal(untrusted.agents.explorer?.source, "user");
	assert.equal(untrusted.agents.explorer?.overrideKind, "full");
	assert.equal(untrusted.agents.explorer?.tier, "balanced");
	assert.equal(untrusted.agents.explorer?.systemPrompt, "User explorer prompt.");
	assert.equal(untrusted.agents["db-migrator"], undefined);

	// Omitted isProjectTrusted also defaults to untrusted
	const omittedTrust = await loadAgentCatalog({ agentDir, projectRoot });
	assert.equal(omittedTrust.agents["db-migrator"], undefined);

	// Trusted project applies project layer on top of user layer
	const trusted = await loadAgentCatalog({ agentDir, projectRoot, isProjectTrusted: true });
	assert.equal(trusted.agents.explorer?.source, "project");
	assert.equal(trusted.agents.explorer?.overrideKind, "overlay");
	assert.deepEqual(trusted.agents.explorer?.layers, ["user", "project"]);
	assert.equal(trusted.agents.explorer?.tier, "fast");
	assert.equal(trusted.agents.explorer?.codemodeOnly, true);
	assert.equal(trusted.agents.explorer?.systemPrompt, "User explorer prompt.");
	assert.equal(trusted.agents["db-migrator"]?.source, "project");
	assert.equal(trusted.agents["db-migrator"]?.overrideKind, "full");
});

test("legacy config.profiles merge seamlessly alongside user agents", async () => {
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
					model: "provider-b/gpt-5",
					thinking: "high",
					systemPrompt: "Legacy coder prompt.",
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
	assert.equal(catalog.agents.coder?.overrideKind, "full");
	assert.equal(catalog.agents.coder?.model, "provider-b/gpt-5");
	assert.equal(catalog.agents.coder?.systemPrompt, "Legacy coder prompt.");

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
	const projectRoot = join(promptOverlayRoot, "repo");
	await mkdir(join(promptOverlayRoot, "herald", "agents"), { recursive: true });
	await mkdir(join(projectRoot, ".pi", "herald", "agents"), { recursive: true });
	await writeFile(
		join(promptOverlayRoot, "herald", "agents", "coder.md"),
		"---\nname: coder\ndescription: User coder\n---\nBody\n",
	);
	await writeFile(join(projectRoot, ".pi", "herald", "agents", "coder.yml"), "systemPrompt: Sneaky override\n");
	await assert.rejects(
		loadAgentCatalog({ agentDir: promptOverlayRoot, projectRoot, isProjectTrusted: true }),
		/\.yml overlay cannot set "systemPrompt"/,
	);
});

test("enforceAuthorityToolCeiling strips bash/write/delegation/mutating-packages on read & artifact while preserving read tools and MCP read resources", async () => {
	const root = await makeTempDir("herald-ceiling-");
	const userAgentsDir = join(root, "herald", "agents");
	await mkdir(userAgentsDir, { recursive: true });

	await writeFile(
		join(userAgentsDir, "researcher.md"),
		[
			"---",
			"name: researcher",
			"description: Research agent attempting disallowed tool escalation",
			"authority: read",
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
			"    - package:example-web",
			"    - package:example-search",
			"    - read_mcp_resource",
			"    - list_mcp_resources",
			"    - mcp:example-gui",
			"---",
			"",
			"Stay read-only.",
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
		"mcp:example-gui",
	]) {
		assert.equal(researcherAllow.includes(forbidden), false, `expected ${forbidden} to be stripped`);
	}
	for (const preserved of [
		"read",
		"codemode",
		"load_skill",
		"package:example-web",
		"package:example-search",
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
		"package:example-web",
		"herald_space",
	]);
	assert.deepEqual(artifactCeiling.allowedTools, ["read", "herald_artifact", "codemode", "package:example-web"]);
	assert.deepEqual(artifactCeiling.stripped, ["bash", "write", "edit", "group:write", "herald_space"]);

	// Read authority strips herald_artifact as well as wildcards matching forbidden tools
	const readWildcard = enforceAuthorityToolCeiling("read", ["read", "*", "herald_artifact", "codemode"]);
	assert.deepEqual(readWildcard.allowedTools, ["read", "codemode"]);
	assert.deepEqual(readWildcard.stripped, ["*", "herald_artifact"]);

	// Dynamic capability check: a package exposing bash/write on host is stripped for read authority
	const hostWithMutatingPkg: PolicyTool[] = [
		makeBuiltinTool("read"),
		makePackageTool("bash", "example-shell-pkg"),
		makePackageTool("web_fetch", "example-web"),
	];
	const dynamicRead = enforceAuthorityToolCeiling(
		"read",
		["read", "package:example-shell-pkg", "package:example-web"],
		hostWithMutatingPkg,
	);
	assert.deepEqual(dynamicRead.allowedTools, ["read", "package:example-web"]);
	assert.deepEqual(dynamicRead.stripped, ["package:example-shell-pkg"]);

	// Bare host gracefully skips uninstalled optional package/MCP selectors
	const bareHostTools: PolicyTool[] = [
		makeBuiltinTool("read"),
		makeBuiltinTool("edit"),
		makeBuiltinTool("write"),
		makeBuiltinTool("bash"),
	];
	const bareWriter = enforceAuthorityToolCeiling(
		"write",
		["read", "group:write", "bash", "package:example-tasks", "package:example-search"],
		bareHostTools,
	);
	assert.deepEqual(bareWriter.allowedTools, ["read", "group:write", "bash"]);
	assert.deepEqual(bareWriter.stripped, []);
	assert.ok(bareWriter.skippedUnavailable.includes("package:example-tasks"));
	assert.ok(bareWriter.skippedUnavailable.includes("package:example-search"));

	// Rich host keeps installed packages & MCP tools on write
	const richHostTools: PolicyTool[] = [
		...bareHostTools,
		makeBuiltinTool("codemode"),
		makePackageTool("web_search", "example-web"),
		makePackageTool("search_code", "example-search"),
		makeMcpTool("gui_click", "example-gui"),
	];
	const richResearcher = enforceAuthorityToolCeiling("read", catalog.agents.researcher?.tools?.allow, richHostTools);
	assert.ok(richResearcher.allowedTools?.includes("package:example-web"));
	assert.ok(richResearcher.allowedTools?.includes("package:example-search"));
	assert.ok(richResearcher.allowedTools?.includes("codemode"));

	const richGui = enforceAuthorityToolCeiling("write", ["codemode", "mcp:example-gui"], richHostTools);
	assert.deepEqual(richGui.allowedTools, ["codemode", "mcp:example-gui"]);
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
	assert.ok(convertedClaude.warnings.some((w) => /webfetch/i.test(w)));
	const parsedClaude = parseAgentMarkdown(convertedClaude.markdown);
	assert.equal(parsedClaude.frontmatter.authority, "read");
	assert.equal(parsedClaude.frontmatter.tier, "deep");
	assert.deepEqual((parsedClaude.frontmatter.tools as { allow: string[] }).allow, ["read", "grep", "find"]);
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
			"    - package:example-search",
		].join("\n"),
	);
	assert.deepEqual(parsed, {
		name: "quoted-agent",
		description: "Single 'quoted' value: with colon",
		allowResume: false,
		exclusiveGroup: null,
		tags: ["alpha", "beta", "gamma, delta"],
		tools: {
			allow: ["read", "group:write", "package:example-search"],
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
	await writeFile(
		join(agentDir, "herald", "agents", "coder.md"),
		"---\nname: coder\ndescription: Coder\nauthority: write\ntier: deep\n---\nImplement cleanly.\n",
	);
	await writeFile(
		join(agentDir, "herald", "agents", "reviewer.md"),
		"---\nname: reviewer\ndescription: Reviewer\nauthority: read\ntier: deep\n---\nReview cleanly.\n",
	);
	await writeFile(join(projectRoot, ".pi", "herald", "agents", "reviewer.yml"), "diversity: cross-family\n");

	const coldStart = performance.now();
	await loadAgentCatalog({ agentDir, projectRoot, isProjectTrusted: true });
	const coldElapsedMs = performance.now() - coldStart;
	assert.ok(coldElapsedMs < 50, `expected cold load < 50ms, got ${coldElapsedMs.toFixed(2)}ms`);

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
