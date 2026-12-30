import type { StoredGameState } from "../../state/store.js";
import { createLogger } from "../../util/logger.js";
import type { LoopOptions, LoopResult } from "../goals.js";
import { LibPrepareAtStation } from "../lib-compounds/prepare-at-station.js";
import { LibTransferStorageToFaction } from "../lib-compounds/transfer-storage-to-faction.js";
import type { LibGoal, LibGoalContext } from "../lib-goal-context.js";
import { type LibGoalFactory, runLibLoop } from "../lib-loops.js";
import { runLibSequence } from "../lib-sequence.js";

const log = createLogger("loop:storage-transfer");

/** Options for the storage transfer loop. */
export interface StorageTransferLoopOptions {
	/** System containing the station with storage access. */
	systemId: string;
	/** POI ID of the station. */
	stationPoiId: string;
	/** Base ID to dock at. */
	baseId: string;
	/** Whether to refuel after docking. Defaults to true. */
	refuel?: boolean;
	/** Skip transferring credits to faction storage. Default: false. */
	excludeCredits?: boolean;
	/** Loop control options (signal, maxIterations, shouldContinue). */
	loopOptions?: LoopOptions;
}

/**
 * Run a storage transfer loop: dock at station → transfer personal storage to faction → repeat.
 *
 * Each iteration is a sequence goal containing:
 * 1. LibPrepareAtStation — navigate, dock, optionally refuel, optionally repair
 * 2. LibTransferStorageToFaction — view personal storage, deposit all items/credits to faction
 *
 * Uses cashSource="faction" so the ship can withdraw credits from faction
 * storage to fund refueling, rather than failing when the player is broke.
 *
 * The loop terminates when LibTransferStorageToFaction returns alreadySatisfied
 * (personal storage is empty or all at cap), or when stopped/cancelled. The
 * wallet is emptied into the treasury only until one pass has succeeded:
 * docking tops it up from that same treasury, so moving the credits back every
 * pass would never finish.
 */
export function runStorageTransferLoop(
	options: StorageTransferLoopOptions,
	ctx: LibGoalContext,
): Promise<LoopResult> {
	log.info(`Starting storage transfer loop: station=${options.baseId}`);

	let creditsMoved = false;
	let nothingLeft = false;

	const factory: LibGoalFactory = (): LibGoal => ({
		name: "storage-transfer-iteration",
		execute: (stepCtx) =>
			runLibSequence(
				[
					new LibPrepareAtStation({
						systemId: options.systemId,
						poiId: options.stationPoiId,
						baseId: options.baseId,
						...(options.refuel !== undefined ? { refuel: options.refuel } : {}),
						cashSource: "faction",
					}),
					{
						name: "transfer-storage-to-faction",
						execute: async (transferCtx) => {
							const result = await new LibTransferStorageToFaction({
								excludeCredits: creditsMoved || options.excludeCredits === true,
							}).execute(transferCtx);
							if (result.success) {
								creditsMoved = true;
								nothingLeft = result.alreadySatisfied;
							}
							return result;
						},
					},
				],
				stepCtx,
			),
	});

	const shouldContinue = (_iteration: number, _state: StoredGameState): boolean => !nothingLeft;

	return runLibLoop(factory, ctx, {
		...options.loopOptions,
		shouldContinue: options.loopOptions?.shouldContinue ?? shouldContinue,
	});
}
