import { SpacemoltError } from "@spacemolt/lib";
import { createLogger } from "../../util/logger.js";
import type { GoalResult } from "../goals.js";
import { alreadySatisfied, failed, succeeded } from "../goals.js";
import type { LibGoal, LibGoalContext } from "../lib-goal-context.js";

const log = createLogger("goal:ensure-repaired");

export interface EnsureRepairedOptions {
	/**
	 * Whether a hull still short of full afterwards is a failure. Defaults to
	 * `true`. Away from a repair service the game burns one repair kit instead,
	 * which may mend only part of the damage; `prepare-at-station` passes `false`
	 * so that a loop flies on with what it got.
	 */
	requireFull?: boolean;
}

/**
 * Ensure the ship hull is fully repaired.
 *
 * Already satisfied if current hull equals max hull.
 * Prerequisites: must be docked at a station.
 */
export class LibEnsureRepaired implements LibGoal {
	readonly name = "ensure-repaired";
	private readonly requireFull: boolean;

	constructor(options: EnsureRepairedOptions = {}) {
		this.requireFull = options.requireFull ?? true;
	}

	async execute(ctx: LibGoalContext): Promise<GoalResult> {
		const currentHull = ctx.state.ship?.hull;
		const maxHull = ctx.state.ship?.max_hull;

		if (currentHull === undefined || maxHull === undefined) {
			return failed("Cannot repair: ship state unknown", 0);
		}

		if (currentHull >= maxHull) {
			return alreadySatisfied(`Hull already at ${currentHull}/${maxHull}`);
		}

		if (!ctx.state.location?.docked_at) {
			return failed("Cannot repair: must be docked at a station", 0);
		}

		const damage = maxHull - currentHull;
		log.info(`Repairing hull: ${currentHull}/${maxHull} (${damage} damage)`);
		try {
			await ctx.account.commands.spacemolt.repair();
		} catch (err) {
			if (err instanceof SpacemoltError && err.code === "hull_full") {
				return alreadySatisfied("Hull already full");
			}
			throw err;
		}

		// The repair's delta is already in the cache. A hull it doesn't show as
		// changed may only be missing from the delta, so check that one live.
		let hull = ctx.state.ship?.hull ?? currentHull;
		if (hull <= currentHull) {
			hull = (await ctx.refreshState({ force: true })).ship?.hull ?? hull;
		}
		if (hull >= maxHull) return succeeded(`Repaired ${damage} hull damage`, 1);
		const partial = `Hull only repaired to ${hull}/${maxHull} (was ${currentHull})`;
		log.warn(partial);
		return this.requireFull ? failed(partial, 1) : succeeded(partial, 1);
	}
}
