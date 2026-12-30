/**
 * Runs a goal as an async job, for a fresh submission and for a job resumed
 * after a restart alike, so both can be aborted the same way.
 */

import type { LibManagedAccount } from "../accounts/lib-types.js";
import { withAccountLogging } from "../accounts/log-subject.js";
import type { ProgressRef } from "../dispatcher/goals.js";
import { type LibGoal, makeLibGoalContext } from "../dispatcher/lib-goal-context.js";
import { runAbortable } from "../util/aborted-work.js";
import { errorMessage } from "../util/errors.js";
import { createLogger } from "../util/logger.js";
import type { JobManager } from "./job-manager.js";

const log = createLogger("goal-job");

export interface GoalJob {
	jobId: string;
	playerId: string;
	goalType: string;
	goalOptions: Record<string, unknown>;
	goal: LibGoal;
	/** Looks the account up afresh, since a job can outlive one connection. */
	resolveLive: () => LibManagedAccount;
	/**
	 * Read the account's state first if the cache is stale. Off for a resumed
	 * job: its account was read moments ago, and the game refuses a second
	 * `get_status` within a tick.
	 */
	refreshFirst: boolean;
}

/**
 * Start the job in the background and return at once. The abort controller is
 * registered before anything is awaited, so an abort, combat or a hazard
 * retreat that lands while the state is still being read stops the goal from
 * starting. Every failure, that read included, ends the job as failed.
 */
export function startGoalJob(jobManager: JobManager, job: GoalJob): void {
	const { jobId, playerId, goalType, goalOptions, goal, resolveLive } = job;
	const controller = new AbortController();
	const progress: ProgressRef = {
		goalType,
		goalOptions,
		completedSteps: [],
		remainingSteps: [],
	};

	const run = async (): Promise<void> => {
		const ctx = makeLibGoalContext(resolveLive, controller.signal);
		// Non-forced: escalates to a live refresh only if the cache is stale (idle
		// account), so a one-off goal's precondition check doesn't silently no-op
		// against externally-drifted state.
		if (job.refreshFirst) await ctx.refreshState();
		if (controller.signal.aborted) {
			log.info(`[${playerId}] Async job ${jobId} (${goalType}) aborted before it started`);
			return;
		}
		const result = await runAbortable(controller.signal, () =>
			withAccountLogging(resolveLive, () => goal.execute(ctx)),
		);
		// Refresh state after completion: many mutation responses (deposit, sell, etc.)
		// don't include V2GameState, leaving the state store stale.
		try {
			await resolveLive().refresh();
		} catch {
			// Non-critical — state may be slightly stale if this fails
		}
		jobManager.complete(jobId, result);
	};

	const promise = Promise.resolve()
		.then(run)
		.catch((err: unknown) => {
			const message = errorMessage(err);
			if (controller.signal.aborted) {
				log.info(`[${playerId}] Async job ${jobId} (${goalType}) stopped: ${message}`);
				jobManager.fail(jobId, message);
				return;
			}
			log.error(`[${playerId}] Async job ${jobId} (${goalType}) failed: ${message}`);
			jobManager.fail(jobId, message);
		});
	jobManager.registerExecution(jobId, controller, progress, promise);
}
