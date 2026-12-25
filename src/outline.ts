import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { isWithinDirectory } from "./io.ts";

const MAX_OUTLINE_FILES = 8;
const MAX_SOURCE_FILE_BYTES = 256 * 1024;
const MAX_PER_FILE_OUTLINE_CHARS = 1800;
const MAX_TOTAL_OUTLINE_CHARS = 12_000;
const MAX_SIGNATURES_PER_FILE = 40;

const SUPPORTED_CODE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|rs|py|go|el|java|kt|c|cc|cpp|h|hpp)$/i;

const TS_JS_DECL_RE =
	/^(?:export\s+(?:default\s+)?)?(?:(?:async|abstract|declare)\s+)*(?:function|class|interface|type|enum)\s+[A-Za-z_$][\w$]*|^(?:export\s+)(?:const|let)\s+[A-Za-z_$][\w$]*/;
const RUST_DECL_RE =
	/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe|extern(?:\s+"[^"]+")?)\s+)*(?:fn|struct|enum|trait|type|mod|impl)\b/;
const PYTHON_DECL_RE = /^\s*(?:async\s+def|def|class)\s+[A-Za-z_]\w*/;
const GO_DECL_RE = /^(?:func|type)\s+/;
const ELISP_DECL_RE = /^\s*\((?:cl-)?(?:defun|defmacro|defsubst|defvar|defcustom|defgroup|cl-defstruct)\s+[^\s()]+/;
const C_JAVA_DECL_RE =
	/^\s*(?:(?:public|private|protected|internal|static|final|abstract|synchronized|inline|virtual|constexpr)\s+)*(?:class|interface|struct|enum|record)\s+[A-Za-z_]\w*/;

function matchesDeclaration(ext: string, line: string): boolean {
	if (!line || line.length > 240) return false;
	const trimmed = line.trim();
	if (
		!trimmed ||
		trimmed.startsWith("//") ||
		trimmed.startsWith("#") ||
		trimmed.startsWith("/*") ||
		trimmed.startsWith("*")
	) {
		return false;
	}
	if (ext === ".rs") return RUST_DECL_RE.test(line);
	if (ext === ".py") return PYTHON_DECL_RE.test(line);
	if (ext === ".go") return GO_DECL_RE.test(line);
	if (ext === ".el") return ELISP_DECL_RE.test(line);
	if (ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".jsx" || ext === ".mjs" || ext === ".cjs") {
		return TS_JS_DECL_RE.test(trimmed);
	}
	return C_JAVA_DECL_RE.test(line) || TS_JS_DECL_RE.test(trimmed);
}

function cleanSignatureLine(line: string): string {
	return line
		.trim()
		.replace(/\s*\{?\s*$/, "")
		.replace(/\s+/g, " ")
		.slice(0, 140);
}

export function extractSourceOutline(relPath: string, source: string): string | undefined {
	const ext = path.extname(relPath).toLowerCase();
	if (!SUPPORTED_CODE_EXT_RE.test(ext)) return undefined;

	const lines = source.split(/\r?\n/);
	const lineCount = source.endsWith("\n") ? Math.max(0, lines.length - 1) : lines.length;
	const hits: string[] = [];

	for (let i = 0; i < lineCount; i++) {
		const raw = lines[i];
		if (raw !== undefined && matchesDeclaration(ext, raw)) {
			hits.push(`  L${i + 1}: ${cleanSignatureLine(raw)}`);
			if (hits.length >= MAX_SIGNATURES_PER_FILE) break;
		}
	}

	if (hits.length === 0) return undefined;
	const header = `- ${relPath} (${lineCount} lines):`;
	let body = `${header}\n${hits.join("\n")}`;
	if (body.length > MAX_PER_FILE_OUTLINE_CHARS) {
		body = `${body.slice(0, MAX_PER_FILE_OUTLINE_CHARS)}\n  [... outline truncated ...]`;
	}
	return body;
}

export async function buildTargetFilesOutline(
	cwd: string,
	candidateRelPaths: readonly string[] | undefined,
): Promise<string | undefined> {
	if (!candidateRelPaths || candidateRelPaths.length === 0) return undefined;

	const seen = new Set<string>();
	const sections: string[] = [];
	let totalChars = 0;

	for (const raw of candidateRelPaths) {
		if (sections.length >= MAX_OUTLINE_FILES || totalChars >= MAX_TOTAL_OUTLINE_CHARS) break;
		const trimmed = raw.trim();
		if (!trimmed || path.isAbsolute(trimmed) || trimmed.includes("\0")) continue;
		if (!SUPPORTED_CODE_EXT_RE.test(trimmed)) continue;

		const resolved = path.resolve(cwd, trimmed);
		if (!isWithinDirectory(cwd, resolved)) continue;
		const rel = path.relative(cwd, resolved).split(path.sep).join("/");
		if (!rel || seen.has(rel)) continue;
		seen.add(rel);

		try {
			const info = await stat(resolved);
			if (!info.isFile() || info.size === 0 || info.size > MAX_SOURCE_FILE_BYTES) continue;
			const content = await readFile(resolved, "utf8");
			const outline = extractSourceOutline(rel, content);
			if (!outline) continue;
			if (totalChars + outline.length > MAX_TOTAL_OUTLINE_CHARS && sections.length > 0) break;
			sections.push(outline);
			totalChars += outline.length;
		} catch {}
	}

	if (sections.length === 0) return undefined;
	return [
		"\n## Target file symbol map (host-extracted; read exact offset/limit slices instead of whole files)",
		"",
		...sections,
		"",
	].join("\n");
}
