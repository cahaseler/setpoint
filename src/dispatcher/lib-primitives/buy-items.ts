import type { BuyResponse, ViewMarketResponse } from "@spacemolt/lib";
import { createLogger } from "../../util/logger.js";
import type { GoalResult } from "../goals.js";
import { alreadySatisfied, failed, succeeded } from "../goals.js";
import { itemCargoSize } from "../item-catalog.js";
import type { LibGoal, LibGoalContext } from "../lib-goal-context.js";

const log = createLogger("goal:buy-items");

/** A single item's market data, as returned in the `view_market` items array. */
type MarketItem = ViewMarketResponse["items"][number];

export interface BuyItemsOptions {
	items: Array<{
		itemId: string;
		maxPrice: number;
		maxQuantity?: number;
	}>;
	/**
	 * Count units already aboard toward `maxQuantity`, so running this again
	 * tops the hold up instead of buying another full load. The trading and
	 * hauling loops set it: a leg retried after a failed sale still has its last
	 * load aboard.
	 */
	countAboard?: boolean;
}

/**
 * Buy items from the market at a docked station, filtering by max price.
 *
 * For each item in the list (in priority order), checks if sell orders
 * exist at or below the max price, and buys as much as fits in cargo.
 *
 * `maxPrice` picks the quantity, not the price paid: the game's `buy` has no
 * price limit, so if the cheap stock goes first the purchase can fill higher.
 * The result says so when the average paid comes out above the limit.
 *
 * Prerequisites: must be docked at a station.
 * Costs 1 tick per item type purchased.
 */
export class LibBuyItems implements LibGoal {
	readonly name = "buy-items";
	private readonly options: BuyItemsOptions;

	constructor(options: BuyItemsOptions) {
		this.options = options;
	}

	async execute(ctx: LibGoalContext): Promise<GoalResult> {
		if (!ctx.state.location?.docked_at) {
			return failed("Cannot buy items: must be docked at a station", 0);
		}

		if (this.options.items.length === 0) {
			return alreadySatisfied("No items configured for purchase");
		}

		const cargoCapacity = ctx.state.ship?.cargo_capacity;
		const cargoUsed = ctx.state.ship?.cargo_used;

		if (cargoCapacity === undefined || cargoUsed === undefined) {
			return failed("Cannot buy items: ship cargo info unknown", 0);
		}

		let freeSpace = cargoCapacity - cargoUsed;
		if (freeSpace <= 0) {
			return alreadySatisfied("Cargo hold is full, cannot buy anything");
		}

		// Query market (free, no tick cost)
		const marketResponse = await ctx.account.commands.spacemolt_market.view_market();
		const marketItems = marketResponse.structuredContent?.items ?? [];

		const marketByItemId = new Map<string, MarketItem>();
		for (const item of marketItems) {
			marketByItemId.set(item.item_id, item);
		}

		let ticksUsed = 0;
		const bought: string[] = [];

		for (const entry of this.options.items) {
			// Check for external cancellation between items — each buy costs one
			// tick (~10s), so a large item list could hold a force abort for
			// minutes if we did not stop here.
			if (ctx.signal?.aborted) {
				return failed(`Buying aborted after ${ticksUsed} tick(s)`, ticksUsed);
			}

			if (freeSpace <= 0) {
				break;
			}

			const marketData = marketByItemId.get(entry.itemId);
			if (!marketData) {
				log.info(`${entry.itemId}: not found on market, skipping`);
				continue;
			}

			// Sum up sell orders at or below max price
			const sellOrders = marketData.sell_orders ?? [];
			let availableAtPrice = 0;
			for (const order of sellOrders) {
				if (order.price_each <= entry.maxPrice) {
					availableAtPrice += order.quantity;
				}
			}

			if (availableAtPrice <= 0) {
				log.info(`${entry.itemId}: no sell orders at or below ${entry.maxPrice}, skipping`);
				continue;
			}

			// Calculate how much to buy
			let toBuy = availableAtPrice;
			if (entry.maxQuantity !== undefined) {
				toBuy = Math.min(toBuy, entry.maxQuantity - this.unitsAboard(ctx, entry.itemId));
			}
			const unitSize =
				ctx.state.cargo?.find((c) => c.item_id === entry.itemId)?.size ??
				(await itemCargoSize(entry.itemId));
			toBuy = Math.min(toBuy, Math.floor(freeSpace / unitSize));

			if (toBuy <= 0) {
				continue;
			}

			log.info(`Buying ${toBuy}x ${entry.itemId} (max price: ${entry.maxPrice})`);
			const response = await ctx.account.commands.spacemolt.buy({
				id: entry.itemId,
				quantity: toBuy,
			});
			ticksUsed++;

			const details = response.delta.details as BuyResponse | undefined;
			const totalCost = details?.total_cost ?? 0;
			const quantityBought = details?.quantity ?? toBuy;
			freeSpace -= quantityBought * unitSize;
			const overpaid = quantityBought > 0 && totalCost / quantityBought > entry.maxPrice;
			if (overpaid) {
				log.warn(
					`${entry.itemId}: paid ${totalCost}cr for ${quantityBought}, above the ${entry.maxPrice}cr limit`,
				);
			}
			bought.push(
				`${quantityBought}x ${entry.itemId} for ${totalCost}cr${overpaid ? ` (over the ${entry.maxPrice}cr limit)` : ""}`,
			);
		}

		if (ticksUsed === 0) {
			return alreadySatisfied("No items available to buy at configured prices");
		}

		return succeeded(`Bought ${bought.length} item type(s): ${bought.join(", ")}`, ticksUsed);
	}

	private unitsAboard(ctx: LibGoalContext, itemId: string): number {
		if (this.options.countAboard !== true) return 0;
		return (ctx.state.cargo ?? [])
			.filter((c) => c.item_id === itemId)
			.reduce((sum, c) => sum + c.quantity, 0);
	}
}
