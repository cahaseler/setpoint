import { describe, expect, spyOn, test } from "bun:test";
import type { CombatEnvelope } from "@setpoint/protocol";
import type { LibAccountManager } from "../../src/accounts/lib-manager.js";
import type { RecoveryTarget } from "../../src/combat/combat-recovery.js";
import type { HazardModeStore, HazardSetting } from "../../src/combat/hazard-mode-store.js";
import { HazardReactor, type HazardWarning } from "../../src/combat/hazard-reactor.js";
import type { GoalResult } from "../../src/dispatcher/goals.js";
import type { ExecutingGoalEntry } from "../../src/server/account-release.js";
import type { JobManager } from "../../src/server/job-manager.js";
import type { LoopManager } from "../../src/server/loop-manager.js";
import { createEventBuffer } from "../../src/state/event-buffer.js";
import { FakeLibManagedAccount } from "../dispatcher/lib-fakes.js";

const MINING = {
	type: "mining",
	running: true,
	options: {
		sellSystemId: "sol",
		sellStationPoiId: "sol_station",
		sellBaseId: "sol_base",
	},
};

const OK: GoalResult = { success: true, message: "", alreadySatisfied: false, ticksUsed: 1 };
const BLOCKED: GoalResult = { ...OK, success: false, message: "route blocked" };

const warning = (hull: number, maxHull = 400): HazardWarning =>
	({
		dose_pct: 8,
		hazard: { type: "radiation", severity: 3 },
		hull,
		max_hull: maxHull,
		message: "Radiation is burning through your hull.",
	}) as HazardWarning;

function makeHarness(options: {
	setting?: HazardSetting;
	loopStatus?: { type: string; running: boolean; options: Record<string, unknown> } | undefined;
	executingGoal?: string;
	runningJob?: string;
	inCombat?: boolean;
	retreatResult?: GoalResult;
	systemPois?: unknown[];
	leaveResult?: GoalResult;
	now?: () => number;
}) {
	const left: string[] = [];
	const released: string[] = [];
	const loopManager = {
		getStatus: () => (released.length > 0 ? undefined : options.loopStatus),
		forceRemove: (id: string) => {
			released.push(id);
			return true;
		},
		deleteLoopConfig: () => Promise.resolve(),
	};
	const jobManager = {
		getRunningJob: () => (options.runningJob ? { goalType: options.runningJob } : undefined),
		getExecutionForAccount: () => undefined,
		failAllRunning: () => 0,
	};
	const executingGoals = new Map<string, ExecutingGoalEntry>();
	if (options.executingGoal) {
		executingGoals.set("p1", {
			goalType: options.executingGoal,
			startedAt: "",
			controller: new AbortController(),
			progress: { goalType: options.executingGoal, completedSteps: [], remainingSteps: [] },
			promise: Promise.resolve(),
		});
	}
	const combatEventsStore = createEventBuffer<CombatEnvelope>();
	const account = new FakeLibManagedAccount({
		playerId: "p1",
		username: "ILC Anneal",
		state: { location: { system_id: "sol", poi_id: "sol_belt" } } as never,
		handlers: {
			get_system: () => ({ structuredContent: { system: { pois: options.systemPois ?? [] } } }),
		},
	});
	const retreats: RecoveryTarget[] = [];
	const routesSeen: Array<unknown> = [];
	let executingDuringRetreat: string | undefined;
	const reactor = new HazardReactor({
		manager: {
			getByPlayerId: (id: string) => (id === "p1" ? account : undefined),
		} as unknown as LibAccountManager,
		loopManager: loopManager as unknown as LoopManager,
		jobManager: jobManager as unknown as JobManager,
		executingGoals,
		configDir: "/nonexistent",
		combatEventsStore,
		hazardModeStore: {
			get: () => options.setting ?? { mode: "retreat" },
		} as unknown as HazardModeStore,
		isInCombat: () => options.inCombat === true,
		...(options.now ? { now: options.now } : {}),
		leave: async (_ctx, poiId) => {
			left.push(poiId);
			return options.leaveResult ?? OK;
		},
		retreat: async (ctx, target) => {
			retreats.push(target);
			routesSeen.push(ctx.routeFor?.(target.systemId));
			executingDuringRetreat = executingGoals.get("p1")?.goalType;
			return (
				options.retreatResult ?? {
					success: true,
					message: "Docked",
					alreadySatisfied: false,
					ticksUsed: 2,
				}
			);
		},
	});
	const events = (): string[] => combatEventsStore.recent("p1").map((e) => e.type);
	const settle = async (): Promise<void> => {
		for (let i = 0; i < 10; i++) await Promise.resolve();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
	};
	return {
		reactor,
		released,
		retreats,
		routesSeen,
		events,
		settle,
		executingGoals,
		left,
		executingDuringRetreat: () => executingDuringRetreat,
	};
}

/** Silence the reactor's warn/info lines; the assertions are on behaviour. */
function quietly<T>(fn: () => Promise<T>): Promise<T> {
	const warn = spyOn(console, "warn").mockImplementation(() => {});
	const info = spyOn(console, "info").mockImplementation(() => {});
	return fn().finally(() => {
		warn.mockRestore();
		info.mockRestore();
	});
}

describe("HazardReactor", () => {
	test("retreat (default): stops the loop and docks at its sell station", async () => {
		const h = makeHarness({ loopStatus: MINING });

		await quietly(async () => {
			h.reactor.handle("p1", warning(380));
			await h.settle();
		});

		expect(h.released).toEqual(["p1"]);
		expect(h.retreats).toEqual([{ systemId: "sol", poiId: "sol_station", baseId: "sol_base" }]);
		expect(h.events()).toEqual(["hazard_retreat_started", "hazard_retreat_completed"]);
	});

	test("the retreat holds the account as busy while it runs, then frees it", async () => {
		const h = makeHarness({ loopStatus: MINING });

		await quietly(async () => {
			h.reactor.handle("p1", warning(380));
			await h.settle();
		});

		expect(h.executingDuringRetreat()).toBe("hazard-retreat");
		expect(h.executingGoals.has("p1")).toBe(false);
	});

	test("the retreat flies the stopped loop's own routes", async () => {
		// The caller routed this loop around something; leaving a hazard by way
		// of that system would trade one danger for another.
		const h = makeHarness({
			loopStatus: {
				...MINING,
				options: {
					...MINING.options,
					sellSystemId: "lhs_1140",
					routes: { lhs_1140: ["sol", "ross_128", "lhs_1140"] },
				},
			},
		});

		await quietly(async () => {
			h.reactor.handle("p1", warning(380));
			await h.settle();
		});

		expect(h.routesSeen).toEqual([["sol", "ross_128", "lhs_1140"]]);
	});

	test("external: never intervenes", async () => {
		const h = makeHarness({ setting: { mode: "external" }, loopStatus: MINING });

		await quietly(async () => {
			h.reactor.handle("p1", warning(10));
			await h.settle();
		});

		expect(h.released).toEqual([]);
		expect(h.events()).toEqual([]);
	});

	test("tolerate: keeps working while hull is at or above the floor", async () => {
		const h = makeHarness({ setting: { mode: "tolerate", minHullPct: 40 }, loopStatus: MINING });

		await quietly(async () => {
			h.reactor.handle("p1", warning(160)); // exactly 40%
			await h.settle();
		});

		expect(h.released).toEqual([]);
	});

	test("tolerate: retreats once hull falls below the floor", async () => {
		const h = makeHarness({ setting: { mode: "tolerate", minHullPct: 40 }, loopStatus: MINING });

		await quietly(async () => {
			h.reactor.handle("p1", warning(156));
			await h.settle();
		});

		expect(h.released).toEqual(["p1"]);
		expect(h.retreats).toHaveLength(1);
	});

	test("leaves a ship alone when setpoint is running nothing on it", async () => {
		// Someone else is driving it; moving it would be a second driver.
		const h = makeHarness({ loopStatus: undefined });

		await quietly(async () => {
			h.reactor.handle("p1", warning(10));
			await h.settle();
		});

		expect(h.released).toEqual([]);
		expect(h.events()).toEqual([]);
	});

	test("leaves a ship in combat to the combat response", async () => {
		const h = makeHarness({ loopStatus: MINING, inCombat: true });

		await quietly(async () => {
			h.reactor.handle("p1", warning(10));
			await h.settle();
		});

		expect(h.released).toEqual([]);
	});

	test("a second warning during a retreat does not start another", async () => {
		const h = makeHarness({ loopStatus: MINING });

		await quietly(async () => {
			h.reactor.handle("p1", warning(380));
			h.reactor.handle("p1", warning(350));
			await h.settle();
		});

		expect(h.retreats).toHaveLength(1);
	});

	test("a goal with no station of its own docks at the nearest hazard-free station", async () => {
		const h = makeHarness({
			executingGoal: "go-to-poi",
			systemPois: [
				{ id: "sol_belt", position: { x: 0, y: 0 } },
				{
					id: "far_station",
					base_id: "far_base",
					base_type: "station",
					position: { x: 100, y: 0 },
				},
				{
					id: "hot_station",
					base_id: "hot_base",
					base_type: "station",
					hazard: { type: "radiation", severity: 2 },
					position: { x: 1, y: 0 },
				},
				{
					id: "near_station",
					base_id: "near_base",
					base_type: "station",
					position: { x: 10, y: 0 },
				},
				{ id: "outpost", base_id: "outpost_base", base_type: "outpost", position: { x: 2, y: 0 } },
			],
		});

		await quietly(async () => {
			h.reactor.handle("p1", warning(380));
			await h.settle();
		});

		expect(h.retreats).toEqual([{ systemId: "sol", poiId: "near_station", baseId: "near_base" }]);
	});

	test("reports failure when no safe station exists, rather than going nowhere silently", async () => {
		const h = makeHarness({ runningJob: "navigate-to-system", systemPois: [{ id: "sol_belt" }] });

		await quietly(async () => {
			h.reactor.handle("p1", warning(380));
			await h.settle();
		});

		expect(h.events()).toEqual(["hazard_retreat_started", "hazard_retreat_failed"]);
		expect(h.retreats).toEqual([]);
	});

	test("a retreat that fails to dock is reported as failed", async () => {
		const h = makeHarness({
			loopStatus: MINING,
			retreatResult: {
				success: false,
				message: "route blocked",
				alreadySatisfied: false,
				ticksUsed: 1,
			},
		});

		await quietly(async () => {
			h.reactor.handle("p1", warning(380));
			await h.settle();
		});

		expect(h.events()).toEqual(["hazard_retreat_started", "hazard_retreat_failed"]);
	});

	test("a retreat that failed is tried again on the next warning, and not once it is out", async () => {
		const options = { loopStatus: MINING, retreatResult: BLOCKED };
		const h = makeHarness(options);
		await quietly(async () => {
			h.reactor.handle("p1", warning(380));
			await h.settle();
			h.reactor.handle("p1", warning(360));
			await h.settle();
			expect(h.retreats).toHaveLength(2);
			options.retreatResult = OK;
			h.reactor.handle("p1", warning(340));
			await h.settle();
			h.reactor.handle("p1", warning(320));
			await h.settle();
		});
		expect(h.retreats).toHaveLength(3);
		expect(h.retreats[2]?.baseId).toBe("sol_base");
	});

	test("falls back to a safe station here when the loop's own cannot be reached", async () => {
		const options = {
			loopStatus: MINING,
			retreatResult: BLOCKED,
			systemPois: [
				{ id: "sol_belt" },
				{ id: "near_station", base_id: "near_base", base_type: "station" },
			],
			leaveResult: BLOCKED,
		};
		const h = makeHarness(options);
		await quietly(async () => {
			h.reactor.handle("p1", warning(380));
			await h.settle();
		});
		expect(h.retreats.map((t) => t.baseId)).toEqual(["sol_base", "near_base"]);
	});

	test("leaves for a hazard-free POI when the system has no safe station", async () => {
		const h = makeHarness({
			runningJob: "go-to-poi",
			systemPois: [
				{ id: "sol_belt" },
				{ id: "hot", hazard: { type: "radiation", severity: 1 } },
				{ id: "sol_star" },
			],
		});
		await quietly(async () => {
			h.reactor.handle("p1", warning(380));
			await h.settle();
		});
		expect(h.left).toEqual(["sol_star"]);
		expect(h.events()).toEqual(["hazard_retreat_started", "hazard_retreat_completed"]);
	});

	test("an operator's abort ends the retreat for good; a battle only postpones it", async () => {
		for (const inCombat of [false, true]) {
			const options = { loopStatus: MINING, retreatResult: BLOCKED, inCombat: false };
			const h = makeHarness(options);
			await quietly(async () => {
				h.reactor.handle("p1", warning(380));
				const entry = h.executingGoals.get("p1");
				options.inCombat = inCombat;
				entry?.controller.abort();
				await h.settle();
				options.inCombat = false;
				const before = h.retreats.length;
				h.reactor.handle("p1", warning(360));
				await h.settle();
				expect(h.retreats.length - before).toBe(inCombat ? 1 : 0);
			});
		}
	});

	test("a failed retreat is forgotten once the warnings have stopped", async () => {
		let now = 0;
		const h = makeHarness({ loopStatus: MINING, retreatResult: BLOCKED, now: () => now });
		await quietly(async () => {
			h.reactor.handle("p1", warning(380));
			await h.settle();
			now = 10 * 60_000;
			h.reactor.handle("p1", warning(360));
			await h.settle();
		});
		expect(h.retreats).toHaveLength(1);
	});
});
