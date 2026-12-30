import { describe, expect, test } from "bun:test";
import { SpacemoltError } from "@spacemolt/lib";
import { makeLibGoalContext } from "../../src/dispatcher/lib-goal-context.js";
import type { FleetAccess } from "../../src/fleet/fleet-access.js";
import { fleetMove } from "../../src/fleet/fleet-move.js";
import {
	type FakeCommandHandlers,
	FakeLibGoalAccount,
	fakeMutationResult,
} from "../dispatcher/lib-fakes.js";

const DEST = { system_id: "keelbreak", poi_id: "arena", in_transit: false };
const opts = { systemId: "keelbreak", poiId: "arena", maxWaitMs: 20 };

const fleetOf = (memberIds: string[]) => () => ({
	result: "",
	structuredContent: {
		action: "status",
		in_fleet: true,
		is_leader: true,
		fleet_id: "f-1",
		members: [
			{ player_id: "leader", username: "L", is_leader: true },
			...memberIds.map((id) => ({ player_id: id, username: id, is_leader: false })),
		],
	},
});

function leaderAt(
	location: Record<string, unknown>,
	memberIds: string[],
	handlers: FakeCommandHandlers = {},
): FakeLibGoalAccount {
	return new FakeLibGoalAccount(
		{
			location,
			ship: { fuel: 100, max_fuel: 100, hull: 50, max_hull: 50 },
			player: { id: "leader-id" },
		},
		{
			status: fleetOf(memberIds),
			travel: () => fakeMutationResult("travel"),
			jump: () => fakeMutationResult("jump"),
			...handlers,
		},
	);
}

const memberAt = (location: Record<string, unknown>) =>
	new FakeLibGoalAccount({ location, ship: { fuel: 100, max_fuel: 100, hull: 50, max_hull: 50 } });

const access = (members: Record<string, FakeLibGoalAccount>): FleetAccess => ({
	resolve: (id) => id,
	contextFor: (id) => {
		const account = members[id];
		return account === undefined ? undefined : makeLibGoalContext(account);
	},
	busyReason: () => undefined,
});

describe("fleetMove", () => {
	test("reports every member that arrived with the leader", async () => {
		const leader = leaderAt(DEST, ["alpha", "beta"]);
		const alpha = memberAt(DEST);
		const beta = memberAt(DEST);

		const result = await fleetMove(makeLibGoalContext(leader), access({ alpha, beta }), opts);

		expect(result.success).toBe(true);
		expect(result.summary.total).toBe(3);
		expect(result.accounts["alpha"]?.success).toBe(true);
		expect(result.accounts["beta"]?.success).toBe(true);
	});

	test("a member that never arrives is reported with where it actually is", async () => {
		const leader = leaderAt(DEST, ["stray"]);
		const stray = memberAt({ system_id: "sol", poi_id: "sol_station", in_transit: false });

		const result = await fleetMove(makeLibGoalContext(leader), access({ stray }), opts);

		expect(result.success).toBe(false);
		expect(result.accounts["stray"]?.message).toContain("did_not_arrive");
		expect(result.accounts["stray"]?.message).toContain("sol");
	});

	test("waits for a mid-transit leader instead of classifying members against a phantom", async () => {
		// Mid-jump the leader reports no POI, so every member looks like a stray.
		const leader = leaderAt({ system_id: "keelbreak", poi_id: undefined, in_transit: true }, [
			"alpha",
		]);
		leader.refreshReturns = { location: DEST };
		const alpha = memberAt(DEST);

		const result = await fleetMove(makeLibGoalContext(leader), access({ alpha }), opts);

		expect(leader.refreshCalls).toBeGreaterThan(0);
		expect(result.message).toContain("waited for the leader");
	});

	test("members are not asked to arrive somewhere the leader never reached", async () => {
		const leader = new FakeLibGoalAccount(
			{
				location: { system_id: "sol", poi_id: "sol_station", in_transit: false },
				ship: { fuel: 0, max_fuel: 100 },
			},
			{
				status: fleetOf(["alpha"]),
				travel: () => {
					throw new Error("unknown_destination");
				},
			},
		);
		const alpha = memberAt({ system_id: "sol", poi_id: "sol_station", in_transit: false });

		const result = await fleetMove(makeLibGoalContext(leader), access({ alpha }), opts);

		expect(result.success).toBe(false);
		expect(result.accounts["alpha"]?.message).toContain("leader_did_not_arrive");
	});

	test("an unreachable member is reported not_connected", async () => {
		const leader = leaderAt(DEST, ["ghost"]);
		const result = await fleetMove(makeLibGoalContext(leader), access({}), opts);
		expect(result.accounts["ghost"]?.message).toBe("not_connected");
	});
});

describe("fleetMove safety and keying", () => {
	const busyAccess = (
		members: Record<string, FakeLibGoalAccount>,
		busy: Record<string, string>,
	): FleetAccess => ({
		resolve: (id) => id,
		contextFor: (id) => {
			const account = members[id];
			return account === undefined ? undefined : makeLibGoalContext(account);
		},
		busyReason: (id) => busy[id],
	});

	test("does not command a member that is busy", async () => {
		// Docking and refuelling a ship mid-loop would put two things in charge
		// of one ship — the same rule ensure-fleet already honours.
		const leader = leaderAt(DEST, ["miner"]);
		const miner = memberAt(DEST);

		const result = await fleetMove(
			makeLibGoalContext(leader),
			busyAccess({ miner }, { miner: "busy:loop:mining" }),
			opts,
		);

		expect(result.success).toBe(false);
		expect(result.accounts["miner"]?.message).toBe("busy:loop:mining");
		expect(miner.calls).toHaveLength(0);
	});

	test("keys the leader's result by its player id, not the literal 'leader'", async () => {
		const leader = leaderAt(DEST, []);
		const result = await fleetMove(makeLibGoalContext(leader), access({}), opts);
		expect(Object.keys(result.accounts)).toEqual(["leader-id"]);
	});
});

describe("fleetMove refuel/repair defaults", () => {
	test("a move to a bare POI does not try to refuel, and members do not fail", async () => {
		// Reported live: a fleet moved to an arena POI reported both members
		// "Cannot refuel: must be docked at a station" despite having arrived.
		// Refuelling needs a station, so it must not default on without a baseId.
		const leader = leaderAt(DEST, ["alpha"]);
		const alpha = memberAt(DEST);

		const result = await fleetMove(makeLibGoalContext(leader), access({ alpha }), opts);

		expect(result.success).toBe(true);
		expect(result.accounts["alpha"]?.success).toBe(true);
		expect(alpha.calls.some((c) => c.action === "refuel")).toBe(false);
		expect(alpha.calls.some((c) => c.action === "repair")).toBe(false);
	});

	test("refuel and repair default ON when a baseId is given", async () => {
		const leader = leaderAt({ ...DEST, docked_at: "arena_base" }, ["alpha"]);
		const alpha = memberAt({ ...DEST, docked_at: "arena_base" });

		const result = await fleetMove(makeLibGoalContext(leader), access({ alpha }), {
			...opts,
			baseId: "arena_base",
		});

		expect(result.success).toBe(true);
		// Both already full, so satisfied without a wire call — the point is that
		// the steps ran rather than being skipped.
		expect(result.accounts["alpha"]?.message).toContain("fuel ok");
		expect(result.accounts["alpha"]?.message).toContain("hull ok");
	});

	test("the leader is readied on the same terms as the members", async () => {
		// Previously the leader skipped refuel/repair entirely, so one request
		// treated the leader and the members differently.
		const leader = leaderAt({ ...DEST, docked_at: "arena_base" }, []);

		const result = await fleetMove(makeLibGoalContext(leader), access({}), {
			...opts,
			baseId: "arena_base",
		});

		expect(result.accounts["leader-id"]?.message).toContain("fuel ok");
	});

	test("explicit refuel:false is honoured even with a baseId", async () => {
		const leader = leaderAt({ ...DEST, docked_at: "arena_base" }, ["alpha"]);
		const alpha = memberAt({ ...DEST, docked_at: "arena_base" });

		const result = await fleetMove(makeLibGoalContext(leader), access({ alpha }), {
			...opts,
			baseId: "arena_base",
			refuel: false,
			repair: false,
		});

		expect(result.success).toBe(true);
		expect(result.accounts["alpha"]?.message).not.toContain("fuel");
	});
});

describe("fleetMove readiness", () => {
	test("leaves a member alone that became busy while it was waited for", async () => {
		const leader = leaderAt(DEST, ["alpha"]);
		const alpha = memberAt(DEST);
		let asked = 0;
		const result = await fleetMove(
			makeLibGoalContext(leader),
			{ ...access({ alpha }), busyReason: () => (++asked > 1 ? "in_combat" : undefined) },
			opts,
		);
		expect(result.accounts["alpha"]?.message).toBe("in_combat");
		expect(alpha.calls).toEqual([]);
	});

	test("still readies the members when the leader arrived but couldn't refuel", async () => {
		const leader = leaderAt({ ...DEST, docked_at: "base" }, ["alpha"], {
			refuel: () => {
				throw new SpacemoltError("insufficient_credits", "Too poor");
			},
		});
		leader.setState({ ship: { fuel: 1, max_fuel: 100, hull: 50, max_hull: 50 } });
		const alpha = memberAt({ ...DEST, docked_at: "base" });
		const result = await fleetMove(makeLibGoalContext(leader), access({ alpha }), {
			...opts,
			baseId: "base",
		});
		expect(result.accounts["leader-id"]?.success).toBe(false);
		expect(result.accounts["alpha"]?.success).toBe(true);
	});
});
