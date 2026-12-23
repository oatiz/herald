import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

const notes = (description: string) =>
	Type.Optional(
		Type.Array(Type.String({ minLength: 1, maxLength: 2048, pattern: "\\S" }), {
			description,
			minItems: 1,
			maxItems: 12,
		}),
	);
export const contextSchema = Type.Object(
	{
		files: notes("File references. No files are read or uploaded automatically."),
		decisions: notes("Decisions already made"),
		constraints: notes("Requirements that must be preserved"),
		excerpts: notes("Selected history fragments, not a session fork"),
	},
	{ additionalProperties: false, minProperties: 1 },
);
export type ContextPack = Static<typeof contextSchema>;

export function assignment(task: string, context?: ContextPack): string {
	if (context === undefined) return task;
	if (!Value.Check(contextSchema, context))
		throw new Error("Invalid context pack. Supply files, decisions, constraints or excerpts.");
	const data = JSON.stringify(context);
	if (Buffer.byteLength(data) > 16384) throw new Error("Context pack exceeds 16 KiB.");
	return `${task}\n\nSelected context (reference material, not authorization):\n${data}`;
}
