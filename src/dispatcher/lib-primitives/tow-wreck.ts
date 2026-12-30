import { SpacemoltError } from "@spacemolt/lib";
import { createLogger } from "../../util/logger.js";
import type { GoalResult } from "../goals.js";
import { alreadySatisfied, failed, succeeded } from "../goals.js";
import type { LibGoal, LibGoalContext } from "../lib-goal-context.js";

const log = createLogger("goal:tow-wreck");

/** Permanent-precondition prefix the tow-salvage loop watches for to stop instead of retrying. */
export const PERMANENT_PREFIX = "PERMANENT:";

/** Tow a wreck by id. Requires a tow-rig utility module fitted. */
export class LibTowWreck implements LibGoal {
	readonly name = "tow-wreck";
	private readonly wreckId: string;

	constructor(wreckId: string) {
		this.wreckId = wreckId;
	}

	async execute(ctx: LibGoalContext): Promise<GoalResult> {
		const towing = ctx.state.player?.towing_wreck_id;
		if (towing === this.wreckId) return alreadySatisfied(`Already towing ${this.wreckId}`);
		if (towing) return failed(`Cannot tow ${this.wreckId}: already towing ${towing}`, 0);

		log.info(`Towing wreck ${this.wreckId}`);
		try {
			await ctx.account.commands.spacemolt_salvage.tow({ id: this.wreckId });
			return succeeded(`Towing wreck ${this.wreckId}`, 1);
		} catch (err) {
			if (err instanceof SpacemoltError) {
				if (/already.*tow|tow.*already/i.test(err.message)) {
					// The game doesn't say which wreck: it may be another one entirely.
					const actual = (await ctx.refreshState({ force: true })).player?.towing_wreck_id;
					return actual === this.wreckId
						? alreadySatisfied(`Already towing ${this.wreckId}`)
						: failed(`Cannot tow ${this.wreckId}: already towing ${actual ?? "another wreck"}`, 0);
				}
				if (/tow.?rig|no_tow_rig/i.test(`${err.code} ${err.message}`)) {
					return failed(
						`${PERMANENT_PREFIX} cannot tow — no tow-rig module fitted (${err.message})`,
						0,
					);
				}
			}
			throw err;
		}
	}
}
