import type { Database } from "bun:sqlite";
import type {
	CombatEnvelope,
	ObservationUpdateEnvelope,
	PirateRadioEnvelope,
} from "@setpoint/protocol";
import type { SpacemoltClient } from "@spacemolt/lib";
import type { LibAccountManager } from "../accounts/lib-manager.js";
import type { CombatHeartbeatStore } from "../combat/combat-heartbeat.js";
import type { CombatModeStore } from "../combat/combat-mode-store.js";

import type { GameCallGate } from "../accounts/game-call-gate.js";
import type { HazardModeStore } from "../combat/hazard-mode-store.js";
import type { Lifecycle } from "../lifecycle/lifecycle.js";
import type { BattleFeed } from "../state/battle-feed.js";
import type { CraftingEventsStore } from "../state/crafting-events-store.js";
import type { EventBuffer } from "../state/event-buffer.js";
import type { MarketSubscriptionKeeper } from "../state/market-subscription.js";
import type { ObservationSubscriptionKeeper } from "../state/observation-subscription.js";
import type { StateStore } from "../state/store.js";
import { errorMessage } from "../util/errors.js";
import { createLogger } from "../util/logger.js";
import type { ExecutingGoalEntry } from "./account-release.js";
import { EventStreams } from "./event-stream.js";
import {
	type HandlerContext,
	handleAbortAccount,
	handleAbortJob,
	handleAddAccount,
	handleBatchGoal,
	handleBatchGoalAsync,
	handleBattleFeedEvents,
	handleBattleLogEvents,
	handleCombatEvents,
	handleCombatHeartbeat,
	handleCraftingEvents,
	handleDashboardData,
	handleDeleteAccount,
	handleEnsureFleet,
	handleEnsureFleetAsync,
	handleExecuteGoal,
	handleExecuteGoalAsync,
	handleFleetMove,
	handleFleetMoveAsync,
	handleGetAccount,
	handleGetCombatMode,
	handleGetHazardMode,
	handleGetJob,
	handleGetLogLevel,
	handleGetLoop,
	handleGetMarket,
	handleGetObservation,
	handleGetState,
	handleGetStateSection,
	handleGetSystem,
	handleHandoverRequest,
	handleHealth,
	handleListAccounts,
	handleMarketEvents,
	handleObservationEvents,
	handlePatchLoop,
	handlePirateRadioEvents,
	handleRawAction,
	handleRefreshState,
	handleRegisterAccount,
	handleRestartNotice,
	handleSetCombatMode,
	handleSetHazardMode,
	handleSetLogLevel,
	handleStartLoop,
	handleStopLoop,
} from "./handlers.js";
import { type RouteHandler, errorResponse } from "./http.js";
import { InFlightRequests } from "./in-flight.js";
import { JobManager } from "./job-manager.js";
import { LoopManager } from "./loop-manager.js";

const log = createLogger("server");

/**
 * Resolve the network interface the HTTP server binds to.
 *
 * Defaults to loopback (127.0.0.1): the daemon has no authentication, so it
 * must not be reachable from the network. Set SM_HOST to bind a different
 * interface (e.g. 0.0.0.0) only on a trusted, isolated host.
 */
export function resolveBindHost(env: Record<string, string | undefined> = process.env): string {
	return env["SM_HOST"] ?? "127.0.0.1";
}

/**
 * Whether a request can legitimately block — either on a tick-based game
 * mutation for longer than Bun's 255s idleTimeout cap, or as a long-lived SSE
 * stream meant to stay open indefinitely — and so needs that cap disabled
 * entirely via `server.timeout(req, 0)`. Mirrors the CLI's own
 * `GAME_API_TIMEOUT_MS=0` treatment of the mutation routes (sync goal, raw,
 * accounts register, accounts remove, abort) in `src/cli/commands.ts`.
 */
export function isUnboundedRequest(req: Request): boolean {
	const { pathname } = new URL(req.url);
	if (req.method === "GET") {
		return /\/(crafting|combat|pirate-radio|battle-log|observation|market|battles)\/events$/.test(
			pathname,
		);
	}
	if (req.method === "POST") {
		return (
			/\/goal$/.test(pathname) ||
			/\/raw$/.test(pathname) ||
			pathname === "/accounts/register" ||
			/\/loop$/.test(pathname) ||
			// Fleet operations and batch goals block on real game work for as long
			// as it takes: fleet-move waits up to the full location budget PER
			// member, and a batch runs a goal across dozens of accounts. Without
			// this, Bun's 255s server idle timeout drops the caller while the work
			// carries on server-side.
			pathname === "/goals/batch" ||
			/\/fleet$/.test(pathname) ||
			/\/fleet\/move$/.test(pathname)
		);
	}
	if (req.method === "DELETE") {
		return /^\/accounts\/[^/]+$/.test(pathname) || /\/abort$/.test(pathname);
	}
	return false;
}

export interface ServerOptions {
	port?: number;
	manager: LibAccountManager;
	store: StateStore;
	db: Database;
	client: SpacemoltClient;
	configDir: string;
	craftingEventsStore: CraftingEventsStore;
	combatEventsStore: EventBuffer<CombatEnvelope>;
	pirateRadioStore: EventBuffer<PirateRadioEnvelope>;
	observationEventsStore: EventBuffer<ObservationUpdateEnvelope>;
	observationSubscriptions: ObservationSubscriptionKeeper;
	/** Serialized `MarketUpdateEnvelope` JSON, one string per push. */
	marketEventsStore: EventBuffer<string>;
	marketSubscriptions: MarketSubscriptionKeeper;
	battleFeed: BattleFeed;
	gameCallGate: GameCallGate;
	hazardModeStore: HazardModeStore;
	lifecycle: Lifecycle;
	combatModeStore: CombatModeStore;
	combatHeartbeats?: CombatHeartbeatStore | undefined;
	/** Whether an account is mid-battle. Late-bound: the combat reactor is built after the server. */
	isInCombat?: ((playerId: string) => boolean) | undefined;
	/**
	 * Shared with the caller (rather than constructed privately here) so
	 * combat detection — wired into `LibAccountManager` before `startServer()`
	 * runs — can force-release an account's in-progress work through the same
	 * bookkeeping this server's own force-abort route uses. Defaults to a
	 * fresh `Map`/`Set` for callers (tests) that don't need to share them.
	 */
	executingGoals?: Map<string, ExecutingGoalEntry>;
	claimedAccounts?: Set<string>;
}

export interface DispatcherServer {
	port: number;
	loopManager: LoopManager;
	jobManager: JobManager;
	stop(): Promise<void>;
}

export const SHUTDOWN_GRACE_MS = 10_000;

/**
 * How long a handover waits, port closed, for the last responses to go out.
 * Whatever takes longer has already had its grace period with the port open.
 */
export const HANDOVER_CLOSE_MS = 250;

/** Work setpoint starts by itself, which no successor picks up again. */
const UNRESUMED_WORK: ReadonlySet<string> = new Set(["hazard-retreat", "combat-recovery"]);

/**
 * Wait for `work` up to `ms`, then stop waiting regardless. Returns whether
 * the deadline was hit before `work` settled. `work` itself is never
 * cancelled — this only bounds how long the caller waits for it.
 */
async function waitUpTo(ms: number, work: Promise<unknown>): Promise<boolean> {
	let timedOut = false;
	const timeout = new Promise<void>((resolve) => {
		setTimeout(() => {
			timedOut = true;
			resolve();
		}, ms);
	});
	await Promise.race([work, timeout]);
	return timedOut;
}

/**
 * Give in-flight requests a grace period to finish normally before giving up
 * on waiting. `server.stop()`'s default graceful drain waits for every open
 * connection to close on its own — but a long-lived SSE stream
 * (`GET /accounts/:playerId/crafting/events`) never finishes by itself, so an
 * unbounded graceful drain would hang shutdown indefinitely as long as any
 * client keeps one open.
 *
 * Does NOT fall back to `server.stop(true)` on timeout — verified live that
 * calling it while an earlier unresolved `server.stop()` call is still
 * pending never resolves either (a Bun quirk, not documented). Instead this
 * just stops waiting and returns; the caller (`index.ts`'s shutdown handler)
 * calls `process.exit()` shortly after, which tears down any still-open
 * sockets at the OS level regardless of Bun's internal state.
 */
export async function stopServerWithGracePeriod(
	server: { stop(closeActiveConnections?: boolean): Promise<void> },
	graceMs: number,
): Promise<void> {
	const timedOut = await waitUpTo(graceMs, server.stop());
	if (timedOut) {
		log.warn(
			`Shutdown grace period (${graceMs}ms) elapsed with connections still open — proceeding without waiting further`,
		);
	}
}

/**
 * Stop loops, then drain HTTP — each phase bounded independently by
 * `graceMs` (worst case `~2 * graceMs`, not unbounded). `abortLoop()` only
 * flips the abort signal; a loop mid-mutation (e.g. mid-transit — per
 * CLAUDE.md, an awaited travel/jump doesn't resolve until arrival, which can
 * be minutes) only notices it once that mutation settles, so
 * `loopManager.stopAll()` needs the same bound as the HTTP drain — otherwise
 * one slow-to-abort loop stalls shutdown indefinitely and the HTTP grace
 * period never even gets a chance to run.
 *
 * `server.stop()` closes the port at once and then waits for the requests in
 * flight, so a handover passes `inFlight` to wait for them first, with the port
 * still open: reads keep being answered, and mutations get the handover 503
 * instead of a refused connection. That only works because a draining daemon
 * accepts no new mutations; otherwise the wait might never see none in flight.
 */
export async function stopGracefully(
	loopManager: { stopAll(): Promise<void> },
	server: { stop(closeActiveConnections?: boolean): Promise<void> },
	graceMs: number,
	inFlight?: InFlightRequests,
): Promise<void> {
	const loopsTimedOut = await waitUpTo(graceMs, loopManager.stopAll());
	if (loopsTimedOut) {
		log.warn(
			`Shutdown grace period (${graceMs}ms) elapsed with loop(s) still running — proceeding without waiting further`,
		);
	}
	if (inFlight === undefined) {
		await stopServerWithGracePeriod(server, graceMs);
		return;
	}
	if (await waitUpTo(graceMs, inFlight.settled())) {
		const labels = inFlight.labels();
		log.warn(
			`Shutdown grace period (${graceMs}ms) elapsed with ${labels.length} request(s) still waiting on the game — dropping them: ${labels.join(", ")}`,
		);
	}
	await stopServerWithGracePeriod(server, HANDOVER_CLOSE_MS);
}

/** Routes that start, change or stop a ship's work. */
const RESUME_GATED =
	/\/(goal|goal\/async|loop|abort|fleet|fleet\/async|fleet\/move|fleet\/move\/async)$/;

/** Whether an account's work from before a handover has yet to be resumed. */
function awaitsResume(ctx: HandlerContext, idOrName: string | undefined): boolean {
	if (idOrName === undefined) return false;
	const account = ctx.manager.getByPlayerId(idOrName) ?? ctx.manager.getByUsername(idOrName);
	const playerId = account?.player?.id;
	return playerId !== undefined && ctx.lifecycle.isAwaitingResume(playerId);
}

/** The answer to a request that arrived mid-handover: nothing was done, try again shortly. */
function handoverResponse(): Response {
	return new Response(
		JSON.stringify({
			error: "setpoint is handing over to a new release; retry in a few seconds",
			code: "handover",
			retry_after: 5,
			outcome: "not_sent",
		}),
		{ status: 503, headers: { "Content-Type": "application/json", "Retry-After": "5" } },
	);
}

/** A Bun route table: path pattern → HTTP method → handler. */
type RouteTable = Record<
	string,
	Record<string, (req: Bun.BunRequest, server: Bun.Server<undefined>) => Promise<Response>>
>;

/**
 * Adapt a handler to Bun's route signature: supply the shared context, read
 * `:param` segments off `req.params` (Bun percent-decodes them), log the
 * request, and turn a thrown handler error into a 500 rather than letting it
 * reach Bun's default error page.
 *
 * Also lifts the per-request deadline for requests that can legitimately block
 * on a tick-based game mutation or hold an SSE stream open — matching the
 * CLI's own `GAME_API_TIMEOUT_MS=0` treatment of the same routes. The
 * override wins over the server-level idleTimeout. `--async` is still the
 * better way to run long work: it survives a dropped connection.
 */
function route(
	handler: RouteHandler<HandlerContext>,
	ctx: HandlerContext,
	inFlight: InFlightRequests,
): (req: Bun.BunRequest, server: Bun.Server<undefined>) => Promise<Response> {
	return async (req: Bun.BunRequest, server: Bun.Server<undefined>): Promise<Response> => {
		if (isUnboundedRequest(req)) {
			server.timeout(req, 0);
		}
		const { pathname } = new URL(req.url);
		log.info(`${req.method} ${pathname}`);
		// Handing over to a successor: nothing new may start on a ship it is about
		// to take over. The cutover takes seconds, so callers simply retry.
		if (ctx.lifecycle.refusesRequest(req.method, pathname)) return handoverResponse();
		if (req.method !== "GET" && RESUME_GATED.test(pathname)) {
			const target = req.params as Record<string, string>;
			if (awaitsResume(ctx, target["playerId"])) return handoverResponse();
		}
		try {
			const run = async () => handler(req, req.params as Record<string, string>, ctx);
			if (req.method === "GET") return await run();
			return await inFlight.track(`${req.method} ${pathname}`, run);
		} catch (err) {
			log.error(`Handler error: ${errorMessage(err)}`);
			return errorResponse("Internal server error", 500);
		}
	};
}

/**
 * The daemon's full route table, in Bun's `routes` shape.
 *
 * Bun matches by specificity rather than declaration order, so a static
 * segment always beats a `:param` one (`/accounts/register` wins over
 * `/accounts/:playerId`) regardless of where each appears here. Anything
 * unmatched falls through to `Bun.serve`'s `fetch`, which 404s.
 *
 * Exported so tests can serve the real table instead of re-declaring paths —
 * a route registered here at the wrong path is then a test failure, not a
 * silent 404 in production.
 */
export function buildRoutes(
	ctx: HandlerContext,
	inFlight: InFlightRequests = new InFlightRequests(),
): RouteTable {
	const r = (handler: RouteHandler<HandlerContext>) => route(handler, ctx, inFlight);
	return {
		"/dashboard/data": { GET: r(handleDashboardData) },
		"/health": { GET: r(handleHealth) },
		"/lifecycle/restart-notice": { POST: r(handleRestartNotice) },
		"/lifecycle/handover": { POST: r(handleHandoverRequest) },

		// Accounts
		"/accounts": { GET: r(handleListAccounts), POST: r(handleAddAccount) },
		"/accounts/register": { POST: r(handleRegisterAccount) },
		"/accounts/:playerId": { GET: r(handleGetAccount), DELETE: r(handleDeleteAccount) },

		// State
		"/accounts/:playerId/state": { GET: r(handleGetState) },
		"/accounts/:playerId/state/refresh": { POST: r(handleRefreshState) },
		"/accounts/:playerId/state/:section": { GET: r(handleGetStateSection) },

		// Goals & Raw
		"/accounts/:playerId/goal": { POST: r(handleExecuteGoal) },
		"/accounts/:playerId/goal/async": { POST: r(handleExecuteGoalAsync) },
		"/accounts/:playerId/raw": { POST: r(handleRawAction) },
		"/accounts/:playerId/abort": { DELETE: r(handleAbortAccount) },

		// Jobs
		"/jobs/:jobId": { GET: r(handleGetJob), DELETE: r(handleAbortJob) },

		// Loops
		"/accounts/:playerId/loop": {
			GET: r(handleGetLoop),
			POST: r(handleStartLoop),
			PATCH: r(handlePatchLoop),
			DELETE: r(handleStopLoop),
		},

		"/accounts/:playerId/fleet": { POST: r(handleEnsureFleet) },
		"/accounts/:playerId/fleet/async": { POST: r(handleEnsureFleetAsync) },
		"/accounts/:playerId/fleet/move": { POST: r(handleFleetMove) },
		"/accounts/:playerId/fleet/move/async": { POST: r(handleFleetMoveAsync) },
		"/accounts/:playerId/combat-heartbeat": { POST: r(handleCombatHeartbeat) },
		"/accounts/:playerId/battle-log/events": { GET: r(handleBattleLogEvents) },
		"/goals/batch": { POST: r(handleBatchGoal) },
		"/goals/batch/async": { POST: r(handleBatchGoalAsync) },

		"/accounts/:playerId/combat-mode": {
			GET: r(handleGetCombatMode),
			PATCH: r(handleSetCombatMode),
		},
		"/accounts/:playerId/hazard-mode": {
			GET: r(handleGetHazardMode),
			PATCH: r(handleSetHazardMode),
		},

		// Config
		"/log-level": { GET: r(handleGetLogLevel), POST: r(handleSetLogLevel) },

		// System data (routed through a specific account)
		"/accounts/:playerId/system": { GET: r(handleGetSystem) },
		"/accounts/:playerId/system/:systemId": { GET: r(handleGetSystem) },

		// Market / Observation (live subscription reads — subscribe first via the
		// raw passthrough: spacemolt_market.subscribe_market / spacemolt.subscribe_observation)
		"/accounts/:playerId/market/:baseId": { GET: r(handleGetMarket) },
		"/accounts/:playerId/observation": { GET: r(handleGetObservation) },

		// Crafting progress (SSE) — no subscribe-first step; the server pushes
		// crafting_update automatically whenever the account has jobs in progress.
		"/accounts/:playerId/crafting/events": { GET: r(handleCraftingEvents) },

		// Combat events (SSE) — no subscribe-first step; battle_*/player_died/
		// player_kill notifications push automatically. See state/event-buffer.ts.
		"/accounts/:playerId/combat/events": { GET: r(handleCombatEvents) },
		// Also push-only with no subscribe step: the server sends pirate_radio
		// to any account in range to intercept a transmission.
		"/accounts/:playerId/pirate-radio/events": { GET: r(handlePirateRadioEvents) },
		// Observation change feed (SSE) — the one push stream here that DOES need
		// a subscription; opening it establishes and maintains the watch, so
		// callers still have no subscribe-first step to remember.
		"/accounts/:playerId/observation/events": { GET: r(handleObservationEvents) },
		// Market change feed (SSE) — subscribes whenever the account is docked and
		// re-subscribes on each dock, since the server drops it on every undock.
		"/accounts/:playerId/market/events": { GET: r(handleMarketEvents) },
		// Battle feed (SSE) — every battle of the whole fleet and its factions.
		// Not under an account: one subscription covers them all.
		"/battles/events": { GET: r(handleBattleFeedEvents) },
	};
}

/**
 * Start the dispatcher HTTP API server.
 *
 * Returns a handle with the port and a stop() function for graceful shutdown.
 */
export function startServer(options: ServerOptions): DispatcherServer {
	const port = options.port ?? 7580;
	const host = resolveBindHost();
	const loopManager = new LoopManager();
	loopManager.setConfigDir(options.configDir);
	const eventStreams = new EventStreams();
	const inFlight = new InFlightRequests();
	const executingGoals = options.executingGoals ?? new Map<string, ExecutingGoalEntry>();

	// The job manager is filled in once the port is bound, below. No request
	// can arrive in between: nothing here yields.
	const ctx = {
		manager: options.manager,
		store: options.store,
		loopManager,
		client: options.client,
		configDir: options.configDir,
		startedAt: new Date().toISOString(),
		executingGoals,
		claimedAccounts: options.claimedAccounts ?? new Set(),
		craftingEventsStore: options.craftingEventsStore,
		combatEventsStore: options.combatEventsStore,
		pirateRadioStore: options.pirateRadioStore,
		observationEventsStore: options.observationEventsStore,
		observationSubscriptions: options.observationSubscriptions,
		marketEventsStore: options.marketEventsStore,
		marketSubscriptions: options.marketSubscriptions,
		battleFeed: options.battleFeed,
		gameCallGate: options.gameCallGate,
		hazardModeStore: options.hazardModeStore,
		lifecycle: options.lifecycle,
		eventStreams,
		combatModeStore: options.combatModeStore,
		combatHeartbeats: options.combatHeartbeats,
		isInCombat: options.isInCombat,
	} as HandlerContext;

	const server = Bun.serve({
		hostname: host,
		port,
		// Increase idle timeout from Bun's default 10s — sync goals, raw mutations
		// (craft batches, navigation, etc.), account registration, and account
		// removal can all take many minutes, and the default kills the
		// connection, terminating smctl with SIGTERM (exit 143).
		// 255 is the max allowed value (4.25 minutes).
		//
		// The routes that can take longer lift it with server.timeout(req, 0).
		idleTimeout: 255,
		routes: buildRoutes(ctx, inFlight),
		fetch: () => errorResponse("Not found", 404),
	});

	// Only now that this process owns the port: building the job manager
	// rewrites every job another daemon has running, so a second daemon that
	// cannot bind must fail before it gets here.
	const jobManager = new JobManager(options.db);
	ctx.jobManager = jobManager;

	const actualPort = server.port ?? port;
	log.info(`Server listening on http://${host}:${actualPort}`);

	return {
		port: actualPort,
		loopManager,
		jobManager,
		stop: async () => {
			await stopGracefully(
				{
					// A hazard retreat or combat recovery is not persisted, so the
					// ship is given the chance to reach safety before the process ends.
					stopAll: () =>
						Promise.all([
							loopManager.stopAll(),
							jobManager.suspend(),
							...[...executingGoals.values()]
								.filter((entry) => UNRESUMED_WORK.has(entry.goalType))
								.map((entry) => entry.promise.catch(() => {})),
						]).then(() => {}),
				},
				{
					// Streams never end by themselves, and the port is already closed
					// to new callers while the server waits for them.
					stop: () => {
						eventStreams.closeAll();
						return server.stop();
					},
				},
				SHUTDOWN_GRACE_MS,
				options.lifecycle.phase === "draining" ? inFlight : undefined,
			);
			log.info("Server stopped");
		},
	};
}
