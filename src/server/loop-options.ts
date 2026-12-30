import { type LoopType, loopPatchSchemas, loopSchemas } from "@setpoint/protocol";

/**
 * `listPrices` may arrive as a JSON string (the CLI's shape). Everything past
 * the API wants the object, and a saved or patched string would find no price
 * for any item, so it is parsed at the edge.
 */
function withParsedListPrices(options: Record<string, unknown>): Record<string, unknown> {
	const { listPrices } = options;
	if (typeof listPrices !== "string") return options;
	let parsed: unknown;
	try {
		parsed = JSON.parse(listPrices);
	} catch {
		throw new Error("options.listPrices must be a valid JSON object of item_id → price");
	}
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		Array.isArray(parsed) ||
		!Object.values(parsed).every((price) => typeof price === "number")
	) {
		throw new Error("options.listPrices must be an object of item_id → price");
	}
	return { ...options, listPrices: parsed };
}

/** Validate a loop's options against its schema, in the form the loop manager takes. Throws on bad ones. */
export function parseLoopOptions(
	type: LoopType,
	options: Record<string, unknown>,
): Record<string, unknown> {
	return withParsedListPrices(loopSchemas[type].parse(options) as Record<string, unknown>);
}

/** The same for a patch, which may name any subset of the options. */
export function parseLoopPatch(
	type: LoopType,
	patch: Record<string, unknown>,
): Record<string, unknown> {
	return withParsedListPrices(loopPatchSchemas[type].parse(patch) as Record<string, unknown>);
}
