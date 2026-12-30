import type { RouteHop } from "@setpoint/protocol";
import { hopSystemId } from "@setpoint/protocol";
import type { LibGoalContext } from "./lib-goal-context.js";

/**
 * The part of a caller-supplied route still to fly from `currentSystemId`. A
 * ship that is not on the route starts from its first hop.
 */
export function hopsFrom(route: RouteHop[], currentSystemId: string | undefined): RouteHop[] {
	const at =
		currentSystemId === undefined ? -1 : route.map(hopSystemId).lastIndexOf(currentSystemId);
	return route.slice(at + 1);
}

/** Fuel a caller-supplied route costs. The game charges 1 for a wormhole, whatever the ship. */
export function hopsFuel(hops: RouteHop[], fuelPerJump: number): number {
	return hops.reduce((sum, hop) => sum + (typeof hop === "string" ? fuelPerJump : 1), 0);
}

export interface LegCost {
	/** Fuel the leg needs. */
	fuel: number;
	/** What one ordinary jump costs this ship. */
	fuelPerJump: number;
}

/**
 * Fuel the next leg would cost, by the route the ship would really fly: the
 * loop's own `routes` entry for the system if there is one, else the game's.
 */
export async function legFuelCost(
	ctx: LibGoalContext,
	destination: { systemId: string; poiId: string },
): Promise<LegCost> {
	const response = await ctx.account.commands.spacemolt.find_route({ id: destination.poiId });
	const route = response.structuredContent;
	const fuelPerJump = route?.fuel_per_jump ?? 0;
	const fuel = suppliedRouteFuel(
		ctx,
		destination.systemId,
		ctx.state.location?.system_id,
		fuelPerJump,
	);
	return { fuel: fuel ?? route?.estimated_fuel ?? 0, fuelPerJump };
}

/** Fuel the caller's route to a system costs from `fromSystemId`, or undefined when there is none. */
export function suppliedRouteFuel(
	ctx: LibGoalContext,
	toSystemId: string,
	fromSystemId: string | undefined,
	fuelPerJump: number,
): number | undefined {
	const supplied = ctx.routeFor?.(toSystemId);
	if (supplied === undefined || supplied.length === 0) return undefined;
	if (fromSystemId === toSystemId) return 0;
	return hopsFuel(hopsFrom(supplied, fromSystemId), fuelPerJump);
}
