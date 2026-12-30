import { afterEach, describe, expect, test } from "bun:test";
import { SpacemoltError } from "@spacemolt/lib";
import { resetItemCatalogForTests } from "../../src/dispatcher/item-catalog.js";
import { LibEnsureLoadout } from "../../src/dispatcher/lib-compounds/ensure-loadout.js";
import { LibEnsureMagazines } from "../../src/dispatcher/lib-compounds/ensure-magazines.js";
import { LibEnsureMarketbook } from "../../src/dispatcher/lib-compounds/ensure-marketbook.js";
import { LibTransferStorageToFaction } from "../../src/dispatcher/lib-compounds/transfer-storage-to-faction.js";
import { LibUnloadAtStation } from "../../src/dispatcher/lib-compounds/unload-at-station.js";
import { makeLibGoalContext } from "../../src/dispatcher/lib-goal-context.js";
import { runStorageTransferLoop } from "../../src/dispatcher/lib-loops/storage-transfer-loop.js";
import { LibBuyItems } from "../../src/dispatcher/lib-primitives/buy-items.js";
import { LibEnsureEmptyCargo } from "../../src/dispatcher/lib-primitives/ensure-empty-cargo.js";
import { LibSellOrDepositCargo } from "../../src/dispatcher/lib-primitives/sell-or-deposit-cargo.js";
import { LibUninstallMod } from "../../src/dispatcher/lib-primitives/uninstall-mod.js";
import { FakeLibGoalAccount, fakeMutationResult } from "./lib-fakes.js";

const DOCKED = { system_id: "sol", poi_id: "sol_station", docked_at: "sol_base" };
const stack = (item_id: string, quantity: number, size = 1) => ({
	item_id,
	item_name: item_id,
	quantity,
	size,
});
const market = (items: unknown[]) => () => ({ result: "", structuredContent: { items } });
const bulk = (results: unknown[]) => ({ command: "", tick: 0, delta: { details: { results } } });
const params = (account: FakeLibGoalAccount, action: string): unknown[] =>
	account.calls.filter((c) => c.action === action).map((c) => c.params);

describe("sell-or-deposit-cargo", () => {
	test("sells only what the best buyers want and deposits the rest", async () => {
		const account = new FakeLibGoalAccount(
			{ location: DOCKED, cargo: [stack("gold", 5000)] },
			{ view_market: market([{ item_id: "gold", best_buy: 1, best_buy_qty: 1 }]) },
		);
		await new LibSellOrDepositCargo().execute(makeLibGoalContext(account));
		expect(params(account, "create_sell_order")).toEqual([
			{ orders: [{ item_id: "gold", quantity: 1, price_each: 1 }] },
		]);
		expect(params(account, "deposit")).toEqual([
			{ items: [{ item_id: "gold", quantity: 4999 }], target: "self" },
		]);
	});

	test("items missing from listPrices still go to buyers", async () => {
		const account = new FakeLibGoalAccount(
			{ location: DOCKED, cargo: [stack("iron", 5), stack("gold", 5)] },
			{ view_market: market([{ item_id: "gold", best_buy: 900, best_buy_qty: 100 }]) },
		);
		await new LibSellOrDepositCargo({ listPrices: { iron: 50 } }).execute(
			makeLibGoalContext(account),
		);
		expect(params(account, "create_sell_order")).toEqual([
			{
				orders: [
					{ item_id: "iron", quantity: 5, price_each: 50 },
					{ item_id: "gold", quantity: 5, price_each: 900 },
				],
			},
		]);
		expect(params(account, "deposit")).toEqual([]);
	});

	test("a sale filled at once counts, though no order was left on the book", async () => {
		const account = new FakeLibGoalAccount(
			{ location: DOCKED, cargo: [stack("iron", 10)] },
			{ create_sell_order: () => bulk([{ index: 0, success: true, quantity_filled: 10 }]) },
		);
		const result = await new LibSellOrDepositCargo({ listPrice: 5 }).execute(
			makeLibGoalContext(account),
		);
		expect(result.success).toBe(true);
		expect(result.message).toContain("1 listed");
	});

	test("a deposit refused for a stale quantity is retried with what is really aboard", async () => {
		let attempt = 0;
		const account = new FakeLibGoalAccount(
			{ location: DOCKED, cargo: [stack("neon", 100), stack("iron", 5)] },
			{
				deposit: () => {
					attempt++;
					return attempt === 1
						? bulk([
								{ item_id: "neon", quantity: 100, success: false, error: "insufficient_cargo" },
								{ item_id: "iron", quantity: 5, success: true },
							])
						: bulk([{ item_id: "neon", quantity: 80, success: true }]);
				},
			},
		);
		account.refreshReturns = { location: DOCKED, cargo: [stack("neon", 80)] };
		const result = await new LibEnsureEmptyCargo().execute(makeLibGoalContext(account));
		expect(result.success).toBe(true);
		expect(params(account, "deposit")[1]).toEqual({
			items: [{ item_id: "neon", quantity: 80 }],
			target: "self",
		});
	});
});

describe("buy-items", () => {
	const originalFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = originalFetch;
		resetItemCatalogForTests();
	});
	const selling = (quantity: number, price_each: number) =>
		market([{ item_id: "plate", sell_orders: [{ quantity, price_each }] }]);

	test("fits the order to the hold by item size", async () => {
		resetItemCatalogForTests();
		globalThis.fetch = (() =>
			Promise.resolve(
				Response.json({ items: [{ id: "plate", size: 2 }] }),
			)) as unknown as typeof fetch;
		const account = new FakeLibGoalAccount(
			{ location: DOCKED, ship: { cargo_capacity: 100, cargo_used: 0 }, cargo: [] },
			{ view_market: selling(500, 5) },
		);
		await new LibBuyItems({ items: [{ itemId: "plate", maxPrice: 10 }] }).execute(
			makeLibGoalContext(account),
		);
		expect(params(account, "buy")).toEqual([{ id: "plate", quantity: 50 }]);
	});

	test("counts units aboard toward maxQuantity only when asked", async () => {
		const run = async (countAboard: boolean): Promise<unknown[]> => {
			const account = new FakeLibGoalAccount(
				{
					location: DOCKED,
					ship: { cargo_capacity: 100, cargo_used: 10 },
					cargo: [stack("plate", 10)],
				},
				{ view_market: selling(500, 5) },
			);
			await new LibBuyItems({
				items: [{ itemId: "plate", maxPrice: 10, maxQuantity: 10 }],
				countAboard,
			}).execute(makeLibGoalContext(account));
			return params(account, "buy");
		};
		expect(await run(true)).toEqual([]);
		expect(await run(false)).toEqual([{ id: "plate", quantity: 10 }]);
	});

	test("says when the purchase came out above the price limit", async () => {
		const account = new FakeLibGoalAccount(
			{
				location: DOCKED,
				ship: { cargo_capacity: 100, cargo_used: 1 },
				cargo: [stack("plate", 1)],
			},
			{
				view_market: selling(10, 5),
				buy: () => ({
					command: "buy",
					tick: 0,
					delta: { details: { quantity: 10, total_cost: 500 } },
				}),
			},
		);
		const result = await new LibBuyItems({ items: [{ itemId: "plate", maxPrice: 10 }] }).execute(
			makeLibGoalContext(account),
		);
		expect(result.message).toContain("over the 10cr limit");
	});
});

describe("ensure-marketbook", () => {
	const order = (order_id: string, quantity: number, price_each: number) => ({
		order_id,
		item_id: "iron",
		side: "sell",
		quantity,
		remaining: quantity,
		price_each,
	});
	const sync = async (orders: unknown[], targets: Array<[number, number]>) => {
		const account = new FakeLibGoalAccount(
			{ location: DOCKED },
			{ view_orders: () => ({ result: "", structuredContent: { orders, has_more: false } }) },
		);
		await new LibEnsureMarketbook({
			targetOrders: targets.map(([quantity, price]) => ({
				itemId: "iron",
				side: "sell" as const,
				quantity,
				price,
			})),
		}).execute(makeLibGoalContext(account));
		return account;
	};

	test("one rung of a ladder does not take the order belonging to another", async () => {
		const account = await sync(
			[order("a", 50, 10), order("b", 100, 12)],
			[
				[100, 10],
				[100, 12],
			],
		);
		expect(params(account, "modify_order")).toEqual([]);
		expect(params(account, "create_sell_order")).toEqual([
			{ orders: [{ item_id: "iron", quantity: 50, price_each: 10 }] },
		]);
	});

	test("never reprices an order bigger than the target needs", async () => {
		const account = await sync([order("a", 5000, 50)], [[100, 10]]);
		expect(params(account, "modify_order")).toEqual([]);
		expect(params(account, "create_sell_order")).toEqual([
			{ orders: [{ item_id: "iron", quantity: 100, price_each: 10 }] },
		]);
	});
});

describe("unload-at-station", () => {
	const unload = (options: Partial<ConstructorParameters<typeof LibUnloadAtStation>[0]>) => {
		const account = new FakeLibGoalAccount(
			{
				location: DOCKED,
				ship: { fuel: 1, max_fuel: 1, hull: 1, max_hull: 1 },
				cargo: [stack("iron", 50)],
			},
			{ view_market: market([{ item_id: "iron", best_buy: 9, best_buy_qty: 500 }]) },
		);
		const goal = new LibUnloadAtStation({
			systemId: "sol",
			poiId: "sol_station",
			baseId: "sol_base",
			destType: "market",
			...options,
		});
		return goal.execute(makeLibGoalContext(account)).then((result) => ({ account, result }));
	};

	test("personal-storage stores the cargo even when someone would buy it", async () => {
		const { account } = await unload({ destType: "personal-storage" });
		expect(params(account, "create_sell_order")).toEqual([]);
		expect(params(account, "deposit")).toHaveLength(1);
	});

	test("a market item without a minPrice sells to current buyers", async () => {
		const { account } = await unload({ items: [{ itemId: "iron" }] });
		expect(params(account, "create_sell_order")).toEqual([
			{ orders: [{ item_id: "iron", quantity: 50, price_each: 9 }] },
		]);
	});

	test("a gift without a recipient fails instead of delivering nothing", async () => {
		const { account, result } = await unload({ destType: "gift" });
		expect(result.success).toBe(false);
		expect(account.calls).toEqual([]);
	});
});

describe("storage to faction", () => {
	test("the loop ends though docking keeps drawing credits from the treasury", async () => {
		let stored = [{ item_id: "iron", quantity: 5 }];
		const account: FakeLibGoalAccount = new FakeLibGoalAccount(
			{
				location: DOCKED,
				player: { credits: 5000 },
				ship: { fuel: 1, max_fuel: 1, hull: 1, max_hull: 1 },
			},
			{
				view: () => ({ result: "", structuredContent: { items: stored, credits: 100_000 } }),
				withdraw: () => {
					account.setState({ player: { credits: 1000 } });
					return fakeMutationResult("withdraw");
				},
				deposit: (p) => {
					if ((p as { item_id: string }).item_id === "credits") {
						account.setState({ player: { credits: 0 } });
					} else {
						stored = [];
					}
					return fakeMutationResult("deposit");
				},
			},
		);
		const result = await runStorageTransferLoop(
			{
				systemId: "sol",
				stationPoiId: "sol_station",
				baseId: "sol_base",
				loopOptions: { maxIterations: 20, retryDelayMs: 1 },
			},
			makeLibGoalContext(account),
		);
		expect(result.iterationCount).toBe(2);
		expect(
			params(account, "deposit").filter((p) => (p as { item_id: string }).item_id === "credits"),
		).toHaveLength(1);
	});

	test("reports failure when the reduced transfer is refused too", async () => {
		let attempt = 0;
		const account = new FakeLibGoalAccount(
			{ location: DOCKED },
			{
				view: () => ({
					result: "",
					structuredContent: { items: [{ item_id: "iron", quantity: 50 }] },
				}),
				deposit: () => {
					attempt++;
					throw attempt === 1
						? new SpacemoltError("storage_cap", "already has 90 of Iron (cap: 100)")
						: new SpacemoltError("no_permission", "Not allowed");
				},
			},
		);
		const result = await new LibTransferStorageToFaction().execute(makeLibGoalContext(account));
		expect(result.success).toBe(false);
		expect(result.message).toContain("Not allowed");
	});
});

describe("refits", () => {
	const module = (module_id: string, type_id: string, fixed = false) => ({
		module_id,
		type_id,
		...(fixed ? { fixed: true } : {}),
	});
	const refit = async (modules: unknown[], desired: string[], cleanupFails = false) => {
		const account: FakeLibGoalAccount = new FakeLibGoalAccount(
			{
				location: DOCKED,
				ship: { fuel: 1, max_fuel: 1, hull: 1, max_hull: 1 },
				cargo: [],
				modules: modules as never,
			},
			{
				uninstall_mod: () => {
					account.setState({ cargo: [stack("gun", 1), stack("dust", 3)], modules: [] });
					return fakeMutationResult("uninstall_mod");
				},
				deposit: () =>
					cleanupFails
						? bulk([{ item_id: "dust", quantity: 3, success: false, error: "storage_full" }])
						: fakeMutationResult("deposit"),
			},
		);
		const result = await new LibEnsureLoadout({
			systemId: "sol",
			poiId: "sol_station",
			baseId: "sol_base",
			modules: desired,
			uninstalledStorage: "cargo",
		}).execute(makeLibGoalContext(account));
		return { account, result };
	};

	test("leaves a module built into the hull alone", async () => {
		const { account, result } = await refit([module("m1", "core", true)], []);
		expect(result.success).toBe(true);
		expect(params(account, "uninstall_mod")).toEqual([]);
	});

	test("keeps removed modules aboard when told to, clearing out the rest", async () => {
		const { account } = await refit([module("m1", "gun")], []);
		expect(params(account, "deposit")).toEqual([
			{ items: [{ item_id: "dust", quantity: 3 }], target: "self" },
		]);
	});

	test("reports a failed cleanup", async () => {
		const { result } = await refit([module("m1", "gun")], [], true);
		expect(result.success).toBe(false);
		expect(result.message).toContain("cleanup-cargo");
	});

	test("uninstall-mod refuses a module type, naming the ones installed", async () => {
		const account = new FakeLibGoalAccount({
			location: DOCKED,
			modules: [module("m1", "gun")] as never,
		});
		const result = await new LibUninstallMod({ moduleId: "gun" }).execute(
			makeLibGoalContext(account),
		);
		expect(result.success).toBe(false);
		expect(result.message).toContain("m1");
	});

	test("ensure-magazines swaps a full magazine of the wrong ammunition", async () => {
		const account = new FakeLibGoalAccount(
			{
				cargo: [stack("ap", 2)],
				modules: [
					{
						module_id: "g1",
						type_id: "gun",
						magazine_size: 10,
						current_ammo: 10,
						loaded_ammo_id: "slug",
					},
				] as never,
			},
			{ reload: () => bulk([{ index: 0, success: false, error_code: "magazine_full" }]) },
		);
		const result = await new LibEnsureMagazines({ ammo: { gun: "ap" } }).execute(
			makeLibGoalContext(account),
		);
		expect(params(account, "reload")).toHaveLength(1);
		expect(result.success).toBe(false);
	});
});
