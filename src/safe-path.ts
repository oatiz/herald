import { basename, posix } from "node:path";

const VCS_SEGMENT_RE = /^\.(?:git|jj)$/i;
const SNAPSHOT_FORBIDDEN_SEGMENT_RE = /^(?:\.|\.\.|\.git|\.jj|\.aws|\.ssh|\.gnupg)$/i;
const SECRET_BASENAME_RE =
	/^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.dev\.vars|mise\.local\.toml|id_rsa|id_ed25519|.*\.(?:key|p12|pem))$/i;
const SAFE_ENV_TEMPLATE_RE = /\.env\.(?:example|sample|template)$/i;
const REPAIR_UNSAFE_RE = /^([@~]|[a-z]:|file:)|[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u00a0\u2000-\u200a\u202f\u205f\u3000]/iu;

export function isSafeRepoPath(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.includes("\\") || value.includes("\0")) {
		return false;
	}
	return value
		.split("/")
		.every((part) => part.length > 0 && part !== "." && part !== ".." && !VCS_SEGMENT_RE.test(part));
}

export function isCanonicalRepairPath(value: unknown): value is string {
	return isSafeRepoPath(value) && value.trim() === value && !REPAIR_UNSAFE_RE.test(value);
}

export function validateSnapshotPath(path: string): void {
	if (
		path.includes("\\") ||
		path.includes("\uFFFD") ||
		path.includes("\0") ||
		path.split("/").some((part) => !part || SNAPSHOT_FORBIDDEN_SEGMENT_RE.test(part))
	) {
		throw new Error("Unsafe snapshot path.");
	}
	if (SECRET_BASENAME_RE.test(basename(path)) && !SAFE_ENV_TEMPLATE_RE.test(path)) {
		throw new Error("Refusing to copy a potential secret. Exclude it from the worktree first.");
	}
}

export function normalizeRevisionScopes(paths: readonly string[]): string[] {
	if (!Array.isArray(paths) || !paths.length || paths.length > 256) {
		throw new Error("Expected 1 to 256 revision paths.");
	}
	const names = new Set<string>();
	for (const path of paths) {
		if (
			typeof path !== "string" ||
			!path.trim() ||
			path.length > 4096 ||
			path.includes("\0") ||
			path.includes("\\") ||
			path.startsWith("/") ||
			/^[a-z]:/i.test(path) ||
			path.split("/").some((part) => part === ".." || VCS_SEGMENT_RE.test(part))
		) {
			throw new Error("Expected safe, relative revision paths.");
		}
		names.add(posix.normalize(path).replace(/\/$/, ""));
	}
	return [...names].sort();
}

const FORBIDDEN_ARTIFACT_SEGMENT_RE = /^(?:\.|\.\.|\.git|\.jj|\.aws|\.ssh|\.gnupg)$/i;

export function isSafeArtifactRelPath(value: unknown): value is string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > 4096 ||
		value.trim() !== value ||
		value.startsWith("/") ||
		value.includes("\\") ||
		value.includes("\0") ||
		value.includes("\uFFFD") ||
		REPAIR_UNSAFE_RE.test(value)
	) {
		return false;
	}
	const parts = value.split("/");
	if (parts.some((part) => !part || FORBIDDEN_ARTIFACT_SEGMENT_RE.test(part))) return false;
	const base = basename(value);
	if (SECRET_BASENAME_RE.test(base) && !SAFE_ENV_TEMPLATE_RE.test(value)) return false;
	return true;
}

export function normalizeArtifactRelPath(rawPath: string): string {
	const trimmed = rawPath.trim().replace(/^(?:\.\/)+/, "");
	const normalized = posix.normalize(trimmed);
	if (!isSafeArtifactRelPath(normalized)) {
		throw new Error(`Unsafe artifact output path: ${JSON.stringify(rawPath)}.`);
	}
	return normalized;
}
