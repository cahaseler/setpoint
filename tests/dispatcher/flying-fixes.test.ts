import { describe, expect, test } from "bun:test";
import { ConnectionClosedError, SpacemoltError } from "@spacemolt/lib";
import type { GoalResult } from "../../src/dispatcher/goals.js";
import { succeeded } from "../../src/dispatcher/goals.js";
import { LibDrainTowedWreck } from "../../src/dispatcher/lib-compounds/drain-towed-wreck.js";
import { LibFuelRescue } from "../../src/dispatcher/lib-compounds/fuel-rescue.js";
import { LibLootUntilFull } from "../../src/dispatcher/lib-compounds/loot-until-full.js";
import { LibMineUntilFull } from "../../src/dispatcher/lib-compounds/mine-until-full.js";
import { LibMineWithJettison } from "../../src/dispatcher/lib-compounds/mine-with-jettison.js";
import { type LibGoal, makeLibGoalContext } from "../../src/dispatcher/lib-goal-context.js";
import { fetchBeforeLoop, runLibLoop } from "../../src/dispatcher/lib-loops.js";
import { runExplorationLoop } from "../../src/dispatcher/lib-loops/exploration-loop.js";
import { LibFuelRouteGuard } from "../../src/dispatcher/lib-loops/fuel-route-guard.js";
import { LibMiningIteration } from "../../src/dispatcher/lib-loops/mining-iteration.js";
import {
	type RoamingSalvageLoopOptions,
	runRoamingSalvageLoop,
} from "../../src/dispatcher/lib-loops/roaming-salvage-loop.js";
import { runTowSalvageLoop } from "../../src/dispatcher/lib-loops/tow-salvage-loop.js";
import { LibDockAt } from "../../src/dispatcher/lib-primitives/dock-at.js";
import { LibGoToPoi } from "../../src/dispatcher/lib-primitives/go-to-poi.js";
import { LibNavigateToSystem } from "../../src/dispatcher/lib-primitives/navigate-to-system.js";
import { LibNavigateViaRoute } from "../../src/dispatcher/lib-primitives/navigate-via-route.js";
import { FakeLibGoalAccount, fakeMutationResult } from "./lib-fakes.js";

const count = (account: FakeLibGoalAccount, action: string): number =>
	account.calls.filter((c) => c.action === action).length;
const route = (over: Record<string, unknown> = {}) => ({
	result: "",
	structuredContent: {
		found: true,
		route: [{ system_id: "sol" }, { system_id: "alpha" }],
		total_jumps: 1,
		fuel_per_jump: 5,
		estimated_fuel: 5,
		fuel_available: 500,
		...over,
	},
});
const details = (d: unknown) => ({ command: "", tick: 0, delta: { details: d } });

describe("dock-at", () => {
	const dockAt = (docksAt: string, target: string) => {
		const account: FakeLibGoalAccount = new FakeLibGoalAccount(
			{ location: { system_id: "sol", poi_id: "station_a" } },
			{
				dock: () => {
					account.setState({
						location: { system_id: "sol", poi_id: "station_a", docked_at: docksAt },
					});
					return fakeMutationResult("dock");
				},
			},
		);
		return new LibDockAt(target).execute(makeLibGoalContext(account));
	};

	test("fails when the ship docked somewhere else", async () => {
		const result = await dockAt("base_a", "base_b");
		expect(result.success).toBe(false);
		expect(result.message).toContain("base_a");
	});

	test("accepts a target named by its POI", async () => {
		expect((await dockAt("base_a", "station_a")).success).toBe(true);
	});

	test("already docked elsewhere is not already satisfied", async () => {
		const account = new FakeLibGoalAccount(
			{ location: { system_id: "sol", poi_id: "station_a", docked_at: "base_a" } },
			{
				dock: () => {
					throw new SpacemoltError("already_docked", "Already docked");
				},
			},
		);
		const result = await new LibDockAt("base_b").execute(makeLibGoalContext(account));
		expect(result.success).toBe(false);
	});
});

describe("aborted trips stop sending", () => {
	test("fuel-rescue does not refuel after an abort on the last leg", async () => {
		const controller = new AbortController();
		const account: FakeLibGoalAccount = new FakeLibGoalAccount(
			{ location: { system_id: "sol", poi_id: "gate" } },
			{
				travel: () => {
					account.setState({ location: { system_id: "sol", poi_id: "wreck" } });
					controller.abort();
					return fakeMutationResult("travel");
				},
			},
		);
		const result = await new LibFuelRescue({
			systemId: "sol",
			poiId: "wreck",
			targetUsername: "Bob",
		}).execute(makeLibGoalContext(account, controller.signal));
		expect(result.success).toBe(false);
		expect(count(account, "refuel")).toBe(0);
	});

	test("go-to-poi does not send travel once aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		const account = new FakeLibGoalAccount({ location: { system_id: "sol", poi_id: "gate" } });
		const result = await new LibGoToPoi("belt").execute(
			makeLibGoalContext(account, controller.signal),
		);
		expect(result.success).toBe(false);
		expect(count(account, "travel")).toBe(0);
	});
});

describe("navigate-via-route", () => {
	test("waits out a jump whose reply was lost instead of sending it again", async () => {
		let reads = 0;
		const account: FakeLibGoalAccount = new FakeLibGoalAccount(
			{ location: { system_id: "sol" }, ship: { fuel: 100 } },
			{
				find_route: () => route(),
				jump: () => {
					account.setState({ location: { system_id: "", in_transit: true } });
					throw new ConnectionClosedError("socket closed");
				},
			},
		);
		account.refresh = () => {
			reads++;
			if (reads > 3) account.setState({ location: { system_id: "alpha", in_transit: false } });
			return Promise.resolve(account.state);
		};
		const result = await new LibNavigateViaRoute(["alpha"], 0, { pollIntervalMs: 1 }).execute(
			makeLibGoalContext(account),
		);
		expect(result.success).toBe(true);
		expect(count(account, "jump")).toBe(1);
	});

	test("checks fuel by a hop that resolves when the destination has no known path", async () => {
		const fly = (fuel: number) => {
			const account = new FakeLibGoalAccount(
				{ location: { system_id: "sol" }, ship: { fuel } },
				{
					find_route: (p) =>
						(p as { id: string }).id === "alpha"
							? route({ fuel_per_jump: 10, fuel_available: fuel })
							: route({ found: false, fuel_per_jump: 0, fuel_available: 0 }),
				},
			);
			return new LibNavigateViaRoute(
				["alpha", { systemId: "hidden", viaWormhole: "hole" }],
				20,
			).execute(makeLibGoalContext(account));
		};
		// 10 for the jump, 1 for the wormhole, 20 in reserve.
		expect((await fly(30)).message).toContain("need 31");
		expect((await fly(31)).success).toBe(true);
	});
});

test("navigate-to-system stops after the same refusal twice from the same place", async () => {
	const account = new FakeLibGoalAccount(
		{ location: { system_id: "sol" } },
		{
			find_route: () => route(),
			jump: () => {
				throw new SpacemoltError("in_battle", "You are in a battle");
			},
		},
	);
	const result = await new LibNavigateToSystem("alpha").execute(makeLibGoalContext(account));
	expect(result.success).toBe(false);
	expect(result.message).toContain("in a battle");
	expect(count(account, "jump")).toBe(2);
});

describe("wrecks", () => {
	const WRECKS = {
		result: "",
		structuredContent: {
			wrecks: [
				{ id: "w1", cargo: [{}] },
				{ id: "w2", cargo: [{}] },
			],
		},
	};
	const nothing = {
		looted: [],
		skipped: [{ name: "Big Gun", reason: "no room" }],
		wreck_empty: false,
	};

	test("looting moves on from a wreck with nothing this ship can take", async () => {
		const account = new FakeLibGoalAccount(
			{ location: { system_id: "sol" }, ship: { cargo_capacity: 100, cargo_used: 0 } },
			{
				wrecks: () => WRECKS,
				loot: (p) =>
					details(
						(p as { id: string }).id === "w1" ? nothing : { looted: [{}], wreck_empty: true },
					),
			},
		);
		await new LibLootUntilFull().execute(makeLibGoalContext(account));
		expect(account.calls.filter((c) => c.action === "loot").map((c) => c.params)).toEqual([
			{ id: "w1" },
			{ id: "w2" },
		]);
	});

	const drain = (depositOk: boolean, loot: unknown) => {
		const account = new FakeLibGoalAccount(
			{
				location: { docked_at: "yard" },
				cargo: [{ item_id: "scrap", item_name: "", quantity: 1, size: 1 }],
			},
			{
				loot: () => details(loot),
				deposit: () =>
					details({
						results: [{ item_id: "scrap", quantity: 1, success: depositOk, error: "storage_full" }],
					}),
			},
		);
		return new LibDrainTowedWreck({ wreckId: "w1" })
			.execute(makeLibGoalContext(account))
			.then((result) => ({ account, result }));
	};

	test("draining fails when the loot can't be unloaded", async () => {
		const { result } = await drain(false, { looted: [{}], wreck_empty: true });
		expect(result.success).toBe(false);
		expect(result.message).toContain("storage_full");
	});

	test("draining stops at once when what is left will never fit", async () => {
		const { account, result } = await drain(true, nothing);
		expect(result.message).toContain("Big Gun (no room)");
		expect(count(account, "loot")).toBe(1);
	});

	test("the tow loop takes a wreck already in tow to the yard first", async () => {
		const account: FakeLibGoalAccount = new FakeLibGoalAccount(
			{
				player: { towing_wreck_id: "old" },
				location: { system_id: "sol", poi_id: "yard_poi", docked_at: "yard" },
				ship: { fuel: 1, max_fuel: 1 },
				cargo: [],
			},
			{ loot: () => details({ looted: [], wreck_empty: true }) },
		);
		const result = await runTowSalvageLoop(
			{
				mode: "fixed",
				wreckSystemId: "sol",
				wreckPoiId: "field",
				yardSystemId: "sol",
				yardPoiId: "yard_poi",
				yardBaseId: "yard",
				loopOptions: { maxIterations: 1, retryDelayMs: 1 },
			},
			makeLibGoalContext(account),
		);
		expect(result.success).toBe(true);
		expect(account.calls.map((c) => c.action)).toEqual(["loot", "scrap"]);
	});
});

test("mining stops when a filter rejects everything here", async () => {
	for (const goal of [
		new LibMineUntilFull(),
		new LibMineWithJettison({ junkItemIds: [] }),
	] as LibGoal[]) {
		const account = new FakeLibGoalAccount(
			{ location: { system_id: "sol" }, ship: { cargo_capacity: 100, cargo_used: 0 } },
			{ mine: () => details({ kind: "filtered", message: "filter set to gold" }) },
		);
		const result = await goal.execute(makeLibGoalContext(account));
		expect(result.success).toBe(false);
		expect(result.message).toContain("filter set to gold");
		expect(count(account, "mine")).toBe(1);
	}
});

describe("mining round trip", () => {
	const sell = { systemId: "sol", stationPoiId: "sol_station", baseId: "sol_base" };
	const iterate = async (fuel: number, maxFuel: number, routes: Record<string, string[]> = {}) => {
		const account = new FakeLibGoalAccount(
			{
				location: { system_id: "sol", poi_id: "sol_station", docked_at: "sol_base" },
				ship: { fuel, max_fuel: maxFuel, hull: 1, max_hull: 1 },
			},
			{
				find_route: () => route({ estimated_fuel: 20, fuel_per_jump: 10, total_jumps: 2 }),
				refuel: () => {
					throw new SpacemoltError("insufficient_credits", "Too poor");
				},
			},
		);
		let left = false;
		const result = await new LibMiningIteration({
			iterationName: "mining-iteration",
			miningSystemId: "belt_system",
			miningPoiId: "belt",
			runGoal: {
				name: "run",
				execute: (): Promise<GoalResult> => {
					left = true;
					return Promise.resolve(succeeded("mined", 1));
				},
			},
			sellOptions: sell,
			sellPrepareOptions: { systemId: "sol", poiId: "sol_station", baseId: "sol_base" },
			depletedPhase: "mining",
			minFuelReserve: 0,
		}).execute(makeLibGoalContext(account, undefined, { routeFor: (id) => routes[id] }));
		return { left, result };
	};

	test("stays docked when the refuel falls short of the trip", async () => {
		const { left, result } = await iterate(30, 100);
		expect(left).toBe(false);
		expect(result.success).toBe(false);
	});

	test("leaves on a full tank, which is as good as it gets", async () => {
		expect((await iterate(30, 30)).left).toBe(true);
	});

	test("costs the way back by the loop's own route", async () => {
		expect((await iterate(45, 100)).left).toBe(true);
		const routes = { sol: ["a", "b", "c", "d", "sol"] };
		expect((await iterate(45, 100, routes)).left).toBe(false);
	});

	test("the return guard uses the loop's route too", async () => {
		const account = new FakeLibGoalAccount(
			{ location: { system_id: "belt_system" }, ship: { fuel: 30 } },
			{ find_route: () => route({ estimated_fuel: 20, fuel_per_jump: 10 }) },
		);
		const guard = new LibFuelRouteGuard({
			name: "guard",
			destinationSystemId: "sol",
			destinationPoiId: "sol_station",
			minFuelReserve: 0,
		});
		const ctx = makeLibGoalContext(account, undefined, {
			routeFor: () => ["a", "b", "c", "d", "sol"],
		});
		expect((await guard.execute(ctx)).message).toContain("need 50");
	});
});

describe("loop engine", () => {
	const ok: LibGoal = { name: "x", execute: () => Promise.resolve(succeeded("ok", 1)) };

	test("a failed read while waiting for arrival does not end the loop", async () => {
		const account = new FakeLibGoalAccount({ location: { system_id: "", in_transit: true } });
		account.refresh = () => Promise.reject(new SpacemoltError("read_repeat_limited", "Again?"));
		const result = await runLibLoop(() => ok, makeLibGoalContext(account), {
			maxIterations: 1,
			retryDelayMs: 1,
		});
		expect(result.success).toBe(true);
	});

	test("maxIterations can change while the loop runs, and long runs are counted in full", async () => {
		const account = new FakeLibGoalAccount({ location: { system_id: "sol" } });
		let limit = 500;
		let ran = 0;
		const result = await runLibLoop(
			() => {
				if (++ran === 150) limit = 160;
				return ok;
			},
			makeLibGoalContext(account),
			{ maxIterations: () => limit },
		);
		expect(result.iterationCount).toBe(160);
	});

	test("fetchBeforeLoop retries, gives up in the end, and stops when aborted", async () => {
		let tries = 0;
		const flaky = (): Promise<string> =>
			++tries < 3 ? Promise.reject(new Error("blip")) : Promise.resolve("map");
		expect(await fetchBeforeLoop("the map", flaky, { retryDelayMs: 1 })).toBe("map");
		const dead = (): Promise<string> => Promise.reject(new Error("dead"));
		await expect(
			fetchBeforeLoop("the map", dead, { retryDelayMs: 1, maxConsecutiveFailures: 2 }),
		).rejects.toThrow("dead");
		expect(
			await fetchBeforeLoop("the map", dead, { retryDelayMs: 1, signal: AbortSignal.abort() }),
		).toBeUndefined();
	});
});

test("exploration reads every page of intel, and stops once all is recorded", async () => {
	const systems = Array.from({ length: 250 }, (_, i) => ({
		system_id: `s${i}`,
		connections: [`s${i - 1}`, `s${i + 1}`],
		empire: "solarian",
	}));
	const account = new FakeLibGoalAccount(
		{ location: { system_id: "s0" }, ship: { fuel: 1, max_fuel: 1, hull: 1, max_hull: 1 } },
		{
			intel_status: () => ({ result: "", structuredContent: { intel_level: 2 } }),
			get_map: () => ({ result: "", structuredContent: { systems } }),
			query_intel: (p) => {
				const { offset, limit } = p as { offset: number; limit: number };
				return {
					result: "",
					structuredContent: { entries: systems.slice(offset, offset + limit), total: 250 },
				};
			},
		},
	);
	const result = await runExplorationLoop(
		{ systemId: "s0", stationPoiId: "p", baseId: "b", loopOptions: { maxIterations: 5 } },
		makeLibGoalContext(account),
	);
	expect(result.iterationCount).toBe(1);
	expect(count(account, "query_intel")).toBe(3);
	expect(count(account, "jump")).toBe(0);
});

describe("roaming salvage", () => {
	const HOME = { system_id: "sol", poi_id: "sol_station", in_transit: false };
	const run = async (
		account: FakeLibGoalAccount,
		maxIterations: number,
		over: Partial<RoamingSalvageLoopOptions> = {},
	) => {
		const options: RoamingSalvageLoopOptions = {
			homeSystemId: "sol",
			homeStationPoiId: "sol_station",
			homeBaseId: "sol_base",
			emptySweepDelayMs: 20,
			loopOptions: { maxIterations, retryDelayMs: 1 },
			...over,
		};
		const startedAt = Date.now();
		await runRoamingSalvageLoop(options, makeLibGoalContext(account));
		return Date.now() - startedAt;
	};
	const map = (...ids: string[]) => ({
		result: "",
		structuredContent: {
			systems: ids.map((system_id) => ({
				system_id,
				connections: ids.filter((i) => i !== system_id),
				empire: "solarian",
			})),
		},
	});

	test("waits between sweeps when there is nowhere to go", async () => {
		const account = new FakeLibGoalAccount(
			{ location: HOME, ship: { fuel: 1, max_fuel: 1 } },
			{ get_map: () => map("sol") },
		);
		expect(await run(account, 3)).toBeGreaterThanOrEqual(55);
	});

	test("skips a system out of range on a full tank instead of docking over and over", async () => {
		const account = new FakeLibGoalAccount(
			{ location: HOME, ship: { fuel: 10, max_fuel: 10 } },
			{ get_map: () => map("sol", "far"), find_route: () => route({ estimated_fuel: 999 }) },
		);
		expect(await run(account, 4)).toBeGreaterThanOrEqual(35);
		expect(count(account, "dock")).toBe(0);
	});

	test("waits for a ship in transit rather than calling the sweep complete", async () => {
		const account = new FakeLibGoalAccount(
			{ location: HOME, ship: { fuel: 1, max_fuel: 1 } },
			{ get_map: () => map("sol") },
		);
		let reads = 0;
		account.refresh = () => {
			if (++reads === 2) account.setState({ location: HOME });
			return Promise.resolve(account.state);
		};
		await run(account, 2, {
			loopOptions: {
				maxIterations: 2,
				retryDelayMs: 1,
				arrivalWait: { pollIntervalMs: 1 },
				// The second iteration starts mid-jump.
				onIterationComplete: (iteration) => {
					if (iteration === 1) {
						account.setState({ location: { system_id: "", in_transit: true } });
					}
				},
			},
		});
		expect(reads).toBe(2);
	});
});
