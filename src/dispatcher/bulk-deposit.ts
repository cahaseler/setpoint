import type { BulkStorageResponse } from "@spacemolt/lib";
import { createLogger } from "../util/logger.js";
import { actionableStacks } from "./cargo.js";
import type { LibGoalContext } from "./lib-goal-context.js";

const log = createLogger("bulk-deposit");

/** The most item types the game takes in one bulk call. */
const BULK_LIMIT = 50;

export interface DepositItem {
	itemId: string;
	quantity: number;
}

export interface BulkDepositOutcome {
	/** Item types that reached storage. */
	depositedCount: number;
	/** Item types the game refused, each with its reason. */
	refused: string[];
	ticksUsed: number;
	aborted: boolean;
}

/**
 * Deposit cargo into storage, 50 item types per tick, reporting what the game
 * refused.
 *
 * A ship with an onboard processor changes its own hold every tick, so the
 * quantities read from the cache can already be too high when the deposit
 * runs. An item refused as `insufficient_cargo` is therefore tried once more
 * against a live reading of the hold.
 */
export async function depositItems(
	ctx: LibGoalContext,
	items: DepositItem[],
	target: "personal" | "faction",
): Promise<BulkDepositOutcome> {
	const first = await sendDeposits(ctx, items, target);
	const stale = first.refused.filter((r) => r.reason.includes("insufficient_cargo"));
	const outcome: BulkDepositOutcome = {
		depositedCount: first.depositedCount,
		refused: describe(first.refused.filter((r) => !stale.includes(r))),
		ticksUsed: first.ticksUsed,
		aborted: first.aborted,
	};
	if (stale.length === 0) return outcome;
	if (first.aborted) {
		outcome.refused.push(...describe(stale));
		return outcome;
	}

	const staleIds = new Set(stale.map((r) => r.itemId));
	const wanted = new Map(items.map((i) => [i.itemId, i.quantity]));
	const fresh = actionableStacks((await ctx.refreshState({ force: true })).cargo)
		.filter((s) => staleIds.has(s.item_id))
		.map((s) => ({
			itemId: s.item_id,
			quantity: Math.min(s.quantity, wanted.get(s.item_id) ?? s.quantity),
		}));
	if (fresh.length === 0) return outcome;

	log.info(`Retrying ${fresh.length} deposit(s) refused for a stale quantity`);
	const retry = await sendDeposits(ctx, fresh, target);
	outcome.depositedCount += retry.depositedCount;
	outcome.refused.push(...describe(retry.refused));
	outcome.ticksUsed += retry.ticksUsed;
	outcome.aborted = retry.aborted;
	return outcome;
}

interface Refusal {
	itemId: string;
	reason: string;
}

function describe(refusals: Refusal[]): string[] {
	return refusals.map((r) => `${r.itemId} (${r.reason})`);
}

async function sendDeposits(
	ctx: LibGoalContext,
	items: DepositItem[],
	target: "personal" | "faction",
): Promise<{
	depositedCount: number;
	refused: Refusal[];
	ticksUsed: number;
	aborted: boolean;
}> {
	const dest = target === "faction" ? "faction storage" : "storage";
	const refused: Refusal[] = [];
	let depositedCount = 0;
	let ticksUsed = 0;

	for (let i = 0; i < items.length; i += BULK_LIMIT) {
		// Each bulk call costs a tick (~10s), so a force abort must not wait for
		// them all.
		if (ctx.signal?.aborted) return { depositedCount, refused, ticksUsed, aborted: true };

		const batch = items.slice(i, i + BULK_LIMIT);
		log.info(`Depositing ${batch.length} item type(s) to ${dest} in bulk`);
		const response = await ctx.account.commands.spacemolt_storage.deposit({
			items: batch.map((b) => ({ item_id: b.itemId, quantity: b.quantity })),
			target: target === "faction" ? "faction" : "self",
		});
		ticksUsed++;

		const results = (response.delta.details as BulkStorageResponse | undefined)?.results;
		if (!results) {
			// No per-item breakdown: assume the batch succeeded.
			depositedCount++;
			continue;
		}
		for (const result of results) {
			if (result.success) {
				depositedCount++;
				continue;
			}
			const reason = result.error ?? result.message ?? "no details";
			refused.push({ itemId: result.item_id, reason });
			log.warn(`Bulk deposit to ${dest} ${result.item_id} failed: ${reason}`);
		}
	}
	return { depositedCount, refused, ticksUsed, aborted: false };
}
