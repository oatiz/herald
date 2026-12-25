export const CHILD_STRIPPED_SECTIONS = [
	"english_coach",
	"herald_lead",
	"herald_policy",
	"herald_strategy",
	"herald_detached",
	"herald_contract",
] as const;

export function hasChildStrippedSections(sections?: Record<string, unknown>): boolean {
	if (!sections) return false;
	return CHILD_STRIPPED_SECTIONS.some((key) => Object.hasOwn(sections, key));
}

export function pruneChildSystemSections(sections?: Record<string, unknown>): boolean {
	if (!sections) return false;
	let pruned = false;
	for (const key of CHILD_STRIPPED_SECTIONS) {
		if (Object.hasOwn(sections, key)) {
			delete sections[key];
			pruned = true;
		}
	}
	return pruned;
}

export type CodemodeOnlyMode = true | "lookup";

export const LOOKUP_CODEMODE_TOOLS = new Set(["fffind", "ffgrep", "fff-multi-grep", "grep", "find", "ls"]);

export interface HiddenCodemodeToolSpec {
	name: string;
	description?: string;
	parameters?: unknown;
	outputSchema?: unknown;
	guidelines?: readonly string[];
}

const MAX_SCHEMA_DEPTH = 6;
const MAX_RENDERED_INPUT_TYPE_CHARS = 1200;
const VALID_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function computeCodemodeOnlyHiddenTools(
	declaredToolNames: readonly string[],
	keepDirectNames: ReadonlySet<string>,
	mode: CodemodeOnlyMode = true,
): string[] | undefined {
	if (!declaredToolNames.includes("codemode")) return undefined;
	const hidden =
		mode === "lookup"
			? declaredToolNames.filter((name) => LOOKUP_CODEMODE_TOOLS.has(name) && !keepDirectNames.has(name))
			: declaredToolNames.filter((name) => !keepDirectNames.has(name));
	return hidden.length > 0 ? hidden : undefined;
}

function isSchemaRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toCodemodeIdentifier(name: string): string {
	const sanitized = name.replace(/[^A-Za-z0-9_$]/g, "_");
	if (!sanitized) return "_";
	return /^[0-9]/.test(sanitized) ? `_${sanitized}` : sanitized;
}

function formatPropertyKey(key: string): string {
	return VALID_IDENTIFIER_RE.test(key) ? key : JSON.stringify(key);
}

function formatLiteral(value: unknown): string {
	if (value === undefined) return "undefined";
	const json = JSON.stringify(value);
	return json ?? "unknown";
}

function renderPrimitiveType(typeName: string): string | undefined {
	switch (typeName) {
		case "string":
			return "string";
		case "number":
		case "integer":
			return "number";
		case "boolean":
			return "boolean";
		case "null":
			return "null";
		default:
			return undefined;
	}
}

function renderSchemaUnion(variants: readonly unknown[], depth: number): string {
	const seen = new Set<string>();
	const rendered: string[] = [];
	for (const variant of variants) {
		const part = renderJsonSchemaType(variant, depth + 1);
		if (!seen.has(part)) {
			seen.add(part);
			rendered.push(part);
		}
	}
	return rendered.length > 0 ? rendered.join(" | ") : "unknown";
}

function renderJsonSchemaType(schema: unknown, depth: number): string {
	if (depth > MAX_SCHEMA_DEPTH || !isSchemaRecord(schema)) return "unknown";

	if ("const" in schema) return formatLiteral(schema.const);
	if (Array.isArray(schema.enum) && schema.enum.length > 0) {
		return schema.enum.map(formatLiteral).join(" | ");
	}

	if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
		return renderSchemaUnion(schema.anyOf, depth);
	}
	if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
		return renderSchemaUnion(schema.oneOf, depth);
	}

	if (Array.isArray(schema.type) && schema.type.length > 0) {
		const seen = new Set<string>();
		const parts: string[] = [];
		for (const entry of schema.type) {
			if (typeof entry !== "string") continue;
			const part = renderPrimitiveType(entry) ?? renderJsonSchemaType({ ...schema, type: entry }, depth + 1);
			if (!seen.has(part)) {
				seen.add(part);
				parts.push(part);
			}
		}
		return parts.length > 0 ? parts.join(" | ") : "unknown";
	}

	if (typeof schema.type === "string") {
		const primitive = renderPrimitiveType(schema.type);
		if (primitive) return primitive;

		if (schema.type === "array") {
			if (Array.isArray(schema.items)) {
				return `[${schema.items.map((item) => renderJsonSchemaType(item, depth + 1)).join(", ")}]`;
			}
			if (isSchemaRecord(schema.items)) {
				const elementType = renderJsonSchemaType(schema.items, depth + 1);
				return elementType.includes(" | ") || elementType.includes(" & ") ? `(${elementType})[]` : `${elementType}[]`;
			}
			return "unknown[]";
		}
	}

	if (schema.type === "object" || isSchemaRecord(schema.properties)) {
		if (isSchemaRecord(schema.properties)) {
			const entries = Object.entries(schema.properties);
			if (entries.length === 0) {
				if (isSchemaRecord(schema.additionalProperties)) {
					return `Record<string, ${renderJsonSchemaType(schema.additionalProperties, depth + 1)}>`;
				}
				return schema.additionalProperties === false ? "{}" : "Record<string, unknown>";
			}
			const required = new Set(
				Array.isArray(schema.required)
					? schema.required.filter((item): item is string => typeof item === "string")
					: [],
			);
			const fields = entries.map(([key, propSchema]) => {
				const optional = required.has(key) ? "" : "?";
				return `${formatPropertyKey(key)}${optional}: ${renderJsonSchemaType(propSchema, depth + 1)}`;
			});
			return `{ ${fields.join("; ")} }`;
		}
		if (isSchemaRecord(schema.additionalProperties)) {
			return `Record<string, ${renderJsonSchemaType(schema.additionalProperties, depth + 1)}>`;
		}
		return "Record<string, unknown>";
	}

	return "unknown";
}

function renderInputType(parameters: unknown): string {
	if (!isSchemaRecord(parameters)) return "Record<string, unknown>";
	const rendered = renderJsonSchemaType(parameters, 0);
	if (rendered === "unknown" || rendered.length > MAX_RENDERED_INPUT_TYPE_CHARS) {
		return "Record<string, unknown>";
	}
	return rendered;
}

function firstSentence(description?: string): string | undefined {
	const normalized = description?.replace(/\s+/g, " ").trim();
	if (!normalized) return undefined;
	const match = normalized.match(/^(.+?[.!?])(?:\s|$)/);
	const sentence = match ? match[1] : normalized;
	return sentence.replace(/\*\//g, "* /");
}

export function renderHiddenCodemodeTools(tools: ReadonlyArray<HiddenCodemodeToolSpec>): string | undefined {
	if (tools.length === 0) return undefined;

	const lines: string[] = [
		"Tools routed through codemode (call via await tools.<name>(args)):",
		"```ts",
		"declare const tools: {",
	];
	for (const tool of tools) {
		const summary = firstSentence(tool.description);
		if (summary) lines.push(`  /** ${summary} */`);
		const id = toCodemodeIdentifier(tool.name);
		const inputType = renderInputType(tool.parameters);
		const outputType = tool.outputSchema === undefined ? "string" : renderJsonSchemaType(tool.outputSchema, 0);
		lines.push(`  ${id}(args: ${inputType}): Promise<${outputType}>;`);
	}
	lines.push("};", "```");

	const seenGuidelines = new Set<string>();
	const guidelineLines: string[] = [];
	for (const tool of tools) {
		for (const raw of tool.guidelines ?? []) {
			const guideline = raw.trim();
			if (!guideline || seenGuidelines.has(guideline)) continue;
			seenGuidelines.add(guideline);
			guidelineLines.push(`- ${guideline}`);
		}
	}
	if (guidelineLines.length > 0) {
		lines.push("", "Guidelines:", ...guidelineLines);
	}

	return lines.join("\n");
}

export function mergeHiddenCodemodeSection(
	existingSection: string | null | undefined,
	hiddenBlock: string | undefined,
): string | undefined {
	if (!hiddenBlock) return existingSection ?? undefined;
	if (!existingSection) return `<codemode>\n${hiddenBlock}\n</codemode>`;
	if (existingSection.includes(hiddenBlock)) return existingSection;
	const match = existingSection.match(/^<codemode>\n([\s\S]*)\n<\/codemode>$/);
	if (match) {
		const inner = match[1];
		return inner ? `<codemode>\n${hiddenBlock}\n\n${inner}\n</codemode>` : `<codemode>\n${hiddenBlock}\n</codemode>`;
	}
	return `<codemode>\n${hiddenBlock}\n\n${existingSection}\n</codemode>`;
}
