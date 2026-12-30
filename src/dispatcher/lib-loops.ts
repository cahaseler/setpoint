import type { GameState } from "@spacemolt/lib";
import type { StoredGameState } from "../state/store.js";
import { runAbortable } from "../util/aborted-work.js";
import { errorMessage } from "../util/errors.js";
import { createLogger } from "../util/logger.js";
import type { GoalResult, IterationResult, LoopOptions, LoopResult } from "./goals.js";
import type { LibGoal, LibGoalContext } from "./lib-goal-context.js";
import { makeLibGoalContext } from "./lib-goal-context.js";
import { waitForLocation } from "./wait-for-location.js";

const log = createLogger("loop");

const DEFAULT_MAX_CONSECUTIVE_FAILURES = 10;
const DEFAULT_RETRY_DELAY_MS = 30_000;
const MAX_STORED_ITERATIONS = 100;

/** Factory that produces a fresh lib-backed Goal given current state. */
export type LibGoalFactory = (state: Readonly<GameState>) => LibGoal;

// abortableDelay and pushIteration are copied verbatim from loops.ts. That file
// is coupled to the old GoalContext types and cannot be imported without pulling
// them in; this is intentional additive duplication, deduped at cutover when the
// old loops.ts is deleted.
function pushIteration(iterations: IterationResult[], entry: IterationResult): void {
	iterations.push(entry);
	if (iterations.length > MAX_STORED_ITERATIONS) {
		iterations.shift();
	}
}

export function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise<void>((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
	});
}

/**
 * Whether the ship is between systems or POIs, where its position is unknown.
 * State with no location section at all hasn't been seeded, which waiting
 * would not fix.
 */
function isMidTransit(state: Readonly<GameState>): boolean {
	const location = state.location;
	return location !== undefined && (location.in_transit === true || !location.system_id);
}

/**
 * Refresh state before retrying a failed iteration. Non-forced: returns the
 * push-fed cache for free. Falls back to the existing state if refresh throws.
 */
async function refreshBeforeRetry(
	ctx: LibGoalContext,
	fallback: Readonly<GameState>,
): Promise<Readonly<GameState>> {
	try {
		return await ctx.refreshState();
	} catch (err) {
		log.warn(
			`[${fallback.player?.id ?? "?"}] Failed to refresh state before retry: ${errorMessage(err)}`,
		);
		return fallback;
	}
}

/**
 * Run a lib-backed goal in a loop, producing a fresh goal from the factory each
 * iteration. Mirrors runLoop's success/failure/retry/abort semantics over
 * LibGoalContext.
 *
 * Unlike the REST runLoop, this engine never sees a RateLimitError: the lib
 * absorbs `rate_limited` beneath the command layer (Account.withRateLimitRetry),
 * honoring the server's retry-after there. A thrown error here is always a
 * normal failure paced by retryDelayMs.
 */
export async function runLibLoop(
	factory: LibGoalFactory,
	ctx: LibGoalContext,
	options: LoopOptions = {},
): Promise<LoopResult> {
	// Included on every log line below — otherwise a [loop]-tagged failure can't be
	// traced back to the account that produced it (multiple accounts' loops interleave
	// in the daemon's log, all under the same "loop" component tag).
	const playerId = ctx.state.player?.id ?? "?";
	const iterations: IterationResult[] = [];
	let totalTicks = 0;
	// Refresh (free) before the first iteration so the loop starts with current data.
	let currentState = await refreshBeforeRetry(ctx, ctx.state);
	// A loop resumed after a restart or handover can find its ship still
	// mid-jump: stopping the previous daemon cut the loop's leg short, but the
	// jump carries on server-side. Position-dependent commands fail until it
	// lands ("You are not in a system"), so wait for it rather than spending an
	// iteration and a retry delay on that failure.
	if (isMidTransit(currentState) && !options.signal?.aborted) {
		log.info(
			`[${playerId}] Ship is mid-transit — waiting for it to arrive before the first iteration`,
		);
		const signal = options.signal ?? ctx.signal;
		const waitCtx = makeLibGoalContext(() => ctx.account, signal, { routeFor: ctx.routeFor });
		try {
			currentState = await waitForLocation(waitCtx, (s) => !isMidTransit(s), options.arrivalWait);
		} catch (err) {
			// One failed read must not end the loop: the first iteration starts
			// anyway, with the usual retries if the ship really is still flying.
			log.warn(`[${playerId}] Could not confirm the ship's arrival: ${errorMessage(err)}`);
		}
	}
	const maxIterations = (): number =>
		(typeof options.maxIterations === "function"
			? options.maxIterations()
			: options.maxIterations) ?? Number.POSITIVE_INFINITY;
	const maxConsecutiveFailures = options.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
	const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

	let consecutiveFailures = 0;
	let i = 0;

	while (i < maxIterations()) {
		if (options.signal?.aborted) {
			log.info(`[${playerId}] Loop cancelled after ${i} iteration(s)`);
			return {
				success: true,
				message: `Loop cancelled after ${i} iteration(s)`,
				alreadySatisfied: false,
				ticksUsed: totalTicks,
				iterations,
				iterationCount: i,
			};
		}

		// shouldContinue takes StoredGameState in the shared LoopOptions type. The lib
		// GameState is structurally identical (same V2GameState sections); Phase 4
		// unifies the state type. The cast is safe.
		if (
			options.shouldContinue &&
			!options.shouldContinue(i, currentState as unknown as StoredGameState)
		) {
			log.info(`[${playerId}] Loop stopped by shouldContinue after ${i} iteration(s)`);
			return {
				success: true,
				message: `Loop stopped after ${i} iteration(s)`,
				alreadySatisfied: false,
				ticksUsed: totalTicks,
				iterations,
				iterationCount: i,
			};
		}

		const goal = factory(currentState);
		log.info(`[${playerId}] Loop iteration ${i + 1}: running ${goal.name}`);

		let result: GoalResult;
		try {
			// Resolver, not `ctx.account` — an iteration outlives a reconnect far
			// more often than a single step does, and pinning the instance here
			// leaves the rest of the iteration talking to a dead socket.
			const iterationCtx = makeLibGoalContext(() => ctx.account, options.signal ?? ctx.signal, {
				routeFor: ctx.routeFor,
			});
			result = await runAbortable(iterationCtx.signal, () => goal.execute(iterationCtx));
		} catch (err) {
			if (options.signal?.aborted) {
				log.info(`[${playerId}] Loop cancelled during iteration ${i + 1}`);
				return {
					success: true,
					message: `Loop cancelled after ${i} iteration(s)`,
					alreadySatisfied: false,
					ticksUsed: totalTicks,
					iterations,
					iterationCount: i,
				};
			}
			consecutiveFailures++;
			// Report the throw as a failed iteration too. Without this the only
			// failures a status consumer ever sees are the ones a goal returns;
			// a loop dying on exceptions leaves lastStep unset and reads exactly
			// like one still working through its first cycle.
			options.onIterationComplete?.(i + 1, {
				success: false,
				message: `Iteration ${i + 1} threw: ${errorMessage(err)}`,
				alreadySatisfied: false,
				ticksUsed: 0,
			});
			log.warn(
				`[${playerId}] Loop iteration ${i + 1} threw exception (failure ${consecutiveFailures}/${maxConsecutiveFailures}): ${errorMessage(err)}`,
			);

			if (consecutiveFailures >= maxConsecutiveFailures) {
				const msg = errorMessage(err);
				return {
					success: false,
					message: `Loop stopped after ${maxConsecutiveFailures} consecutive failure(s). Last error: ${msg}`,
					alreadySatisfied: false,
					ticksUsed: totalTicks,
					iterations,
					iterationCount: i,
				};
			}

			log.info(`[${playerId}] Retrying iteration ${i + 1} in ${retryDelayMs}ms...`);
			await abortableDelay(retryDelayMs, options.signal);
			currentState = await refreshBeforeRetry(ctx, currentState);
			continue;
		}

		if (!result.success) {
			totalTicks += result.ticksUsed;
			options.onIterationComplete?.(i + 1, result);

			if (options.signal?.aborted) {
				log.info(`[${playerId}] Loop cancelled during iteration ${i + 1}`);
				return {
					success: true,
					message: `Loop cancelled after ${i} iteration(s)`,
					alreadySatisfied: false,
					ticksUsed: totalTicks,
					iterations,
					iterationCount: i,
				};
			}

			if (options.ignoreFailure?.(result)) {
				log.info(
					`[${playerId}] Loop iteration ${i + 1} will retry (not counted as failure): ${result.message}`,
				);
				log.info(`[${playerId}] Retrying iteration ${i + 1} in ${retryDelayMs}ms...`);
				await abortableDelay(retryDelayMs, options.signal);
				currentState = await refreshBeforeRetry(ctx, currentState);
				continue;
			}

			consecutiveFailures++;
			log.warn(
				`[${playerId}] Loop failed on iteration ${i + 1} (failure ${consecutiveFailures}/${maxConsecutiveFailures}): ${result.message}`,
			);

			if (consecutiveFailures >= maxConsecutiveFailures) {
				pushIteration(iterations, { iteration: i, result });
				return {
					success: false,
					message: `Loop stopped after ${maxConsecutiveFailures} consecutive failure(s). Last: ${result.message}`,
					alreadySatisfied: false,
					ticksUsed: totalTicks,
					iterations,
					iterationCount: i,
				};
			}

			log.info(`[${playerId}] Retrying iteration ${i + 1} in ${retryDelayMs}ms...`);
			await abortableDelay(retryDelayMs, options.signal);
			currentState = await refreshBeforeRetry(ctx, currentState);
			continue;
		}

		consecutiveFailures = 0;
		pushIteration(iterations, { iteration: i, result });
		totalTicks += result.ticksUsed;
		options.onIterationComplete?.(i + 1, result);
		log.info(`[${playerId}] Loop iteration ${i + 1} complete: ${result.ticksUsed} tick(s)`);

		currentState = await refreshBeforeRetry(ctx, currentState);
		i++;
	}

	log.info(`[${playerId}] Loop completed ${i} iteration(s), ${totalTicks} total tick(s)`);
	return {
		success: true,
		message: `Loop completed ${i} iteration(s) (${totalTicks} tick(s))`,
		alreadySatisfied: false,
		ticksUsed: totalTicks,
		iterations,
		iterationCount: i,
	};
}

/**
 * Fetch something a loop needs before its first iteration, retrying errors on
 * the loop's own budget: a loop that gives up here is over, and forgets its
 * saved config, for what may have been one bad moment. Returns undefined if
 * the loop is stopped meanwhile, and throws the last error once out of tries.
 */
export async function fetchBeforeLoop<T>(
	what: string,
	fetch: () => Promise<T>,
	options: LoopOptions = {},
): Promise<T | undefined> {
	const attempts = options.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
	const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
	for (let attempt = 1; !options.signal?.aborted; attempt++) {
		try {
			return await fetch();
		} catch (err) {
			if (attempt >= attempts) throw err;
			log.warn(
				`Could not fetch ${what} (attempt ${attempt}/${attempts}), retrying in ${retryDelayMs}ms: ${errorMessage(err)}`,
			);
			await abortableDelay(retryDelayMs, options.signal);
		}
	}
	return undefined;
}

/** The result of a loop stopped before its first iteration. */
export function cancelledBeforeStart(): LoopResult {
	return {
		success: true,
		message: "Loop cancelled after 0 iteration(s)",
		alreadySatisfied: false,
		ticksUsed: 0,
		iterations: [],
		iterationCount: 0,
	};
}
