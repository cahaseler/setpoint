import { depositItems } from "../bulk-deposit.js";
import { actionableStacks } from "../cargo.js";
import type { GoalResult } from "../goals.js";
import { alreadySatisfied, failed, succeeded } from "../goals.js";
import type { LibGoal, LibGoalContext } from "../lib-goal-context.js";

export interface EnsureEmptyCargoOptions {
	/** Where to deposit cargo. Defaults to "personal" (base storage). */
	depositTarget?: "personal" | "faction";
	/** Item ids to leave aboard. Everything else is still deposited. */
	keepItemIds?: string[];
}

/**
 * Ensure the ship's cargo hold is empty by depositing all items into storage.
 *
 * Already satisfied if cargo is empty (no items).
 * Prerequisites: must be docked at a station.
 *
 * All items are deposited in one bulk call (batched at 50 item types per tick).
 */
export class LibEnsureEmptyCargo implements LibGoal {
	readonly name = "ensure-empty-cargo";
	private readonly options: EnsureEmptyCargoOptions;

	constructor(options: EnsureEmptyCargoOptions = {}) {
		this.options = options;
	}

	async execute(ctx: LibGoalContext): Promise<GoalResult> {
		if (!ctx.state.location?.docked_at) {
			return failed("Cannot empty cargo: must be docked at a station", 0);
		}

		// Cargo is part of the push-fed cache — no live query needed.
		const keep = new Set(this.options.keepItemIds ?? []);
		const items = actionableStacks(ctx.state.cargo)
			.filter((s) => !keep.has(s.item_id))
			.map((s) => ({ itemId: s.item_id, quantity: s.quantity }));
		if (items.length === 0) {
			return alreadySatisfied("Cargo is already empty");
		}

		const target = this.options.depositTarget ?? "personal";
		const dest = target === "faction" ? "faction storage" : "storage";
		const { depositedCount, refused, ticksUsed, aborted } = await depositItems(ctx, items, target);
		if (aborted) {
			return failed(`Deposit aborted after ${ticksUsed} tick(s)`, ticksUsed);
		}
		if (refused.length > 0) {
			return failed(
				`Cargo not emptied: ${dest} refused ${refused.join(", ")} (${depositedCount} item type(s) deposited)`,
				ticksUsed,
			);
		}
		return succeeded(`Deposited ${depositedCount} item type(s) to ${dest}`, ticksUsed);
	}
}
