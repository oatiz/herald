import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	defaultReadOnlyAllowedTools,
	type HeraldConfig,
	NESTED_DELEGATION_TOOLS,
	type PolicyTool,
	THINKING_LEVELS,
	toolRules,
} from "./config.ts";
import { errorMessage, isPlainRecord, isWithinDirectory } from "./io.ts";
import {
	CAPABILITY_TIER_SET,
	type CapabilityTier,
	DIVERSITY_POLICIES,
	type DiversityPolicy,
	TASK_AUTHORITY_SET,
	type TaskAuthority,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Types & constants
// ---------------------------------------------------------------------------

export type AgentSourceLayer = "bundled" | "legacy-config" | "user" | "project";
export type AgentOverrideKind = "full" | "overlay";
export type AgentCodemodeOnly = boolean | "lookup";

export interface AgentDefinition {
	name: string;
	description: string;
	authority: TaskAuthority;
	tier?: CapabilityTier;
	diversity?: DiversityPolicy;
	preset?: string;
	model?: string;
	thinking?: ModelThinkingLevel;
	allowResume: boolean;
	skills?: boolean;
	codemodeOnly?: AgentCodemodeOnly;
	exclusiveGroup?: string;
	preflightChecks?: string[];
	tools?: {
		allow: string[];
	};
	systemPrompt?: string;
	source: AgentSourceLayer;
	overrideKind: AgentOverrideKind;
	filePath?: string;
	layers: AgentSourceLayer[];
}

export interface AgentCatalog {
	agents: Record<string, AgentDefinition>;
	warnings: string[];
	bundledCount: number;
}

export interface LoadAgentCatalogOptions {
	agentDir?: string;
	userAgentsDir?: string;
	projectRoot?: string;
	isProjectTrusted?: boolean;
	legacyConfig?: Pick<HeraldConfig, "profiles" | "modelPresets">;
	bundledAgentsDir?: string;
}

export interface ToolCeilingResult {
	allowedTools: string[] | undefined;
	stripped: string[];
	skippedUnavailable: string[];
}

export type ExternalAgentFormat = "claude" | "cursor" | "pi-subagent-manager";
export type ExternalAgentScope = "project" | "user";

export interface ExternalAgentCandidate {
	format: ExternalAgentFormat;
	scope: ExternalAgentScope;
	name: string;
	sourcePath: string;
	rawMarkdown: string;
	frontmatter: Record<string, unknown>;
	body: string;
}

export interface DiscoverExternalAgentsOptions {
	projectRoot?: string;
	isProjectTrusted?: boolean;
	homeDir?: string;
}

export interface ConvertedExternalAgent {
	name: string;
	targetFilename: string;
	markdown: string;
	warnings: string[];
}

const DEFAULT_BUNDLED_DIR = fileURLToPath(new URL("./bundled-agents", import.meta.url));
const AGENT_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const RESERVED_AGENT_NAMES = new Set(["constructor", "__proto__", "prototype", "toString", "valueOf"]);
const PRESET_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const EXACT_MODEL_RE = /^[^/\s]+\/\S+$/;
const EXCLUSIVE_GROUP_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const SINGLE_LINE_FORBIDDEN_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const THINKING_LEVEL_SET = new Set<string>(THINKING_LEVELS);
const DIVERSITY_SET = new Set<string>(DIVERSITY_POLICIES);

const ALLOWED_AGENT_FIELDS = new Set([
	"name",
	"description",
	"authority",
	"tier",
	"diversity",
	"preset",
	"model",
	"thinking",
	"allowResume",
	"skills",
	"codemodeOnly",
	"exclusiveGroup",
	"preflightChecks",
	"tools",
]);

const READ_AND_ARTIFACT_FORBIDDEN_TOOLS = new Set(["bash", "powershell", "edit", "write", ...NESTED_DELEGATION_TOOLS]);
const READ_AND_ARTIFACT_FORBIDDEN_PACKAGES = new Set(["realtasks"]);
const OPTIONAL_HOST_TOOLS = new Set([
	"codemode",
	"load_skill",
	"fffind",
	"ffgrep",
	"read_mcp_resource",
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"herald_artifact",
]);
const MCP_READ_RESOURCE_TOOLS = new Set(["read_mcp_resource", "list_mcp_resources", "list_mcp_resource_templates"]);

// ---------------------------------------------------------------------------
// Zero-dependency YAML subset & frontmatter parser
// ---------------------------------------------------------------------------

interface YamlLine {
	lineNo: number;
	indent: number;
	text: string;
}

function stripInlineComment(raw: string): string {
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (inDouble) {
			if (ch === "\\") escaped = true;
			else if (ch === '"') inDouble = false;
			continue;
		}
		if (inSingle) {
			if (ch === "'" && raw[i + 1] === "'") {
				i++;
				continue;
			}
			if (ch === "'") inSingle = false;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			continue;
		}
		if (ch === "#" && (i === 0 || raw[i - 1] === " " || raw[i - 1] === "\t")) {
			return raw.slice(0, i).trimEnd();
		}
	}
	return raw.trimEnd();
}

function splitFlowElements(inner: string, sourceLabel: string, lineNo: number): string[] {
	const items: string[] = [];
	let current = "";
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	let depth = 0;

	for (let i = 0; i < inner.length; i++) {
		const ch = inner[i];
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (inDouble) {
			current += ch;
			if (ch === "\\") escaped = true;
			else if (ch === '"') inDouble = false;
			continue;
		}
		if (inSingle) {
			current += ch;
			if (ch === "'" && inner[i + 1] === "'") {
				current += "'";
				i++;
				continue;
			}
			if (ch === "'") inSingle = false;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			current += ch;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			current += ch;
			continue;
		}
		if (ch === "[" || ch === "{") {
			depth++;
			current += ch;
			continue;
		}
		if (ch === "]" || ch === "}") {
			depth--;
			if (depth < 0) throw new Error(`${sourceLabel}:${lineNo}: unexpected '${ch}'`);
			current += ch;
			continue;
		}
		if (ch === "," && depth === 0) {
			const trimmed = current.trim();
			if (trimmed.length === 0) throw new Error(`${sourceLabel}:${lineNo}: empty element in flow collection`);
			items.push(trimmed);
			current = "";
			continue;
		}
		current += ch;
	}

	if (inSingle || inDouble || depth !== 0) {
		throw new Error(`${sourceLabel}:${lineNo}: unclosed quote or bracket in flow collection`);
	}
	const tail = current.trim();
	if (tail.length > 0) items.push(tail);
	return items;
}

function findMappingColon(text: string): number {
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (inDouble) {
			if (ch === "\\") escaped = true;
			else if (ch === '"') inDouble = false;
			continue;
		}
		if (inSingle) {
			if (ch === "'" && text[i + 1] === "'") {
				i++;
				continue;
			}
			if (ch === "'") inSingle = false;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			continue;
		}
		if (ch === ":" && (i + 1 === text.length || text[i + 1] === " " || text[i + 1] === "\t")) {
			return i;
		}
	}
	return -1;
}

function parseYamlScalar(raw: string, sourceLabel: string, lineNo: number): unknown {
	const value = raw.trim();
	if (value === "" || value === "null" || value === "~") return null;
	if (value === "true") return true;
	if (value === "false") return false;

	if (value.startsWith('"')) {
		if (value.length < 2 || !value.endsWith('"')) {
			throw new Error(`${sourceLabel}:${lineNo}: unclosed double-quoted string`);
		}
		let out = "";
		for (let i = 1; i < value.length - 1; i++) {
			const ch = value[i];
			if (ch === "\\") {
				const next = value[++i];
				if (next === undefined) throw new Error(`${sourceLabel}:${lineNo}: trailing escape in string`);
				if (next === "n") out += "\n";
				else if (next === "r") out += "\r";
				else if (next === "t") out += "\t";
				else if (next === '"') out += '"';
				else if (next === "\\") out += "\\";
				else out += next;
			} else {
				out += ch;
			}
		}
		return out;
	}

	if (value.startsWith("'")) {
		if (value.length < 2 || !value.endsWith("'")) {
			throw new Error(`${sourceLabel}:${lineNo}: unclosed single-quoted string`);
		}
		return value.slice(1, -1).replaceAll("''", "'");
	}

	if (value.startsWith("[")) {
		if (!value.endsWith("]")) throw new Error(`${sourceLabel}:${lineNo}: unclosed flow array`);
		const inner = value.slice(1, -1).trim();
		if (!inner) return [];
		return splitFlowElements(inner, sourceLabel, lineNo).map((item) => parseYamlScalar(item, sourceLabel, lineNo));
	}

	if (value.startsWith("{")) {
		if (!value.endsWith("}")) throw new Error(`${sourceLabel}:${lineNo}: unclosed flow mapping`);
		const inner = value.slice(1, -1).trim();
		if (!inner) return {};
		const obj: Record<string, unknown> = Object.create(null);
		for (const entry of splitFlowElements(inner, sourceLabel, lineNo)) {
			const colon = findMappingColon(entry);
			if (colon <= 0) throw new Error(`${sourceLabel}:${lineNo}: invalid flow mapping entry`);
			const key = parseMappingKey(entry.slice(0, colon).trim(), sourceLabel, lineNo);
			if (Object.hasOwn(obj, key)) throw new Error(`${sourceLabel}:${lineNo}: duplicate key "${key}"`);
			obj[key] = parseYamlScalar(entry.slice(colon + 1), sourceLabel, lineNo);
		}
		return { ...obj };
	}

	if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) {
		const num = Number(value);
		if (Number.isFinite(num)) return num;
	}

	return value;
}

function parseMappingKey(raw: string, sourceLabel: string, lineNo: number): string {
	const parsed = parseYamlScalar(raw, sourceLabel, lineNo);
	if (typeof parsed !== "string" || parsed.length === 0) {
		throw new Error(`${sourceLabel}:${lineNo}: mapping key must be a non-empty string`);
	}
	return parsed;
}

function tokenizeYamlLines(yamlText: string, sourceLabel: string): { lines: YamlLine[]; rawLines: string[] } {
	const normalized = yamlText.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
	const rawLines = normalized.split("\n");
	const lines: YamlLine[] = [];

	for (let i = 0; i < rawLines.length; i++) {
		const raw = rawLines[i] ?? "";
		if (/^\s*$/.test(raw)) continue;
		const leadingMatch = /^([ \t]*)/.exec(raw);
		const leading = leadingMatch?.[1] ?? "";
		if (leading.includes("\t")) {
			throw new Error(`${sourceLabel}:${i + 1}: tab indentation is not allowed in YAML`);
		}
		const trimmed = stripInlineComment(raw.slice(leading.length));
		if (trimmed.length === 0) continue;
		if (leading.length === 0 && (trimmed === "---" || trimmed === "...")) continue;
		lines.push({ lineNo: i + 1, indent: leading.length, text: trimmed });
	}
	return { lines, rawLines };
}

function parseBlockScalar(
	rawLines: string[],
	headerLineNo: number,
	parentIndent: number,
	indicator: string,
	lines: YamlLine[],
	nextIndex: number,
): { value: string; nextIndex: number } {
	const folded = indicator.startsWith(">");
	const stripFinal = indicator.endsWith("-");
	const startRawIdx = headerLineNo; // 1-based headerLineNo -> next raw line is index headerLineNo
	let blockIndent: number | undefined;
	const collected: string[] = [];
	let endRawIdx = startRawIdx;

	for (let r = startRawIdx; r < rawLines.length; r++) {
		const raw = rawLines[r] ?? "";
		if (/^\s*$/.test(raw)) {
			collected.push("");
			endRawIdx = r + 1;
			continue;
		}
		const indent = raw.length - raw.trimStart().length;
		if (indent <= parentIndent) break;
		if (blockIndent === undefined) blockIndent = indent;
		if (indent < blockIndent) break;
		collected.push(raw.slice(blockIndent));
		endRawIdx = r + 1;
	}

	while (collected.length > 0 && collected[collected.length - 1] === "") {
		collected.pop();
	}

	let idx = nextIndex;
	while (idx < lines.length && (lines[idx]?.lineNo ?? 0) <= endRawIdx) {
		idx++;
	}

	const joined = folded ? collected.join(" ").replace(/\s+/g, " ").trim() : collected.join("\n");
	return { value: stripFinal ? joined : joined, nextIndex: idx };
}

export function parseSimpleYaml(yamlText: string, sourceLabel = "<yaml>"): Record<string, unknown> {
	const { lines, rawLines } = tokenizeYamlLines(yamlText, sourceLabel);
	if (lines.length === 0) return {};

	function parseSequence(startIdx: number, expectedIndent: number): { value: unknown[]; nextIndex: number } {
		const items: unknown[] = [];
		let idx = startIdx;

		while (idx < lines.length) {
			const line = lines[idx];
			if (!line || line.indent < expectedIndent) break;
			if (line.indent > expectedIndent) {
				throw new Error(`${sourceLabel}:${line.lineNo}: unexpected indentation in sequence`);
			}
			if (!(line.text === "-" || line.text.startsWith("- "))) break;

			const rest = line.text === "-" ? "" : line.text.slice(2).trim();
			idx++;

			if (rest.length === 0) {
				const next = lines[idx];
				if (next && next.indent > expectedIndent) {
					const nested = parseNode(idx, next.indent);
					items.push(nested.value);
					idx = nested.nextIndex;
				} else {
					items.push(null);
				}
				continue;
			}

			items.push(parseYamlScalar(rest, sourceLabel, line.lineNo));
		}

		return { value: items, nextIndex: idx };
	}

	function parseMapping(
		startIdx: number,
		expectedIndent: number,
	): { value: Record<string, unknown>; nextIndex: number } {
		const record: Record<string, unknown> = Object.create(null);
		let idx = startIdx;

		while (idx < lines.length) {
			const line = lines[idx];
			if (!line || line.indent < expectedIndent) break;
			if (line.indent > expectedIndent) {
				throw new Error(`${sourceLabel}:${line.lineNo}: unexpected indentation`);
			}
			if (line.text === "-" || line.text.startsWith("- ")) {
				throw new Error(`${sourceLabel}:${line.lineNo}: unexpected sequence item inside mapping`);
			}

			const colonIdx = findMappingColon(line.text);
			if (colonIdx <= 0) {
				throw new Error(`${sourceLabel}:${line.lineNo}: expected "key: value" mapping entry`);
			}

			const key = parseMappingKey(line.text.slice(0, colonIdx).trim(), sourceLabel, line.lineNo);
			if (Object.hasOwn(record, key)) {
				throw new Error(`${sourceLabel}:${line.lineNo}: duplicate key "${key}"`);
			}
			const rest = line.text.slice(colonIdx + 1).trim();
			idx++;

			if (rest === "|" || rest === "|-" || rest === ">" || rest === ">-") {
				const block = parseBlockScalar(rawLines, line.lineNo, line.indent, rest, lines, idx);
				record[key] = block.value;
				idx = block.nextIndex;
				continue;
			}

			if (rest.length > 0) {
				record[key] = parseYamlScalar(rest, sourceLabel, line.lineNo);
				continue;
			}

			// Value on following lines (mapping or sequence)
			const next = lines[idx];
			if (next) {
				if (next.indent > expectedIndent) {
					const nested = parseNode(idx, next.indent);
					record[key] = nested.value;
					idx = nested.nextIndex;
					continue;
				}
				// YAML allows sequence items at the same indent as the mapping key.
				if (next.indent === expectedIndent && (next.text === "-" || next.text.startsWith("- "))) {
					const nested = parseSequence(idx, expectedIndent);
					record[key] = nested.value;
					idx = nested.nextIndex;
					continue;
				}
			}

			record[key] = null;
		}

		return { value: { ...record }, nextIndex: idx };
	}

	function parseNode(startIdx: number, expectedIndent: number): { value: unknown; nextIndex: number } {
		const first = lines[startIdx];
		if (!first) return { value: null, nextIndex: startIdx };
		if (first.text === "-" || first.text.startsWith("- ")) {
			return parseSequence(startIdx, expectedIndent);
		}
		return parseMapping(startIdx, expectedIndent);
	}

	const rootLine = lines[0];
	if (!rootLine) return {};
	if (rootLine.text === "-" || rootLine.text.startsWith("- ")) {
		throw new Error(`${sourceLabel}:${rootLine.lineNo}: top-level YAML document must be a mapping`);
	}
	const result = parseMapping(0, rootLine.indent);
	const extra = lines[result.nextIndex];
	if (extra) {
		throw new Error(`${sourceLabel}:${extra.lineNo}: unexpected trailing content`);
	}
	return result.value;
}

export function parseAgentMarkdown(
	content: string,
	sourceLabel = "<markdown>",
): { frontmatter: Record<string, unknown>; body: string } {
	const normalized = content.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
	const lines = normalized.split("\n");
	if (lines[0]?.trim() !== "---") {
		throw new Error(`${sourceLabel}: missing YAML frontmatter opening "---"`);
	}
	let closeIdx = -1;
	for (let i = 1; i < lines.length; i++) {
		const trimmed = lines[i]?.trim();
		if (trimmed === "---" || trimmed === "...") {
			closeIdx = i;
			break;
		}
	}
	if (closeIdx < 0) {
		throw new Error(`${sourceLabel}: unclosed YAML frontmatter (missing closing "---")`);
	}

	const yamlBlock = lines.slice(1, closeIdx).join("\n");
	const frontmatter = parseSimpleYaml(yamlBlock, sourceLabel);
	const body = lines
		.slice(closeIdx + 1)
		.join("\n")
		.trim();
	return { frontmatter, body };
}

// ---------------------------------------------------------------------------
// Authority tool ceiling enforcement
// ---------------------------------------------------------------------------

function compileWildcard(pattern: string): (candidate: string) => boolean {
	if (pattern === "*") return () => true;
	if (!pattern.includes("*")) return (candidate) => candidate === pattern;
	const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*");
	const regex = new RegExp(`^${escaped}$`);
	return (candidate) => regex.test(candidate);
}

function isSelectorForbiddenForAuthority(authority: TaskAuthority, entry: string): boolean {
	if (NESTED_DELEGATION_TOOLS.has(entry)) return true;

	const colonIdx = entry.indexOf(":");
	const prefix = colonIdx > 0 ? entry.slice(0, colonIdx) : undefined;
	const rest = colonIdx > 0 ? entry.slice(colonIdx + 1) : entry;

	if (authority === "verify" || authority === "write") {
		if (!prefix && rest.includes("*")) {
			// Wildcard matching nested delegation is handled by CHILD_EXCLUDED_TOOLS; exact forbidden names stripped above.
			return false;
		}
		return false;
	}

	// authority === "read" | "artifact"
	if (prefix === "group") {
		return rest === "write";
	}
	if (prefix === "package") {
		return READ_AND_ARTIFACT_FORBIDDEN_PACKAGES.has(rest);
	}
	if (prefix === "mcp") {
		// Arbitrary MCP server namespaces can execute state-mutating actions (e.g. cua-driver).
		// Read-only MCP resource tools (read_mcp_resource, list_mcp_resources) are exact tool names.
		return true;
	}
	if (prefix === "extension") {
		return false;
	}

	// Exact or wildcard tool name
	if (READ_AND_ARTIFACT_FORBIDDEN_TOOLS.has(entry)) return true;
	if (authority === "read" && entry === "herald_artifact") return true;

	if (entry.includes("*")) {
		const matcher = compileWildcard(entry);
		for (const forbidden of READ_AND_ARTIFACT_FORBIDDEN_TOOLS) {
			if (matcher(forbidden)) return true;
		}
		if (authority === "read" && matcher("herald_artifact")) return true;
	}

	return false;
}

function isOptionalSelector(entry: string): boolean {
	if (entry.startsWith("package:") || entry.startsWith("mcp:") || entry.startsWith("extension:")) {
		return true;
	}
	return OPTIONAL_HOST_TOOLS.has(entry);
}

function selectorMatchesHost(entry: string, availableHostTools: readonly PolicyTool[]): boolean {
	try {
		const [rule] = toolRules([entry]);
		if (!rule) return false;
		return availableHostTools.some((tool) => rule.matches(tool));
	} catch {
		return false;
	}
}

/**
 * Enforces the security capability ceiling for a task authority on an agent's tool allowlist.
 *
 * - Strips `NESTED_DELEGATION_TOOLS` on all authorities.
 * - For `read` and `artifact`, strips `bash`, `powershell`, `edit`, `write`, `group:write`,
 *   `package:realtasks`, and mutating `mcp:*` selectors while preserving `codemode`, `load_skill`,
 *   `fffind`, `ffgrep`, `package:pi-web-access`, `package:@ff-labs/pi-fff`, `package:pi-smart-compact`,
 *   and MCP read resource tools (`read_mcp_resource`, `list_mcp_resources`, `list_mcp_resource_templates`).
 * - When `availableHostTools` is provided, gracefully skips uninstalled optional `package:*`, `mcp:*`,
 *   `extension:*`, and optional tool selectors rather than failing zero-config startup.
 */
export function enforceAuthorityToolCeiling(
	authority: TaskAuthority,
	allowlist: readonly string[] | undefined,
	availableHostTools?: readonly PolicyTool[],
): ToolCeilingResult {
	const stripped: string[] = [];
	const skippedUnavailable: string[] = [];

	if (allowlist === undefined) {
		if (authority === "verify" || authority === "write") {
			return { allowedTools: undefined, stripped, skippedUnavailable };
		}
		if (availableHostTools) {
			const defaults = new Set<string>(defaultReadOnlyAllowedTools(availableHostTools));
			for (const candidate of ["codemode", ...MCP_READ_RESOURCE_TOOLS]) {
				if (availableHostTools.some((tool) => tool.name === candidate)) {
					defaults.add(candidate);
				}
			}
			if (authority === "artifact" && availableHostTools.some((tool) => tool.name === "herald_artifact")) {
				defaults.add("herald_artifact");
			}
			return { allowedTools: [...defaults], stripped, skippedUnavailable };
		}
		const fallbackDefaults = [
			"group:read",
			"codemode",
			"load_skill",
			"fffind",
			"ffgrep",
			"read_mcp_resource",
			"list_mcp_resources",
			"list_mcp_resource_templates",
			...(authority === "artifact" ? ["herald_artifact"] : []),
		];
		return { allowedTools: fallbackDefaults, stripped, skippedUnavailable };
	}

	const kept: string[] = [];
	const seen = new Set<string>();

	for (const entry of allowlist) {
		if (seen.has(entry)) continue;
		seen.add(entry);

		if (isSelectorForbiddenForAuthority(authority, entry)) {
			stripped.push(entry);
			continue;
		}

		if (availableHostTools !== undefined) {
			const matchesHost = selectorMatchesHost(entry, availableHostTools);
			if (!matchesHost && isOptionalSelector(entry)) {
				skippedUnavailable.push(entry);
				continue;
			}
			// On read/artifact, ensure a package/extension selector doesn't smuggle write/shell tools on this host.
			if (
				(authority === "read" || authority === "artifact") &&
				(entry.startsWith("package:") || entry.startsWith("extension:"))
			) {
				const [rule] = toolRules([entry]);
				const matchedTools = rule ? availableHostTools.filter((tool) => rule.matches(tool)) : [];
				if (matchedTools.some((tool) => READ_AND_ARTIFACT_FORBIDDEN_TOOLS.has(tool.name))) {
					stripped.push(entry);
					continue;
				}
			}
		}

		kept.push(entry);
	}

	return { allowedTools: kept, stripped, skippedUnavailable };
}

// ---------------------------------------------------------------------------
// Agent frontmatter & overlay validation / merging
// ---------------------------------------------------------------------------

function assertValidAgentName(name: string, sourceLabel: string): void {
	if (!AGENT_NAME_RE.test(name) || RESERVED_AGENT_NAMES.has(name)) {
		throw new Error(`${sourceLabel}: invalid agent name "${name}" (must match ${AGENT_NAME_RE.source})`);
	}
}

interface ParsedAgentFields {
	name?: string;
	description?: string;
	authority?: TaskAuthority;
	tier?: CapabilityTier | null;
	diversity?: DiversityPolicy | null;
	preset?: string | null;
	model?: string | null;
	thinking?: ModelThinkingLevel | null;
	allowResume?: boolean;
	skills?: boolean | null;
	codemodeOnly?: AgentCodemodeOnly | null;
	exclusiveGroup?: string | null;
	preflightChecks?: string[] | null;
	tools?: { allow: string[] } | null;
}

function validateAgentFields(
	raw: Record<string, unknown>,
	kind: "full" | "overlay",
	sourceLabel: string,
): ParsedAgentFields {
	for (const key of Object.keys(raw)) {
		if (key === "systemPrompt" || key === "systemPromptFile") {
			if (kind === "overlay") {
				throw new Error(`${sourceLabel}: .yml overlay cannot set "${key}"; use a .md file for full prompt overrides`);
			}
			throw new Error(`${sourceLabel}: "${key}" is not allowed in frontmatter; write the prompt in the Markdown body`);
		}
		if (!ALLOWED_AGENT_FIELDS.has(key)) {
			throw new Error(`${sourceLabel}: unknown agent field "${key}"`);
		}
	}

	const out: ParsedAgentFields = {};

	if (raw.name !== undefined) {
		if (typeof raw.name !== "string") throw new Error(`${sourceLabel}: "name" must be a string`);
		assertValidAgentName(raw.name, sourceLabel);
		out.name = raw.name;
	}

	if (raw.description !== undefined) {
		if (
			typeof raw.description !== "string" ||
			!/\S/.test(raw.description) ||
			SINGLE_LINE_FORBIDDEN_RE.test(raw.description)
		) {
			throw new Error(`${sourceLabel}: "description" must be a non-empty single-line string`);
		}
		out.description = raw.description.trim();
	}

	if (raw.authority !== undefined) {
		if (typeof raw.authority !== "string" || !TASK_AUTHORITY_SET.has(raw.authority)) {
			throw new Error(`${sourceLabel}: invalid authority "${String(raw.authority)}"`);
		}
		out.authority = raw.authority as TaskAuthority;
	}

	if (raw.tier !== undefined) {
		if (raw.tier === null) {
			if (kind === "overlay") out.tier = null;
		} else if (typeof raw.tier === "string" && CAPABILITY_TIER_SET.has(raw.tier)) {
			out.tier = raw.tier as CapabilityTier;
		} else {
			throw new Error(`${sourceLabel}: invalid tier "${String(raw.tier)}"`);
		}
	}

	if (raw.diversity !== undefined) {
		if (raw.diversity === null) {
			if (kind === "overlay") out.diversity = null;
		} else if (typeof raw.diversity === "string" && DIVERSITY_SET.has(raw.diversity)) {
			out.diversity = raw.diversity as DiversityPolicy;
		} else {
			throw new Error(`${sourceLabel}: invalid diversity "${String(raw.diversity)}"`);
		}
	}

	if (raw.preset !== undefined) {
		if (raw.preset === null) {
			if (kind === "overlay") out.preset = null;
		} else if (typeof raw.preset === "string" && PRESET_NAME_RE.test(raw.preset)) {
			out.preset = raw.preset;
		} else {
			throw new Error(`${sourceLabel}: invalid preset "${String(raw.preset)}"`);
		}
	}

	if (raw.model !== undefined) {
		if (raw.model === null) {
			if (kind === "overlay") out.model = null;
		} else if (typeof raw.model === "string" && EXACT_MODEL_RE.test(raw.model)) {
			out.model = raw.model;
		} else {
			throw new Error(`${sourceLabel}: "model" must be an exact provider/model ID`);
		}
	}

	if (raw.thinking !== undefined) {
		if (raw.thinking === null) {
			if (kind === "overlay") out.thinking = null;
		} else if (typeof raw.thinking === "string" && THINKING_LEVEL_SET.has(raw.thinking)) {
			out.thinking = raw.thinking as ModelThinkingLevel;
		} else {
			throw new Error(`${sourceLabel}: invalid thinking level "${String(raw.thinking)}"`);
		}
	}

	if (typeof out.preset === "string" && (typeof out.model === "string" || typeof out.thinking === "string")) {
		throw new Error(`${sourceLabel}: cannot combine "preset" with "model" or "thinking"`);
	}

	if (raw.allowResume !== undefined) {
		if (typeof raw.allowResume !== "boolean") {
			throw new Error(`${sourceLabel}: "allowResume" must be a boolean`);
		}
		out.allowResume = raw.allowResume;
	}

	if (raw.skills !== undefined) {
		if (raw.skills === null) {
			if (kind === "overlay") out.skills = null;
		} else if (typeof raw.skills === "boolean") {
			out.skills = raw.skills;
		} else {
			throw new Error(`${sourceLabel}: "skills" must be a boolean`);
		}
	}

	if (raw.codemodeOnly !== undefined) {
		if (raw.codemodeOnly === null) {
			if (kind === "overlay") out.codemodeOnly = null;
		} else if (typeof raw.codemodeOnly === "boolean" || raw.codemodeOnly === "lookup") {
			out.codemodeOnly = raw.codemodeOnly;
		} else {
			throw new Error(`${sourceLabel}: "codemodeOnly" must be true, false, or "lookup"`);
		}
	}

	if (raw.exclusiveGroup !== undefined) {
		if (raw.exclusiveGroup === null || raw.exclusiveGroup === false) {
			if (kind === "overlay") out.exclusiveGroup = null;
		} else if (typeof raw.exclusiveGroup === "string" && EXCLUSIVE_GROUP_RE.test(raw.exclusiveGroup)) {
			out.exclusiveGroup = raw.exclusiveGroup;
		} else {
			throw new Error(`${sourceLabel}: invalid exclusiveGroup "${String(raw.exclusiveGroup)}"`);
		}
	}

	if (raw.preflightChecks !== undefined) {
		if (raw.preflightChecks === null) {
			if (kind === "overlay") out.preflightChecks = null;
		} else if (
			Array.isArray(raw.preflightChecks) &&
			raw.preflightChecks.length > 0 &&
			raw.preflightChecks.length <= 8 &&
			raw.preflightChecks.every((item) => typeof item === "string" && /\S/.test(item))
		) {
			out.preflightChecks = raw.preflightChecks.map((item) => item.trim());
		} else {
			throw new Error(`${sourceLabel}: "preflightChecks" must be a non-empty array of 1-8 commands`);
		}
	}

	if (raw.tools !== undefined) {
		if (raw.tools === null) {
			if (kind === "overlay") out.tools = null;
		} else if (isPlainRecord(raw.tools)) {
			for (const toolKey of Object.keys(raw.tools)) {
				if (toolKey !== "allow") {
					throw new Error(`${sourceLabel}: unknown tools field "${toolKey}" (only "allow" is supported)`);
				}
			}
			const allow = raw.tools.allow;
			if (!Array.isArray(allow) || !allow.every((entry) => typeof entry === "string" && /\S/.test(entry))) {
				throw new Error(`${sourceLabel}: "tools.allow" must be an array of non-empty strings`);
			}
			// Validate selector syntax using config's toolRules compiler.
			try {
				toolRules(allow);
			} catch (error) {
				throw new Error(`${sourceLabel}: ${errorMessage(error)}`);
			}
			out.tools = { allow: [...new Set(allow)] };
		} else {
			throw new Error(`${sourceLabel}: "tools" must be a mapping with an "allow" list`);
		}
	}

	return out;
}

function buildFullAgent(
	stem: string,
	fields: ParsedAgentFields,
	body: string,
	source: AgentSourceLayer,
	filePath: string,
	priorLayers?: AgentSourceLayer[],
): AgentDefinition {
	assertValidAgentName(stem, filePath);
	if (fields.name !== undefined && fields.name !== stem) {
		throw new Error(`${filePath}: frontmatter name "${fields.name}" does not match filename "${stem}"`);
	}
	if (!fields.description) {
		throw new Error(`${filePath}: full agent definition requires a non-empty "description"`);
	}

	const def: AgentDefinition = {
		name: stem,
		description: fields.description,
		authority: fields.authority ?? "write",
		allowResume: fields.allowResume ?? true,
		source,
		overrideKind: "full",
		filePath,
		layers: [...(priorLayers ?? []), source],
	};

	if (fields.tier) def.tier = fields.tier;
	if (fields.diversity) def.diversity = fields.diversity;
	if (fields.preset) def.preset = fields.preset;
	if (fields.model) def.model = fields.model;
	if (fields.thinking) def.thinking = fields.thinking;
	if (fields.skills !== undefined && fields.skills !== null) def.skills = fields.skills;
	if (fields.codemodeOnly !== undefined && fields.codemodeOnly !== null) def.codemodeOnly = fields.codemodeOnly;
	if (fields.exclusiveGroup) def.exclusiveGroup = fields.exclusiveGroup;
	if (fields.preflightChecks) def.preflightChecks = [...fields.preflightChecks];
	if (fields.tools) def.tools = { allow: [...fields.tools.allow] };
	if (body.length > 0) def.systemPrompt = body;

	return def;
}

function applyOverlayAgent(
	base: AgentDefinition,
	stem: string,
	fields: ParsedAgentFields,
	source: AgentSourceLayer,
	filePath: string,
): AgentDefinition {
	if (fields.name !== undefined && fields.name !== stem) {
		throw new Error(`${filePath}: overlay name "${fields.name}" does not match filename "${stem}"`);
	}

	const merged: AgentDefinition = cloneAgentDefinition(base);
	merged.source = source;
	merged.overrideKind = "overlay";
	merged.filePath = filePath;
	merged.layers = [...base.layers, source];

	if (fields.description !== undefined) merged.description = fields.description;
	if (fields.authority !== undefined) merged.authority = fields.authority;
	if (fields.allowResume !== undefined) merged.allowResume = fields.allowResume;

	if (fields.tier === null) delete merged.tier;
	else if (fields.tier !== undefined) merged.tier = fields.tier;

	if (fields.diversity === null) delete merged.diversity;
	else if (fields.diversity !== undefined) merged.diversity = fields.diversity;

	if (fields.preset === null) {
		delete merged.preset;
	} else if (fields.preset !== undefined) {
		merged.preset = fields.preset;
		delete merged.model;
		delete merged.thinking;
	}

	if (fields.model === null) {
		delete merged.model;
	} else if (fields.model !== undefined) {
		merged.model = fields.model;
		delete merged.preset;
	}

	if (fields.thinking === null) {
		delete merged.thinking;
	} else if (fields.thinking !== undefined) {
		merged.thinking = fields.thinking;
		delete merged.preset;
	}

	if (fields.skills === null) delete merged.skills;
	else if (fields.skills !== undefined) merged.skills = fields.skills;

	if (fields.codemodeOnly === null) delete merged.codemodeOnly;
	else if (fields.codemodeOnly !== undefined) merged.codemodeOnly = fields.codemodeOnly;

	if (fields.exclusiveGroup === null) delete merged.exclusiveGroup;
	else if (fields.exclusiveGroup !== undefined) merged.exclusiveGroup = fields.exclusiveGroup;

	if (fields.preflightChecks === null) delete merged.preflightChecks;
	else if (fields.preflightChecks !== undefined) merged.preflightChecks = [...fields.preflightChecks];

	if (fields.tools === null) delete merged.tools;
	else if (fields.tools !== undefined) merged.tools = { allow: [...fields.tools.allow] };

	return merged;
}

function cloneAgentDefinition(def: AgentDefinition): AgentDefinition {
	return {
		...def,
		...(def.preflightChecks ? { preflightChecks: [...def.preflightChecks] } : {}),
		...(def.tools ? { tools: { allow: [...def.tools.allow] } } : {}),
		layers: [...def.layers],
	};
}

// ---------------------------------------------------------------------------
// Directory scanning & bundled cache
// ---------------------------------------------------------------------------

let bundledCache: ReadonlyMap<string, AgentDefinition> | undefined;

export function clearBundledAgentCache(): void {
	bundledCache = undefined;
}

interface DiscoveredLayerFile {
	stem: string;
	kind: "md" | "yml";
	filePath: string;
}

async function scanAgentDirectory(
	dirPath: string,
	options: { allowSymlinks: boolean; containWithin?: string },
): Promise<DiscoveredLayerFile[]> {
	let entries: string[];
	try {
		entries = await readdir(dirPath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return [];
		throw error;
	}

	const byStem = new Map<string, DiscoveredLayerFile>();
	const sorted = entries.sort();

	for (const entry of sorted) {
		if (entry.startsWith(".")) continue;
		const ext = extname(entry).toLowerCase();
		if (ext !== ".md" && ext !== ".yml" && ext !== ".yaml") continue;

		const fullPath = join(dirPath, entry);
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await lstat(fullPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}

		if (info.isSymbolicLink()) {
			if (!options.allowSymlinks) continue;
			if (options.containWithin) {
				const resolvedTarget = await realpath(fullPath).catch(() => undefined);
				if (!resolvedTarget || !isWithinDirectory(resolve(options.containWithin), resolvedTarget)) {
					continue;
				}
			}
		} else if (!info.isFile()) {
			continue;
		}

		const stem = basename(entry, extname(entry));
		const kind: "md" | "yml" = ext === ".md" ? "md" : "yml";
		const existing = byStem.get(stem);
		if (existing) {
			throw new Error(
				`Conflicting agent definitions for "${stem}" in ${dirPath}: found both ${basename(existing.filePath)} and ${entry}`,
			);
		}
		byStem.set(stem, { stem, kind, filePath: fullPath });
	}

	return [...byStem.values()];
}

async function loadBundledAgents(bundledDir: string): Promise<ReadonlyMap<string, AgentDefinition>> {
	const isDefaultDir = bundledDir === DEFAULT_BUNDLED_DIR;
	if (isDefaultDir && bundledCache) {
		return bundledCache;
	}

	const files = await scanAgentDirectory(bundledDir, { allowSymlinks: false });
	const map = new Map<string, AgentDefinition>();

	const parsed = await Promise.all(
		files.map(async (file) => {
			if (file.kind !== "md") {
				throw new Error(`Bundled agent "${file.filePath}" must be a .md file`);
			}
			const content = await readFile(file.filePath, "utf8");
			const { frontmatter, body } = parseAgentMarkdown(content, file.filePath);
			const fields = validateAgentFields(frontmatter, "full", file.filePath);
			return buildFullAgent(file.stem, fields, body, "bundled", file.filePath);
		}),
	);

	for (const agent of parsed) {
		map.set(agent.name, agent);
	}

	if (isDefaultDir) {
		bundledCache = map;
	}
	return map;
}

function inferLegacyAuthority(allowlist: readonly string[] | undefined): TaskAuthority {
	if (!allowlist || allowlist.length === 0) return "write";
	const hasWriteOrShell = allowlist.some((entry) => isSelectorForbiddenForAuthority("read", entry));
	return hasWriteOrShell ? "write" : "read";
}

function mergeLegacyProfiles(
	agents: Map<string, AgentDefinition>,
	legacyConfig: Pick<HeraldConfig, "profiles" | "modelPresets"> | undefined,
): void {
	const profiles = legacyConfig?.profiles;
	if (!profiles) return;

	for (const [name, profile] of Object.entries(profiles)) {
		if (!AGENT_NAME_RE.test(name) || RESERVED_AGENT_NAMES.has(name)) continue;
		const existing = agents.get(name);
		if (existing && profile.systemPrompt === undefined) {
			const merged = cloneAgentDefinition(existing);
			merged.source = "legacy-config";
			merged.overrideKind = "overlay";
			merged.layers = [...existing.layers, "legacy-config"];
			merged.description = profile.description;
			if (profile.allowResume !== undefined) merged.allowResume = profile.allowResume;
			if (profile.skills !== undefined) merged.skills = profile.skills;
			if (profile.codemodeOnly !== undefined) merged.codemodeOnly = profile.codemodeOnly;
			if (profile.exclusiveGroup === false) delete merged.exclusiveGroup;
			else if (typeof profile.exclusiveGroup === "string") merged.exclusiveGroup = profile.exclusiveGroup;
			if (profile.preflightChecks) merged.preflightChecks = [...profile.preflightChecks];
			if (profile.preset) {
				merged.preset = profile.preset;
				if (profile.model) merged.model = profile.model;
				if (profile.thinking) merged.thinking = profile.thinking;
			} else {
				if (profile.model) {
					merged.model = profile.model;
					delete merged.preset;
				}
				if (profile.thinking) {
					merged.thinking = profile.thinking;
				}
			}
			if (profile.tools?.allow) merged.tools = { allow: [...profile.tools.allow] };
			agents.set(name, merged);
			continue;
		}

		const authority = existing?.authority ?? inferLegacyAuthority(profile.tools?.allow);
		const def: AgentDefinition = {
			name,
			description: profile.description,
			authority,
			allowResume: profile.allowResume ?? true,
			source: "legacy-config",
			overrideKind: "full",
			layers: [...(existing?.layers ?? []), "legacy-config"],
		};
		if (profile.preset) def.preset = profile.preset;
		if (profile.model) def.model = profile.model;
		if (profile.thinking) def.thinking = profile.thinking;
		if (profile.skills !== undefined) def.skills = profile.skills;
		if (profile.codemodeOnly !== undefined) def.codemodeOnly = profile.codemodeOnly;
		if (typeof profile.exclusiveGroup === "string") def.exclusiveGroup = profile.exclusiveGroup;
		if (profile.preflightChecks) def.preflightChecks = [...profile.preflightChecks];
		if (profile.tools?.allow) def.tools = { allow: [...profile.tools.allow] };
		if (profile.systemPrompt !== undefined) def.systemPrompt = profile.systemPrompt;
		agents.set(name, def);
	}
}

async function applyDirectoryLayer(
	agents: Map<string, AgentDefinition>,
	dirPath: string,
	scope: "user" | "project",
	options: { allowSymlinks: boolean; containWithin?: string },
): Promise<void> {
	const files = await scanAgentDirectory(dirPath, options);
	if (files.length === 0) return;

	const contents = await Promise.all(
		files.map(async (file) => ({
			file,
			text: await readFile(file.filePath, "utf8"),
		})),
	);

	for (const { file, text } of contents) {
		assertValidAgentName(file.stem, file.filePath);
		const existing = agents.get(file.stem);

		if (file.kind === "md") {
			const { frontmatter, body } = parseAgentMarkdown(text, file.filePath);
			const fields = validateAgentFields(frontmatter, "full", file.filePath);
			const built = buildFullAgent(file.stem, fields, body, scope, file.filePath, existing?.layers);
			agents.set(file.stem, built);
		} else {
			if (!existing) {
				throw new Error(`Orphan agent overlay ${file.filePath}: "${file.stem}" has no lower-layer agent to override`);
			}
			const parsed = parseSimpleYaml(text, file.filePath);
			const fields = validateAgentFields(parsed, "overlay", file.filePath);
			const merged = applyOverlayAgent(existing, file.stem, fields, scope, file.filePath);
			agents.set(file.stem, merged);
		}
	}
}

/**
 * Loads the 3-layer Herald agent catalog with strict precedence:
 *   project (<projectRoot>/.pi/herald/agents/, ONLY when isProjectTrusted === true)
 *   > user (<agentDir>/herald/agents/, plus legacy config.profiles fallback)
 *   > bundled (src/bundled-agents/*.md)
 */
export async function loadAgentCatalog(options: LoadAgentCatalogOptions = {}): Promise<AgentCatalog> {
	const bundledDir = options.bundledAgentsDir ?? DEFAULT_BUNDLED_DIR;
	const bundled = await loadBundledAgents(bundledDir);
	const agents = new Map<string, AgentDefinition>();

	for (const [name, def] of bundled) {
		agents.set(name, cloneAgentDefinition(def));
	}

	mergeLegacyProfiles(agents, options.legacyConfig);

	const userDir = options.userAgentsDir ?? (options.agentDir ? join(options.agentDir, "herald", "agents") : undefined);
	if (userDir) {
		await applyDirectoryLayer(agents, userDir, "user", { allowSymlinks: true });
	}

	// Strictly gate project-layer loading on explicit project trust.
	if (options.isProjectTrusted === true && options.projectRoot) {
		const projectDir = join(options.projectRoot, ".pi", "herald", "agents");
		await applyDirectoryLayer(agents, projectDir, "project", {
			allowSymlinks: true,
			containWithin: options.projectRoot,
		});
	}

	const warnings: string[] = [];
	const record: Record<string, AgentDefinition> = Object.create(null);

	for (const name of [...agents.keys()].sort()) {
		const agent = agents.get(name);
		if (!agent) continue;
		if (agent.tools?.allow !== undefined) {
			const ceiling = enforceAuthorityToolCeiling(agent.authority, agent.tools.allow);
			if (ceiling.stripped.length > 0) {
				warnings.push(
					`Agent "${name}" (${agent.authority}): stripped disallowed tools [${ceiling.stripped.join(", ")}]`,
				);
			}
			agent.tools = { allow: ceiling.allowedTools ?? [] };
		}
		record[name] = agent;
	}

	return {
		agents: { ...record },
		warnings,
		bundledCount: bundled.size,
	};
}

// ---------------------------------------------------------------------------
// Explicit external agent discovery & conversion (never auto-loaded)
// ---------------------------------------------------------------------------

async function scanExternalAgentDir(
	dirPath: string,
	format: ExternalAgentFormat,
	scope: ExternalAgentScope,
): Promise<ExternalAgentCandidate[]> {
	let dirInfo: Awaited<ReturnType<typeof lstat>>;
	try {
		dirInfo = await lstat(dirPath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return [];
		throw error;
	}
	if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) return [];

	const entries = (await readdir(dirPath)).sort();
	const candidates: ExternalAgentCandidate[] = [];

	for (const entry of entries) {
		if (entry.startsWith(".") || extname(entry).toLowerCase() !== ".md") continue;
		const filePath = join(dirPath, entry);
		let fileInfo: Awaited<ReturnType<typeof lstat>>;
		try {
			fileInfo = await lstat(filePath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		// Never follow symlinks during external agent discovery.
		if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) continue;

		const rawMarkdown = await readFile(filePath, "utf8");
		const stem = basename(entry, extname(entry));
		let frontmatter: Record<string, unknown> = {};
		let body = rawMarkdown.trim();
		try {
			const parsed = parseAgentMarkdown(rawMarkdown, filePath);
			frontmatter = parsed.frontmatter;
			body = parsed.body;
		} catch {
			// Gracefully allow external markdown files without valid YAML frontmatter.
		}

		candidates.push({
			format,
			scope,
			name: typeof frontmatter.name === "string" && frontmatter.name.trim() ? frontmatter.name.trim() : stem,
			sourcePath: filePath,
			rawMarkdown,
			frontmatter,
			body,
		});
	}

	return candidates;
}

/**
 * Discovers external agent markdown definitions for explicit `/herald agents import`.
 * Never auto-loaded at runtime; skips project directories unless `isProjectTrusted === true`
 * and skips all symlinks.
 */
export async function discoverImportableExternalAgents(
	options: DiscoverExternalAgentsOptions = {},
): Promise<ExternalAgentCandidate[]> {
	const home = options.homeDir ?? homedir();
	const targets: Array<{ dir: string; format: ExternalAgentFormat; scope: ExternalAgentScope }> = [];

	if (options.isProjectTrusted === true && options.projectRoot) {
		targets.push(
			{ dir: join(options.projectRoot, ".claude", "agents"), format: "claude", scope: "project" },
			{ dir: join(options.projectRoot, ".cursor", "agents"), format: "cursor", scope: "project" },
		);
	}

	targets.push(
		{ dir: join(home, ".claude", "agents"), format: "claude", scope: "user" },
		{ dir: join(home, ".cursor", "agents"), format: "cursor", scope: "user" },
		{
			dir: join(home, ".pi", "agent", "subagent-manager", "agents"),
			format: "pi-subagent-manager",
			scope: "user",
		},
	);

	const batches = await Promise.all(
		targets.map((target) => scanExternalAgentDir(target.dir, target.format, target.scope)),
	);
	return batches.flat();
}

const EXTERNAL_TOOL_MAP: Record<string, string> = {
	read: "read",
	grep: "grep",
	glob: "find",
	find: "find",
	ls: "ls",
	edit: "edit",
	multiedit: "edit",
	write: "write",
	bash: "bash",
	webfetch: "package:pi-web-access",
	websearch: "package:pi-web-access",
	codemode: "codemode",
	fffind: "fffind",
	ffgrep: "ffgrep",
	load_skill: "load_skill",
	skill: "load_skill",
};

const EXTERNAL_READ_ONLY_TOOLS = new Set([
	"read",
	"grep",
	"glob",
	"find",
	"ls",
	"webfetch",
	"websearch",
	"codemode",
	"fffind",
	"ffgrep",
	"load_skill",
	"skill",
]);

const EXTERNAL_KNOWN_KEYS = new Set([
	"name",
	"description",
	"authority",
	"readonly",
	"model",
	"tier",
	"diversity",
	"thinking",
	"preset",
	"tools",
	"disallowedTools",
	"allowResume",
	"codemodeOnly",
	"exclusiveGroup",
	"skills",
	"permissionMode",
]);

function sanitizeExternalAgentName(rawName: string): string {
	let slug = rawName
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (!/^[a-z]/.test(slug)) slug = `agent-${slug || "imported"}`;
	slug = slug.slice(0, 64);
	if (RESERVED_AGENT_NAMES.has(slug)) slug = `agent-${slug}`;
	return slug;
}

function normalizeExternalToolList(rawTools: unknown): string[] | undefined {
	if (typeof rawTools === "string") {
		return rawTools
			.split(",")
			.map((item) => item.trim())
			.filter((item) => item.length > 0);
	}
	if (Array.isArray(rawTools)) {
		return rawTools
			.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
			.map((item) => item.trim());
	}
	if (isPlainRecord(rawTools) && Array.isArray(rawTools.allow)) {
		return rawTools.allow
			.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
			.map((item) => item.trim());
	}
	return undefined;
}

function yamlQuoteIfNeeded(value: string): string {
	if (
		value.length === 0 ||
		value !== value.trim() ||
		/^(?:true|false|null|~|-?\d+(?:\.\d+)?)$/.test(value) ||
		/[:#[\]{},&*?|>!%@`"'\\]/.test(value)
	) {
		return JSON.stringify(value);
	}
	return value;
}

/**
 * Converts a discovered `.claude`, `.cursor`, or `subagent-manager` agent candidate into a
 * valid Herald `.md` agent file, surfacing warnings for unmapped model slugs, dropped fields,
 * or tools stripped by authority ceilings.
 */
export function convertExternalAgentToHeraldMd(candidate: ExternalAgentCandidate): ConvertedExternalAgent {
	const warnings: string[] = [];
	const fm = candidate.frontmatter;

	const rawName = typeof fm.name === "string" && fm.name.trim() ? fm.name.trim() : candidate.name;
	const name = sanitizeExternalAgentName(rawName);
	if (name !== rawName) {
		warnings.push(`Normalized agent name "${rawName}" to "${name}"`);
	}

	let description =
		typeof fm.description === "string"
			? fm.description
					.replace(/[\r\n\t]+/g, " ")
					.replace(/\s+/g, " ")
					.trim()
			: "";
	if (!description) {
		description = `Imported from ${candidate.format} (${rawName})`;
		warnings.push("Missing description; generated a placeholder description");
	}

	const rawTools = normalizeExternalToolList(fm.tools);
	const disallowed = normalizeExternalToolList(fm.disallowedTools)?.map((t) => t.toLowerCase()) ?? [];

	let authority: TaskAuthority = "write";
	if (typeof fm.authority === "string" && TASK_AUTHORITY_SET.has(fm.authority)) {
		authority = fm.authority as TaskAuthority;
	} else if (fm.readonly === true || fm.permissionMode === "plan") {
		authority = "read";
	} else if (
		rawTools &&
		rawTools.length > 0 &&
		rawTools.every((tool) => EXTERNAL_READ_ONLY_TOOLS.has(tool.toLowerCase()))
	) {
		authority = "read";
	} else if (disallowed.includes("bash") && (disallowed.includes("write") || disallowed.includes("edit"))) {
		authority = "read";
	}

	let tier: CapabilityTier | undefined;
	let model: string | undefined;
	if (typeof fm.tier === "string" && CAPABILITY_TIER_SET.has(fm.tier)) {
		tier = fm.tier as CapabilityTier;
	}
	if (typeof fm.model === "string" && fm.model.trim().length > 0) {
		const slug = fm.model.trim();
		const lower = slug.toLowerCase();
		if (lower === "inherit" || lower === "auto") {
			// Inherit parent model cleanly.
		} else if (lower === "haiku" || lower === "fast") {
			tier = "fast";
		} else if (lower === "sonnet" || lower === "balanced") {
			tier = "balanced";
		} else if (lower === "opus" || lower === "deep") {
			tier = "deep";
		} else if (EXACT_MODEL_RE.test(slug)) {
			model = slug;
		} else {
			warnings.push(
				`Unmapped ${candidate.format} model slug "${slug}" was omitted; configure a Herald model or preset manually`,
			);
		}
	}

	const thinking =
		typeof fm.thinking === "string" && THINKING_LEVEL_SET.has(fm.thinking)
			? (fm.thinking as ModelThinkingLevel)
			: undefined;
	const diversity =
		typeof fm.diversity === "string" && DIVERSITY_SET.has(fm.diversity) ? (fm.diversity as DiversityPolicy) : undefined;
	const allowResume = typeof fm.allowResume === "boolean" ? fm.allowResume : true;
	const codemodeOnly =
		typeof fm.codemodeOnly === "boolean" || fm.codemodeOnly === "lookup" ? fm.codemodeOnly : undefined;
	const exclusiveGroup =
		typeof fm.exclusiveGroup === "string" && EXCLUSIVE_GROUP_RE.test(fm.exclusiveGroup) ? fm.exclusiveGroup : undefined;

	let allowTools: string[] | undefined;
	if (rawTools && rawTools.length > 0) {
		const mapped: string[] = [];
		const droppedTools: string[] = [];
		for (const tool of rawTools) {
			if (tool.includes(":")) {
				// Already a Herald selector (group:, package:, mcp:, extension:)
				try {
					toolRules([tool]);
					mapped.push(tool);
				} catch {
					droppedTools.push(tool);
				}
				continue;
			}
			const mappedTool = EXTERNAL_TOOL_MAP[tool.toLowerCase()];
			if (mappedTool) mapped.push(mappedTool);
			else droppedTools.push(tool);
		}
		if (droppedTools.length > 0) {
			warnings.push(`Dropped unsupported tools: ${droppedTools.join(", ")}`);
		}
		const ceiling = enforceAuthorityToolCeiling(authority, mapped);
		if (ceiling.stripped.length > 0) {
			warnings.push(`Stripped tools exceeding authority "${authority}": ${ceiling.stripped.join(", ")}`);
		}
		if (ceiling.allowedTools && ceiling.allowedTools.length > 0) {
			allowTools = ceiling.allowedTools;
		}
	}

	const droppedFields: string[] = [];
	for (const key of Object.keys(fm)) {
		if (!EXTERNAL_KNOWN_KEYS.has(key)) {
			droppedFields.push(key);
		} else if (key === "permissionMode" && fm[key] !== "plan") {
			droppedFields.push(key);
		} else if (key === "disallowedTools") {
			droppedFields.push(key);
		}
	}
	if (droppedFields.length > 0) {
		warnings.push(`Dropped unsupported frontmatter fields: ${droppedFields.sort().join(", ")}`);
	}

	const yamlLines: string[] = [
		"---",
		`name: ${name}`,
		`description: ${yamlQuoteIfNeeded(description)}`,
		`authority: ${authority}`,
	];
	if (tier) yamlLines.push(`tier: ${tier}`);
	if (diversity) yamlLines.push(`diversity: ${diversity}`);
	if (model) yamlLines.push(`model: ${yamlQuoteIfNeeded(model)}`);
	if (thinking) yamlLines.push(`thinking: ${thinking}`);
	yamlLines.push(`allowResume: ${allowResume}`);
	if (codemodeOnly !== undefined) yamlLines.push(`codemodeOnly: ${codemodeOnly}`);
	if (exclusiveGroup) yamlLines.push(`exclusiveGroup: ${exclusiveGroup}`);
	if (allowTools && allowTools.length > 0) {
		yamlLines.push("tools:");
		yamlLines.push("  allow:");
		for (const entry of allowTools) {
			yamlLines.push(`    - ${entry}`);
		}
	}
	yamlLines.push("---");

	const body = candidate.body.trim();
	const markdown = body.length > 0 ? `${yamlLines.join("\n")}\n\n${body}\n` : `${yamlLines.join("\n")}\n`;

	return {
		name,
		targetFilename: `${name}.md`,
		markdown,
		warnings,
	};
}
