import type { ViewOrdersResponse } from "@spacemolt/lib";
import { createLogger } from "../../util/logger.js";
import type { GoalResult } from "../goals.js";
import { alreadySatisfied, failed, succeeded } from "../goals.js";
import type { LibGoal, LibGoalContext } from "../lib-goal-context.js";

const log = createLogger("goal:ensure-marketbook");

/** A single desired market order in the target book. */
export interface TargetOrder {
	itemId: string;
	side: "buy" | "sell";
	quantity: number;
	price: number;
}

/** Options for the EnsureMarketbook compound goal. */
export interface EnsureMarketbookOptions {
	/** Array of desired orders to maintain in the market book. */
	targetOrders: TargetOrder[];
	/**
	 * Fraction (0.0–1.0) — an existing order price within this fraction of
	 * the target price is considered matching. Default: 0 (exact match).
	 */
	priceTolerance?: number;
	/**
	 * Cancel existing orders not present in the target list. Default: false.
	 */
	cancelUnmatched?: boolean;
}

/** Structural shape shared by the bulk-mode branches of cancel/create-buy/create-sell responses. */
interface BulkOrderResult {
	results?: Array<{
		success: boolean;
		order_id?: string;
		quantity_filled?: number;
		error?: string;
		error_code?: string;
		index: number;
		message?: string;
	}>;
	summary?: { succeeded: number; failed: number; total: number };
}

const BULK_LIMIT = 50;

/**
 * Sync the player's open market orders to a target configuration.
 *
 * Matching logic:
 * 1. Every target first claims existing orders for its item+side whose price is
 *    within tolerance → keep (0 ticks). All targets do this before any order
 *    is repriced, so one rung of a price ladder can't take another's order.
 * 2. A target still short takes unclaimed orders at other prices →
 *    modify_order (1 tick each), but only orders no larger than what it still
 *    needs: repricing a bigger one would move stock nobody asked to move.
 * 3. If the total is still < target qty, create an order for the difference.
 * 4. cancelUnmatched: true → cancel orders not matched to any target.
 *
 * Already satisfied if all targets match and no modifications needed.
 * Prerequisites: must be docked at a station.
 */
export class LibEnsureMarketbook implements LibGoal {
	readonly name = "ensure-marketbook";
	private readonly options: EnsureMarketbookOptions;

	constructor(options: EnsureMarketbookOptions) {
		this.options = options;
	}

	async execute(ctx: LibGoalContext): Promise<GoalResult> {
		if (!ctx.state.location?.docked_at) {
			return failed("ensure-marketbook requires being docked at a station", 0);
		}

		const priceTolerance = this.options.priceTolerance ?? 0;
		const cancelUnmatched = this.options.cancelUnmatched ?? false;

		// Fetch all current open orders across all pages (free query, 0 ticks)
		const existingOrders = await this.fetchAllOrders(ctx);

		// Track matched order IDs (existing orders that satisfy a target)
		const matchedOrderIds = new Set<string>();
		// Track order IDs already queued for cancel (avoid duplicates)
		const cancelledOrderIds = new Set<string>();

		const toCancel: Array<{ order_id: string; item_id: string }> = [];
		const toModify: Array<{ order_id: string; item_id: string; newPrice: number }> = [];
		const toCreate: TargetOrder[] = [];

		const openFor = (target: TargetOrder): ViewOrdersResponse["orders"] =>
			existingOrders.filter(
				(o) =>
					o.item_id === target.itemId && o.side === target.side && !matchedOrderIds.has(o.order_id),
			);
		const needs = this.options.targetOrders.map((target) => ({
			target,
			remaining: target.quantity,
		}));

		// First every target keeps orders already at its price, stopping once its
		// quantity is covered. Excess orders stay unmatched, for cancelUnmatched.
		for (const need of needs) {
			const { target } = need;
			for (const order of openFor(target)) {
				if (need.remaining <= 0) break;
				if (!this.priceMatches(order.price_each, target.price, priceTolerance)) continue;
				matchedOrderIds.add(order.order_id);
				need.remaining -= order.remaining ?? order.quantity;
				log.info(`Order ${order.order_id} (${target.itemId}/${target.side}) matches, keeping`);
			}
		}

		// Then a target still short reprices leftover orders that fit its need,
		// and tops up whatever is missing after that.
		for (const need of needs) {
			const { target } = need;
			for (const order of openFor(target)) {
				if (need.remaining <= 0) break;
				const size = order.remaining ?? order.quantity;
				if (size > need.remaining) continue;
				matchedOrderIds.add(order.order_id);
				need.remaining -= size;
				toModify.push({
					order_id: order.order_id,
					item_id: order.item_id,
					newPrice: target.price,
				});
				log.info(
					`Order ${order.order_id} (${target.itemId}/${target.side}) price ${order.price_each} → ${target.price}, queuing modify`,
				);
			}
			if (need.remaining > 0) {
				toCreate.push({ ...target, quantity: need.remaining });
				log.info(
					`${target.itemId}/${target.side}: ${target.quantity - need.remaining}/${target.quantity} covered, creating ${need.remaining}`,
				);
			}
		}

		// If cancelUnmatched, also cancel existing orders not matched to any target
		if (cancelUnmatched) {
			for (const order of existingOrders) {
				if (!matchedOrderIds.has(order.order_id) && !cancelledOrderIds.has(order.order_id)) {
					cancelledOrderIds.add(order.order_id);
					toCancel.push({ order_id: order.order_id, item_id: order.item_id });
					log.info(
						`Queuing cancel of unmatched order ${order.order_id} (${order.item_id}/${order.side})`,
					);
				}
			}
		}

		// Already satisfied?
		if (toCancel.length === 0 && toModify.length === 0 && toCreate.length === 0) {
			return alreadySatisfied(`Market book already matches: ${matchedOrderIds.size} order(s) kept`);
		}

		let ticksUsed = 0;
		let cancelledCount = 0;
		let createdCount = 0;
		let failedCount = 0;

		// Cancel stale orders in bulk batches (up to 50 per tick)
		for (let i = 0; i < toCancel.length; i += BULK_LIMIT) {
			const batch = toCancel.slice(i, i + BULK_LIMIT);
			log.info(`Cancelling ${batch.length} order(s) in bulk`);
			const response = await ctx.account.commands.spacemolt_market.cancel_order({
				order_ids: batch.map((o) => o.order_id),
			});
			const bulkResult = this.countBulkResults(response.delta.details, "cancel", false);
			cancelledCount += bulkResult.succeeded;
			failedCount += bulkResult.failed;
			ticksUsed++;
		}

		// Modify orders with drifted prices (1 tick each — no bulk modify API; price increases incur a listing fee)
		for (const mod of toModify) {
			// Check for external cancellation between orders — a managed marketbook
			// can have many orders, and a force abort must not wait for them all.
			if (ctx.signal?.aborted) {
				return failed(`Market book sync aborted after ${ticksUsed} tick(s)`, ticksUsed);
			}

			log.info(`Modifying order ${mod.order_id} (${mod.item_id}) → price ${mod.newPrice}`);
			await ctx.account.commands.spacemolt_market.modify_order({
				order_id: mod.order_id,
				price_each: mod.newPrice,
			});
			ticksUsed++;
		}

		// Create missing buy orders in bulk batches
		const toBuy = toCreate.filter((t) => t.side === "buy");
		for (let i = 0; i < toBuy.length; i += BULK_LIMIT) {
			// Check for external cancellation between batches — a managed marketbook
			// can have many orders, and a force abort must not wait for them all.
			if (ctx.signal?.aborted) {
				return failed(`Market book sync aborted after ${ticksUsed} tick(s)`, ticksUsed);
			}

			const batch = toBuy.slice(i, i + BULK_LIMIT);
			log.info(`Creating ${batch.length} buy order(s) in bulk`);
			const response = await ctx.account.commands.spacemolt_market.create_buy_order({
				orders: batch.map((t) => ({
					item_id: t.itemId,
					quantity: t.quantity,
					price_each: t.price,
				})),
			});
			const bulkResult = this.countBulkResults(response.delta.details, "create buy", true);
			createdCount += bulkResult.succeeded;
			failedCount += bulkResult.failed;
			ticksUsed++;
		}

		// Create missing sell orders in bulk batches
		const toSell = toCreate.filter((t) => t.side === "sell");
		for (let i = 0; i < toSell.length; i += BULK_LIMIT) {
			// Check for external cancellation between batches — a managed marketbook
			// can have many orders, and a force abort must not wait for them all.
			if (ctx.signal?.aborted) {
				return failed(`Market book sync aborted after ${ticksUsed} tick(s)`, ticksUsed);
			}

			const batch = toSell.slice(i, i + BULK_LIMIT);
			log.info(`Creating ${batch.length} sell order(s) in bulk`);
			const response = await ctx.account.commands.spacemolt_market.create_sell_order({
				orders: batch.map((t) => ({
					item_id: t.itemId,
					quantity: t.quantity,
					price_each: t.price,
				})),
			});
			const bulkResult = this.countBulkResults(response.delta.details, "create sell", true);
			createdCount += bulkResult.succeeded;
			failedCount += bulkResult.failed;
			ticksUsed++;
		}

		const parts: string[] = [];
		if (matchedOrderIds.size > 0) parts.push(`${matchedOrderIds.size} kept`);
		if (toModify.length > 0) parts.push(`${toModify.length} modified`);
		if (cancelledCount > 0) parts.push(`${cancelledCount} cancelled`);
		if (createdCount > 0) parts.push(`${createdCount} created`);
		if (failedCount > 0) parts.push(`${failedCount} failed`);

		if (createdCount === 0 && cancelledCount === 0 && toModify.length === 0 && failedCount > 0) {
			return failed(
				`All bulk operations failed (${failedCount} failure(s), ${ticksUsed} ticks)`,
				ticksUsed,
			);
		}

		return succeeded(`Market book synced: ${parts.join(", ")} (${ticksUsed} ticks)`, ticksUsed);
	}

	/** Fetch ALL personal open orders by paginating through every page (free query). */
	private async fetchAllOrders(ctx: LibGoalContext): Promise<ViewOrdersResponse["orders"]> {
		const PAGE_SIZE = 50;
		const all: ViewOrdersResponse["orders"] = [];
		let page = 1;
		for (;;) {
			const response = await ctx.account.commands.spacemolt_market.view_orders({
				page,
				page_size: PAGE_SIZE,
			});
			const orders = response.structuredContent?.orders ?? [];
			all.push(...orders);
			if (!response.structuredContent?.has_more) {
				break;
			}
			page++;
		}
		return all;
	}

	/**
	 * Count real successes and failures in a bulk order response.
	 *
	 * For create operations, a result reporting `success: true` with no `order_id`
	 * and nothing filled is a real failure: no order exists and nothing traded.
	 */
	private countBulkResults(
		details: unknown,
		operation: string,
		isCreate: boolean,
	): { succeeded: number; failed: number } {
		const bulk = details as BulkOrderResult | undefined;
		if (!bulk?.results) {
			// Non-bulk response (single order) — assume success
			return { succeeded: 1, failed: 0 };
		}
		let succeeded = 0;
		let failedCount = 0;
		for (const result of bulk.results) {
			if (!result.success) {
				log.warn(
					`Bulk ${operation} order #${result.index} failed: ${result.error_code ?? "unknown"} — ${result.error ?? "no details"}`,
				);
				failedCount++;
			} else if (isCreate && !result.order_id && (result.quantity_filled ?? 0) <= 0) {
				log.warn(
					`Bulk ${operation} order #${result.index} reported success but no order_id — order was not actually created (${result.message ?? "no details"})`,
				);
				failedCount++;
			} else {
				succeeded++;
			}
		}
		if (failedCount > 0) {
			log.warn(
				`Bulk ${operation}: ${succeeded} succeeded, ${failedCount} failed out of ${bulk.results.length}`,
			);
		}
		return { succeeded, failed: failedCount };
	}

	private priceMatches(actual: number, target: number, tolerance: number): boolean {
		if (tolerance === 0) {
			return actual === target;
		}
		return Math.abs(actual - target) / target <= tolerance;
	}
}
