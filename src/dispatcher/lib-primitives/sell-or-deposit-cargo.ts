import type { BulkCreateSellOrdersResponse, ViewMarketResponse } from "@spacemolt/lib";
import { type Logger, createLogger } from "../../util/logger.js";
import { depositItems } from "../bulk-deposit.js";
import { actionableStacks } from "../cargo.js";
import type { GoalResult } from "../goals.js";
import { alreadySatisfied, failed, succeeded } from "../goals.js";
import type { LibGoal, LibGoalContext } from "../lib-goal-context.js";

const log = createLogger("goal:sell-or-deposit-cargo");

/** A single item's market data, as returned in the `view_market` items array. */
type MarketItem = ViewMarketResponse["items"][number];

/** Bulk sell-order result — the union member returned when `orders` is set (per-order outcomes). */
type BulkCreateSellResult = BulkCreateSellOrdersResponse;

/** Options for the SellOrDepositCargo goal. */
export interface SellOrDepositCargoOptions {
	/** Where to deposit items with no market buyers. Defaults to "personal". */
	depositTarget?: "personal" | "faction";
	/**
	 * When true, skip the market check and deposit all items directly to
	 * the configured depositTarget without checking for buy orders.
	 * Defaults to false.
	 */
	skipMarket?: boolean;
	/**
	 * When set, create sell orders for all cargo at this price instead of
	 * depositing to storage. Buy orders at or above this price fill immediately;
	 * remaining quantity is listed on the market at this price.
	 * Mutually exclusive with skipMarket and depositTarget.
	 */
	listPrice?: number;
	/**
	 * Per-item sell prices, keyed by item_id. Takes precedence over listPrice
	 * for matching items. Items not in this map fall back to listPrice, then
	 * to the normal sell-or-deposit logic.
	 */
	listPrices?: Record<string, number>;
	/** Only handle these items, leaving the rest aboard. Defaults to everything. */
	itemIds?: string[];
}

/**
 * Sell cargo items that have market buyers, deposit the rest to storage.
 *
 * Already satisfied if cargo is empty (no items).
 * Prerequisites: must be docked at a station.
 *
 * Steps:
 * 1. Query view_market() to discover which items have active buy orders (no tick cost)
 * 2. Items with a price (configured or matched buyers) are listed in one bulk
 *    create_sell_order call; the rest are deposited in one bulk deposit call.
 *    Without a configured price, only as many units are sold as the best buyers
 *    want: listing the whole stack at a bid for one unit would leave the rest
 *    on the book at whatever that bid happened to be.
 *    Each bulk call costs a single tick (batched at 50 item types per tick).
 */
export class LibSellOrDepositCargo implements LibGoal {
	readonly name = "sell-or-deposit-cargo";
	private readonly depositTarget: "personal" | "faction";
	private readonly skipMarket: boolean;
	private readonly listPrice: number | undefined;
	private readonly listPrices: Record<string, number> | undefined;
	private readonly itemIds: ReadonlySet<string> | undefined;

	constructor(options: SellOrDepositCargoOptions = {}) {
		this.depositTarget = options.depositTarget ?? "personal";
		this.skipMarket = options.skipMarket ?? false;
		this.listPrice = options.listPrice;
		this.listPrices = options.listPrices;
		this.itemIds = options.itemIds === undefined ? undefined : new Set(options.itemIds);
	}

	async execute(ctx: LibGoalContext): Promise<GoalResult> {
		if (!ctx.state.location?.docked_at) {
			return failed("Cannot sell/deposit cargo: must be docked at a station", 0);
		}

		// Cargo is part of the push-fed cache — no live query needed.
		const cargo = ctx.state.cargo;

		const stacks = actionableStacks(cargo).filter((s) => this.itemIds?.has(s.item_id) ?? true);
		if (stacks.length === 0) {
			return alreadySatisfied(
				this.itemIds === undefined ? "Cargo is already empty" : "None of the items are aboard",
			);
		}

		const priceFor = (itemId: string): number | undefined =>
			this.listPrices?.[itemId] ?? this.listPrice;
		const allPriced = stacks.every((s) => priceFor(s.item_id) !== undefined);

		// Query market for buy orders (no tick cost) — skipped when skipMarket or all items have prices
		const marketByItemId = new Map<string, MarketItem>();
		if (!this.skipMarket && !allPriced) {
			const marketResponse = await ctx.account.commands.spacemolt_market.view_market();
			const marketItems = marketResponse.structuredContent?.items ?? [];
			for (const item of marketItems) {
				marketByItemId.set(item.item_id, item);
			}
		}

		// Partition cargo: items with a price (configured or matched against an
		// active buy order) become sell orders; everything else is deposited.
		// Both halves move in bulk — one tick per 50 item types.
		const sellOrders: Array<{ itemId: string; quantity: number; price: number }> = [];
		const deposits: Array<{ itemId: string; quantity: number }> = [];
		for (const item of stacks) {
			const itemPrice = priceFor(item.item_id);
			if (itemPrice !== undefined) {
				sellOrders.push({ itemId: item.item_id, quantity: item.quantity, price: itemPrice });
				continue;
			}
			const market = marketByItemId.get(item.item_id);
			const bestBuy = market?.best_buy ?? 0;
			const toSell = bestBuy > 0 ? Math.min(item.quantity, market?.best_buy_qty ?? 0) : 0;
			if (toSell > 0) {
				sellOrders.push({ itemId: item.item_id, quantity: toSell, price: bestBuy });
			}
			if (item.quantity > toSell) {
				deposits.push({ itemId: item.item_id, quantity: item.quantity - toSell });
			}
		}

		const BULK_LIMIT = 50;
		const depositToFaction = this.depositTarget === "faction";
		let ticksUsed = 0;
		let listedCount = 0;
		const refused: string[] = [];

		// List sell orders in bulk batches (up to 50 item types per tick).
		for (let i = 0; i < sellOrders.length; i += BULK_LIMIT) {
			// Check for external cancellation between batches — each bulk call
			// costs one tick (~10s), so a force abort must not wait for them all.
			if (ctx.signal?.aborted) {
				return failed(`Sell/deposit aborted after ${ticksUsed} tick(s)`, ticksUsed);
			}
			const batch = sellOrders.slice(i, i + BULK_LIMIT);
			log.info(`Listing ${batch.length} item type(s) on market in bulk`);
			const response = await ctx.account.commands.spacemolt_market.create_sell_order({
				orders: batch.map((o) => ({
					item_id: o.itemId,
					quantity: o.quantity,
					price_each: o.price,
				})),
			});
			listedCount += this.countSellResults(response.delta.details, batch, refused, log);
			ticksUsed++;
		}

		let depositedCount = 0;
		if (deposits.length > 0) {
			const outcome = await depositItems(ctx, deposits, this.depositTarget);
			ticksUsed += outcome.ticksUsed;
			depositedCount = outcome.depositedCount;
			refused.push(...outcome.refused);
			if (outcome.aborted) {
				return failed(`Sell/deposit aborted after ${ticksUsed} tick(s)`, ticksUsed);
			}
		}

		if (ticksUsed === 0) {
			return alreadySatisfied("Cargo is already empty");
		}

		// Nothing left the hold, so reporting success would send a full ship back
		// out to mine nothing, for as long as the refusals last.
		if (listedCount === 0 && depositedCount === 0 && refused.length > 0) {
			return failed(`No cargo could be sold or deposited: ${refused.join(", ")}`, ticksUsed);
		}

		const parts: string[] = [];
		if (listedCount > 0) {
			parts.push(`${listedCount} listed on market`);
		}
		if (depositedCount > 0) {
			parts.push(
				`${depositedCount} deposited to ${depositToFaction ? "faction storage" : "storage"}`,
			);
		}
		if (refused.length > 0) {
			parts.push(`still aboard: ${refused.join(", ")}`);
		}

		return succeeded(`Processed cargo in ${ticksUsed} tick(s): ${parts.join(", ")}`, ticksUsed);
	}

	/**
	 * Count real successes in a bulk sell-order result, logging any per-item
	 * failures. A result reporting `success: true` with no `order_id` and
	 * nothing filled is a real failure: no order exists and nothing was sold.
	 */
	private countSellResults(
		details: unknown,
		batch: ReadonlyArray<{ itemId: string }>,
		refused: string[],
		logger: Logger,
	): number {
		const bulk = details as BulkCreateSellResult | undefined;
		if (!bulk?.results) {
			// No structured per-item breakdown — assume the batch succeeded.
			return 1;
		}
		let succeeded = 0;
		for (const result of bulk.results) {
			const itemId = batch[result.index]?.itemId ?? `order #${result.index}`;
			if (!result.success) {
				refused.push(`${itemId} (${result.error_code ?? result.error ?? "unknown"})`);
				logger.warn(
					`Bulk create sell order #${result.index} failed: ${result.error_code ?? "unknown"} — ${result.error ?? "no details"}`,
				);
			} else if (!result.order_id && (result.quantity_filled ?? 0) <= 0) {
				refused.push(`${itemId} (no order created)`);
				logger.warn(
					`Bulk create sell order #${result.index} reported success but no order_id — order was not actually created (${result.message ?? "no details"})`,
				);
			} else {
				succeeded++;
			}
		}
		if (succeeded < bulk.results.length) {
			logger.warn(
				`Bulk create sell order: ${succeeded} succeeded, ${bulk.results.length - succeeded} failed out of ${bulk.results.length}`,
			);
		}
		return succeeded;
	}
}
