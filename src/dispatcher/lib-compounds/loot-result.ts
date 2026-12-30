import type { LootWreckAllResponse } from "@spacemolt/lib";

/** Whether a loot-everything call took nothing at all, so repeating it would take nothing either. */
export function lootedNothing(loot: LootWreckAllResponse): boolean {
	return (
		Array.isArray(loot.looted) &&
		loot.looted.length === 0 &&
		(loot.looted_modules ?? []).length === 0
	);
}

/** What a loot call left behind and why, for a log line or a failure message. */
export function describeSkipped(loot: LootWreckAllResponse): string {
	const skipped = (loot.skipped ?? []).map((m) => `${m.name} (${m.reason})`);
	return skipped.length > 0 ? skipped.join(", ") : loot.message;
}
