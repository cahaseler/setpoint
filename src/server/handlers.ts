import type {
	CombatEnvelope,
	MarketBookSnapshot,
	ObservationSnapshot,
	ObservationUpdateEnvelope,
	PirateRadioEnvelope,
} from "@setpoint/protocol";
import { type LoopType, loopPatchSchemas, loopSchemas } from "@setpoint/protocol";
import {
	ACTIONS,
	type MarketBook,
	type ObservationView,
	type SpacemoltClient,
	SpacemoltError,
} from "@spacemolt/lib";
import { rememberAccount } from "../accounts/allowlist.js";
import { loadRegistrationConfig } from "../accounts/config.js";
import type { LibAccountManager } from "../accounts/lib-manager.js";
import { type LibManagedAccount, playerId as playerIdOf } from "../accounts/lib-types.js";
import type { CombatHeartbeatStore } from "../combat/combat-heartbeat.js";
import type { CombatModeStore } from "../combat/combat-mode-store.js";
import type { ProgressRef } from "../dispatcher/goals.js";
import type { GoalResult } from "../dispatcher/goals.js";
import type { FleetOperationResult } from "../dispatcher/goals.js";
import { failed, fleetOperation } from "../dispatcher/goals.js";
import { makeLibGoalContext } from "../dispatcher/lib-goal-context.js";
import { ensureFleet } from "../fleet/ensure-fleet.js";
import type { FleetMoveOptions } from "../fleet/fleet-move.js";
import { fleetMove } from "../fleet/fleet-move.js";
import type { FleetAccessDeps } from "../fleet/server-access.js";
import { makeFleetAccess } from "../fleet/server-access.js";

import type { GameCallGate } from "../accounts/game-call-gate.js";
import { withAccountLogging } from "../accounts/log-subject.js";
import { type HazardModeStore, parseHazardSetting } from "../combat/hazard-mode-store.js";
import type { Lifecycle } from "../lifecycle/lifecycle.js";
import type { CraftingEventsStore } from "../state/crafting-events-store.js";
import type { EventBuffer } from "../state/event-buffer.js";
import type { MarketSubscriptionKeeper } from "../state/market-subscription.js";
import type { ObservationSubscriptionKeeper } from "../state/observation-subscription.js";
import { STATE_SECTION_KEYS, type StateSectionKey, type StateStore } from "../state/store.js";
import { ApiError, HttpError, errorMessage } from "../util/errors.js";
import { createLogger } from "../util/logger.js";
import { type LogLevel, getLogLevel, setLogLevel } from "../util/logger.js";
import type { ExecutingGoalEntry } from "./account-release.js";
import { forceReleaseAccount, releaseExecutingGoal } from "./account-release.js";
import { startGoalJob } from "./goal-job.js";
import {
	createGoal,
	deprecatedTypeMessage,
	formatGoalError,
	getGoalTypes,
	isZodLikeError,
} from "./goal-registry.js";
import { type RouteParams, errorResponse, jsonResponse } from "./http.js";
import type { JobManager } from "./job-manager.js";
import type {
	EnhancedMiningLoopApiOptions,
	ExplorationLoopApiOptions,
	GuardLoopApiOptions,
	HaulingLoopApiOptions,
	LoopManager,
	LoopStatus,
	MiningLoopApiOptions,
	RoamingSalvageLoopApiOptions,
	SalvageLoopApiOptions,
	StorageTransferLoopApiOptions,
	TowSalvageLoopApiOptions,
	TradingLoopApiOptions,
} from "./loop-manager.js";
import { parseLoopOptions, parseLoopPatch } from "./loop-options.js";
import { rawFailureOutcome } from "./raw-outcome.js";
import { forgetStorageViews, shareStorageView } from "./storage-view-sharing.js";

const log = createLogger("handlers");

/** Shared context available to all handlers. */
export interface HandlerContext {
	manager: LibAccountManager;
	store: StateStore;
	loopManager: LoopManager;
	jobManager: JobManager;
	client: SpacemoltClient;
	configDir: string;
	startedAt: string;
	craftingEventsStore: CraftingEventsStore;
	combatEventsStore: EventBuffer<CombatEnvelope>;
	pirateRadioStore: EventBuffer<PirateRadioEnvelope>;
	observationEventsStore: EventBuffer<ObservationUpdateEnvelope>;
	observationSubscriptions: ObservationSubscriptionKeeper;
	/** Serialized `MarketUpdateEnvelope` JSON, one string per push. */
	marketEventsStore: EventBuffer<string>;
	marketSubscriptions: MarketSubscriptionKeeper;
	gameCallGate: GameCallGate;
	hazardModeStore: HazardModeStore;
	lifecycle: Lifecycle;
	combatModeStore: CombatModeStore;
	/** Accounts with a synchronous goal currently executing. Used to prevent races. */
	executingGoals: Map<string, ExecutingGoalEntry>;
	/**
	 * Accounts synchronously claimed by a goal submission that hasn't yet
	 * reached its durable "running" record (`executingGoals`/`jobManager`).
	 * The claim must be added in the same tick as the "is anything already
	 * running" checks — otherwise two concurrent submissions for the same
	 * account can both pass those checks before either one registers,
	 * because `req.json()` and goal construction both await before this
	 * account previously got recorded as busy.
	 */
	claimedAccounts: Set<string>;
	/**
	 * Whether an account is mid-battle. Supplied by the combat reactor; combat
	 * strips an account of its loop and goals, so a fighting ship looks idle to
	 * every other busy check here.
	 */
	isInCombat?: ((playerId: string) => boolean) | undefined;
	/** Liveness signals from external combat drivers. */
	combatHeartbeats?: CombatHeartbeatStore | undefined;
}

/** Resolve an account by player_id or username (case-insensitive). */
function resolveAccount(ctx: HandlerContext, idOrName: string): LibManagedAccount | undefined {
	return ctx.manager.getByPlayerId(idOrName) ?? ctx.manager.getByUsername(idOrName);
}

/**
 * Build a resolver that re-looks-up the account by player_id on every call,
 * instead of pinning a single `Account` instance. A goal or loop can run long
 * enough for the underlying WebSocket to drop and reconnect — the lib replaces
 * the `Account` instance on reconnect, so anything holding the old instance
 * would keep sending on a permanently dead socket. Throws if the account is no
 * longer connected (e.g. a terminal disconnect), which surfaces as a clear
 * failure instead of "cannot send on a closed socket".
 */
function resolveLiveAccount(ctx: HandlerContext, playerId: string): () => LibManagedAccount {
	return () => {
		const account = ctx.manager.getByPlayerId(playerId);
		if (!account) {
			throw new Error(`Account ${playerId} is no longer connected`);
		}
		return account;
	};
}

// ── Health ──────────────────────────────────────────────────────────

export function handleHealth(_req: Request, _params: RouteParams, ctx: HandlerContext): Response {
	return jsonResponse({
		status: "ok",
		uptime: Date.now() - new Date(ctx.startedAt).getTime(),
		startedAt: ctx.startedAt,
		accounts: ctx.manager.size,
		lifecycle: ctx.lifecycle.status(),
	});
}

/**
 * `POST /lifecycle/restart-notice` — announce an upcoming restart. Body:
 * `{ "inSeconds": number, "reason": string }`. Writes a `RESTART PENDING`
 * line to `daemon.log` for the sessions that monitor it, and shows on
 * `GET /health` until the restarted daemon is ready.
 */
export async function handleRestartNotice(
	req: Request,
	_params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return errorResponse("Invalid JSON body", 400);
	}
	const { inSeconds, reason } = (body ?? {}) as Record<string, unknown>;
	if (typeof inSeconds !== "number" || !Number.isFinite(inSeconds) || inSeconds < 0) {
		return errorResponse("inSeconds must be a non-negative number", 400);
	}
	if (typeof reason !== "string" || reason.trim() === "") {
		return errorResponse("reason is required", 400);
	}
	return jsonResponse(ctx.lifecycle.announceRestart(inSeconds, reason.trim()));
}

/**
 * `POST /lifecycle/handover` — called by a successor setpoint in standby once
 * it holds every account. This process stops taking new work, stops its loops
 * and in-flight work, and exits; the successor then takes the port and
 * resumes everything. Answers 202 with this process's pid so the successor
 * can wait for it to be gone, or 409 if it is not in a state to hand over.
 */
export function handleHandoverRequest(
	_req: Request,
	_params: RouteParams,
	ctx: HandlerContext,
): Response {
	if (!ctx.lifecycle.requestHandover()) {
		return errorResponse(`Not handing over: this setpoint is ${ctx.lifecycle.phase}`, 409);
	}
	return jsonResponse({ pid: process.pid, handingOver: true }, 202);
}

// ── Accounts ────────────────────────────────────────────────────────

/**
 * Live connection state of an account setpoint manages. "connected" only
 * while its socket is up: an account the lib is reconnecting after a drop is
 * still indexed, but every game call on it waits or fails until it is back.
 */
function connectionStatus(account: LibManagedAccount): "connected" | "reconnecting" {
	return account.authenticated === false ? "reconnecting" : "connected";
}

export async function handleListAccounts(
	_req: Request,
	_params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const connected = ctx.manager.getAll().map((a) => {
		const id = playerIdOf(a);
		const state = ctx.store.getState(id);
		return {
			player_id: id,
			username: a.id ?? null,
			status: connectionStatus(a),
			credits: state?.player?.credits ?? null,
			ship: state?.ship
				? {
						hull: state.ship.hull,
						max_hull: state.ship.max_hull,
						fuel: state.ship.fuel,
						max_fuel: state.ship.max_fuel,
						cargo_used: state.ship.cargo_used,
						cargo_capacity: state.ship.cargo_capacity,
					}
				: null,
			location: state?.location
				? {
						system: state.location.system_name,
						poi: state.location.poi_name,
						docked: state.location.docked_at ?? null,
					}
				: null,
			loop: ctx.loopManager.getStatus(id) ?? null,
		};
	});

	// Owned-but-not-connected accounts come from Clerk. Match against the
	// connected usernames (account.id) case-insensitively; ClerkPlayer.id is not
	// assumed to equal player_id. Degrade to connected-only if Clerk fails.
	const connectedUsernames = new Set(
		ctx.manager
			.getAll()
			.map((a) => a.id?.toLowerCase())
			.filter((u): u is string => u !== undefined),
	);

	const notConnected: Array<Record<string, unknown>> = [];
	try {
		const owned = await ctx.manager.listOwned();
		for (const p of owned) {
			if (connectedUsernames.has(p.username.toLowerCase())) {
				continue;
			}
			notConnected.push({
				player_id: p.id,
				username: p.username,
				empire: p.empire,
				status: ctx.manager.isConnecting(p.username) ? "connecting" : "disconnected",
				credits: null,
				ship: null,
				location: null,
				loop: null,
			});
		}
	} catch (err) {
		log.warn(`Failed to list owned players: ${errorMessage(err)}`);
	}

	return jsonResponse({ accounts: [...connected, ...notConnected] });
}

export function handleGetAccount(
	_req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Response {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	const actualId = playerIdOf(account);
	const state = ctx.store.getState(actualId);

	return jsonResponse({
		player_id: actualId,
		username: account.id ?? null,
		status: connectionStatus(account),
		state: state
			? {
					credits: state.player?.credits,
					ship: state.ship
						? {
								hull: state.ship.hull,
								max_hull: state.ship.max_hull,
								fuel: state.ship.fuel,
								max_fuel: state.ship.max_fuel,
							}
						: null,
					location: state.location
						? {
								system: state.location.system_name,
								poi: state.location.poi_name,
								docked: state.location.docked_at ?? null,
							}
						: null,
				}
			: null,
		loop: ctx.loopManager.getStatus(actualId) ?? null,
		hasRunningJob: ctx.jobManager.isRunning(actualId),
		runningJob: ctx.jobManager.getRunningJob(actualId) ?? null,
		hasExecutingGoal: ctx.executingGoals.has(actualId),
		executingGoal: ctx.executingGoals.get(actualId) ?? null,
		recentJobs: ctx.jobManager.listByAccount(actualId, 5),
	});
}

/**
 * Put a runtime-added account on the startup allowlist so a restart or deploy
 * reconnects it. A failure is logged, not thrown: the account is connected
 * either way, and the operator needs to know only that it won't survive a restart.
 */
async function persistAccount(ctx: HandlerContext, username: string): Promise<void> {
	try {
		if (await rememberAccount(ctx.configDir, username)) {
			log.info(`[${username}] Added to the startup allowlist in dispatcher.json`);
		}
	} catch (err) {
		log.error(
			`[${username}] Connected, but could not add it to the startup allowlist — it will not reconnect after a restart: ${errorMessage(err)}`,
		);
	}
}

export async function handleAddAccount(
	req: Request,
	_params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return errorResponse("Invalid JSON body", 400);
	}

	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return errorResponse("Body must be a JSON object", 400);
	}

	const username = (body as Record<string, unknown>)["username"];
	if (typeof username !== "string" || username.length === 0) {
		return errorResponse(
			"username is required (string) — the account must be owned by the configured Clerk user",
			400,
		);
	}

	if (ctx.manager.getByUsername(username)) {
		return errorResponse(`Account "${username}" is already connected`, 409);
	}

	// Connect in the background. Owned accounts authenticate via the lib's
	// credential store; connecting can take seconds under the auth rate limit,
	// so we return 202 immediately and let the caller poll GET /accounts.
	void ctx.manager
		.connectOne(username)
		.then((account) => persistAccount(ctx, account.id ?? username))
		.catch((err) => {
			log.error(`[${username}] Background connect failed: ${errorMessage(err)}`);
		});

	return jsonResponse(
		{
			username,
			status: "connecting",
			message: "Account connection started; poll GET /accounts for status",
		},
		202,
	);
}

export async function handleDeleteAccount(
	_req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	const actualId = playerIdOf(account);
	// Stop any running loop first
	if (ctx.loopManager.isRunning(actualId)) {
		ctx.loopManager.abortLoop(actualId);
		const loopPromise = ctx.loopManager.getPromise(actualId);
		if (loopPromise) await loopPromise.catch(() => {});
	}

	// Delete persisted loop config
	ctx.loopManager.deleteLoopConfig(actualId, ctx.configDir).catch((err) => {
		log.warn(`Failed to delete loop config: ${errorMessage(err)}`);
	});

	await ctx.manager.remove(actualId);
	return jsonResponse({ message: "Account disconnected", player_id: actualId });
}

// ── Registration ────────────────────────────────────────────────────

const VALID_EMPIRES = new Set(["solarian", "voidborn", "crimson", "nebula", "outerrim"]);

export async function handleRegisterAccount(
	req: Request,
	_params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return errorResponse("Invalid JSON body", 400);
	}

	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return errorResponse("Body must be a JSON object", 400);
	}

	const typed = body as Record<string, unknown>;
	const username = typed["username"];
	const empire = typed["empire"];

	if (typeof username !== "string" || username.length < 3 || username.length > 24) {
		return errorResponse("username is required (string, 3-24 chars)", 400);
	}

	if (typeof empire !== "string" || !VALID_EMPIRES.has(empire)) {
		return errorResponse(`empire is required. Valid: ${[...VALID_EMPIRES].join(", ")}`, 400);
	}

	// Check for duplicate username
	if (ctx.manager.getByUsername(username)) {
		return errorResponse(`Account with username "${username}" already connected`, 409);
	}

	// Load registration code
	let registrationCode: string;
	try {
		const regConfig = await loadRegistrationConfig(`${ctx.configDir}/registration.json`);
		registrationCode = regConfig.registration_code;
	} catch (err) {
		return errorResponse(`Failed to load registration config: ${errorMessage(err)}`, 500);
	}

	// Register + connect through the lib. It generates and persists the account's
	// credentials in the credential store and returns the generated password.
	try {
		const { account, result } = await ctx.manager.register({
			username,
			empire,
			registration_code: registrationCode,
		});
		await persistAccount(ctx, account.id ?? username);

		return jsonResponse(
			{
				player_id: result.player_id,
				username: account.id ?? username,
				password: result.password,
				empire,
				status: "connected",
				message: "Account registered and connected",
			},
			201,
		);
	} catch (err) {
		return errorResponse(`Registration failed: ${errorMessage(err)}`, 500);
	}
}

// ── Goals ───────────────────────────────────────────────────────────

/**
 * An optional JSON object from a request body: `{}` when absent, undefined when
 * it is something else. A caller that sent its options as a string must hear
 * about it, not have the goal run without them.
 */
function optionalObject(value: unknown): Record<string, unknown> | undefined {
	if (value === undefined || value === null) return {};
	if (typeof value !== "object" || Array.isArray(value)) return undefined;
	return value as Record<string, unknown>;
}

/**
 * The 409 for a ship setpoint is currently flying out of a battle. An account
 * in `"external"` mode is exempt: its driver fights through these goals.
 */
function fleeingResponse(ctx: HandlerContext, playerId: string): Response | undefined {
	if (ctx.isInCombat?.(playerId) !== true) return undefined;
	if (ctx.combatModeStore.get(playerId) === "external") return undefined;
	return errorResponse(
		"This ship is in a battle and setpoint is fleeing it. Try again when the battle is over.",
		409,
	);
}

/**
 * The 409 for an account something already owns: a loop, an async job, a
 * goal (which includes hazard retreats and combat recovery) or the combat
 * response. Checked when a goal is submitted and again just before it is
 * recorded, since combat or a hazard can take the ship in between.
 */
function accountBusyResponse(ctx: HandlerContext, playerId: string): Response | undefined {
	if (ctx.loopManager.isRunning(playerId)) {
		return errorResponse("A loop is running on this account. Stop it first.", 409);
	}
	if (ctx.jobManager.isRunning(playerId)) {
		return errorResponse("An async goal job is already running on this account.", 409);
	}
	if (ctx.executingGoals.has(playerId)) {
		return errorResponse("A goal is already executing on this account. Try again shortly.", 409);
	}
	return fleeingResponse(ctx, playerId);
}

export async function handleExecuteGoal(
	req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	const actualId = playerIdOf(account);

	const busy = accountBusyResponse(ctx, actualId);
	if (busy) return busy;

	// Block if another submission for this account is mid-flight (claimed
	// below, before this one has a durable executingGoals/jobManager record).
	if (ctx.claimedAccounts.has(actualId)) {
		return errorResponse(
			"Another request for this account is already being processed. Try again shortly.",
			409,
		);
	}

	// Claim the account now, synchronously and before any `await` below — the
	// checks above and this claim must run in the same uninterrupted tick, or
	// two concurrent requests for the same account can both pass every check
	// before either one is recorded as busy. Released on every early return
	// below, and once executingGoals.set() makes it redundant.
	ctx.claimedAccounts.add(actualId);

	let body: unknown;
	try {
		body = await req.json();
	} catch {
		ctx.claimedAccounts.delete(actualId);
		return errorResponse("Invalid JSON body", 400);
	}

	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		ctx.claimedAccounts.delete(actualId);
		return errorResponse("Body must be a JSON object", 400);
	}

	const typed = body as Record<string, unknown>;
	const goalType = typed["type"];

	if (typeof goalType !== "string") {
		ctx.claimedAccounts.delete(actualId);
		return errorResponse(`type is required (string). Supported: ${getGoalTypes().join(", ")}`, 400);
	}

	const deprecated = deprecatedTypeMessage(goalType);
	if (deprecated) {
		ctx.claimedAccounts.delete(actualId);
		return errorResponse(deprecated, 410);
	}

	const opts = optionalObject(typed["options"]);
	if (opts === undefined) {
		ctx.claimedAccounts.delete(actualId);
		return errorResponse("options must be a JSON object", 400);
	}

	let goal: ReturnType<typeof createGoal>;
	try {
		goal = createGoal(goalType, opts);
	} catch (err) {
		ctx.claimedAccounts.delete(actualId);
		return errorResponse(formatGoalError(err), 400);
	}

	const taken = accountBusyResponse(ctx, actualId);
	if (taken) {
		ctx.claimedAccounts.delete(actualId);
		return taken;
	}

	const startTime = Date.now();
	log.info(`[${actualId}] Sync goal started: ${goalType}`);

	const goalController = new AbortController();
	const progress: ProgressRef = {
		goalType,
		goalOptions: opts,
		completedSteps: [],
		remainingSteps: [],
	};

	const resolveLive = resolveLiveAccount(ctx, actualId);
	const goalCtx = makeLibGoalContext(resolveLive, goalController.signal);
	// Recorded as busy before anything is awaited, so an abort, combat or a
	// hazard retreat during the read below finds this goal and cancels it.
	const setup = Promise.resolve().then(() => goalCtx.refreshState());
	const entry: ExecutingGoalEntry = {
		goalType,
		goalOptions: opts,
		startedAt: new Date().toISOString(),
		controller: goalController,
		progress,
		promise: setup,
	};
	ctx.executingGoals.set(actualId, entry);
	// executingGoals is now the durable "busy" record for this account.
	ctx.claimedAccounts.delete(actualId);

	// Non-forced: escalates to a live refresh only if the cache is stale (idle
	// account), so a one-off goal's precondition check doesn't silently no-op
	// against externally-drifted state. A failed read (the account is
	// reconnecting, the game errored) must release the account: nothing else
	// will, and every later goal on it would be refused with 409.
	try {
		await setup;
	} catch (err) {
		releaseExecutingGoal(ctx.executingGoals, actualId, entry);
		log.warn(
			`[${actualId}] Sync goal not started: ${goalType} — reading the account's state failed: ${errorMessage(err)}`,
		);
		return errorResponse(
			`Could not read the account's state to start ${goalType}: ${errorMessage(err)}`,
			503,
		);
	}
	if (goalController.signal.aborted || req.signal.aborted) {
		releaseExecutingGoal(ctx.executingGoals, actualId, entry);
		log.warn(`[${actualId}] Sync goal not started: ${goalType} — aborted while reading state`);
		return errorResponse(`${goalType} was aborted before it started`, 409);
	}
	const goalPromise = withAccountLogging(resolveLive, () => goal.execute(goalCtx));
	entry.promise = goalPromise;

	// Stream the response rather than blocking on goalPromise.
	//
	// Bun's server-level idleTimeout (max 255s) closes connections where no data
	// is flowing regardless of the per-request timeout override. For goals that take
	// longer than ~4 minutes (long-distance navigation, multi-hop fuel rescues, etc.)
	// the connection would be killed mid-execution.
	//
	// Fix: return a ReadableStream and write a keepalive newline every 30s.
	// Bun resets the idle timer whenever data is sent, so the connection stays alive
	// for arbitrarily long goals. JSON.parse (used by response.json() on the client)
	// handles leading whitespace, so no client-side changes are needed.
	const encoder = new TextEncoder();
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const writer = writable.getWriter();

	const KEEPALIVE_INTERVAL_MS = 30_000;
	const keepaliveTimer = setInterval(() => {
		writer.write(encoder.encode("\n")).catch(() => clearInterval(keepaliveTimer));
	}, KEEPALIVE_INTERVAL_MS);

	const reqSignal = req.signal;
	let clientAborted = false;
	const onAbort = (): void => {
		clientAborted = true;
		clearInterval(keepaliveTimer);
		const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
		log.warn(
			`[${actualId}] Client disconnected during ${goalType} after ${elapsed}s — signaling the goal to stop; executingGoals lock stays held until it actually does`,
		);
		// Signal the goal itself to stop (existing signal?.aborted checks in
		// navigate-to-system, mine-with-jettison, etc. pick this up between
		// steps/hops) — a client disconnect must not leave the goal running
		// orphaned in the background. The executingGoals lock is deliberately
		// NOT cleared here: it's released below once goalPromise actually
		// settles, whether that's fast (the abort took effect) or not (an
		// in-flight jump mutation can't be interrupted mid-transit). Clearing
		// it eagerly here would let a fresh submission for the same account
		// start immediately and race the still-running orphaned execution —
		// which is exactly the bug this fixes.
		goalController.abort();
		writer.close().catch(() => {});
	};
	reqSignal.addEventListener("abort", onAbort);

	goalPromise
		.then(async (result) => {
			clearInterval(keepaliveTimer);
			reqSignal.removeEventListener("abort", onAbort);
			const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
			releaseExecutingGoal(ctx.executingGoals, actualId, entry);

			if (clientAborted) {
				log.warn(
					`[${actualId}] ${goalType} completed in ${elapsed}s but client already disconnected`,
				);
				return;
			}

			log.info(`[${actualId}] Sync goal completed: ${goalType} in ${elapsed}s`);
			// Refresh state after completion: many mutation responses (deposit, sell, etc.)
			// don't include V2GameState, leaving the state store stale.
			try {
				await resolveLive().refresh();
			} catch {
				// Non-critical — state may be slightly stale if this fails
			}
			await writer.write(encoder.encode(JSON.stringify(result))).catch(() => {});
			await writer.close().catch(() => {});
		})
		.catch(async (err) => {
			clearInterval(keepaliveTimer);
			reqSignal.removeEventListener("abort", onAbort);
			const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
			releaseExecutingGoal(ctx.executingGoals, actualId, entry);

			if (clientAborted) {
				log.warn(
					`[${actualId}] ${goalType} failed after ${elapsed}s but client already disconnected: ${errorMessage(err)}`,
				);
				return;
			}

			log.warn(
				`[${actualId}] Sync goal failed: ${goalType} after ${elapsed}s — ${errorMessage(err)}`,
			);
			await writer
				.write(encoder.encode(JSON.stringify({ error: errorMessage(err) })))
				.catch(() => {});
			await writer.close().catch(() => {});
		});

	return new Response(readable, {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
}

export async function handleExecuteGoalAsync(
	req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	const actualId = playerIdOf(account);

	const busy = accountBusyResponse(ctx, actualId);
	if (busy) return busy;

	// Block if another submission for this account is mid-flight (claimed
	// below, before this one has a durable jobManager record).
	if (ctx.claimedAccounts.has(actualId)) {
		return errorResponse(
			"Another request for this account is already being processed. Try again shortly.",
			409,
		);
	}

	// Claim the account now, synchronously and before any `await` below — the
	// checks above and this claim must run in the same uninterrupted tick, or
	// two concurrent requests for the same account can both pass every check
	// before either one is recorded as busy. Released on every early return
	// below, and once jobManager.create() makes it redundant.
	ctx.claimedAccounts.add(actualId);

	let body: unknown;
	try {
		body = await req.json();
	} catch {
		ctx.claimedAccounts.delete(actualId);
		return errorResponse("Invalid JSON body", 400);
	}

	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		ctx.claimedAccounts.delete(actualId);
		return errorResponse("Body must be a JSON object", 400);
	}

	const typed = body as Record<string, unknown>;
	const goalType = typed["type"];

	if (typeof goalType !== "string") {
		ctx.claimedAccounts.delete(actualId);
		return errorResponse(`type is required (string). Supported: ${getGoalTypes().join(", ")}`, 400);
	}

	const deprecated = deprecatedTypeMessage(goalType);
	if (deprecated) {
		ctx.claimedAccounts.delete(actualId);
		return errorResponse(deprecated, 410);
	}

	const opts = optionalObject(typed["options"]);
	if (opts === undefined) {
		ctx.claimedAccounts.delete(actualId);
		return errorResponse("options must be a JSON object", 400);
	}

	let goal: ReturnType<typeof createGoal>;
	try {
		goal = createGoal(goalType, opts);
	} catch (err) {
		ctx.claimedAccounts.delete(actualId);
		return errorResponse(formatGoalError(err), 400);
	}

	const taken = accountBusyResponse(ctx, actualId);
	if (taken) {
		ctx.claimedAccounts.delete(actualId);
		return taken;
	}

	let job: ReturnType<typeof ctx.jobManager.create>;
	try {
		job = ctx.jobManager.create(actualId, goalType, opts);
	} finally {
		// On success jobManager.isRunning() is now the durable "busy" record for
		// this account; on a failed write nothing is running. Either way the
		// claim has done its job.
		ctx.claimedAccounts.delete(actualId);
	}

	// Answered without waiting for the goal's first state read: while the
	// account reconnects that read can take minutes, and a caller that timed
	// out would never learn the id of a job that then runs.
	startGoalJob(ctx.jobManager, {
		jobId: job.jobId,
		playerId: actualId,
		goalType,
		goalOptions: opts,
		goal,
		resolveLive: resolveLiveAccount(ctx, actualId),
		refreshFirst: true,
	});

	return jsonResponse({ job_id: job.jobId }, 202);
}

export function handleGetJob(_req: Request, params: RouteParams, ctx: HandlerContext): Response {
	const jobId = params["jobId"];
	if (!jobId) {
		return errorResponse("Missing jobId", 400);
	}

	const job = ctx.jobManager.get(jobId);
	if (!job) {
		return errorResponse("Job not found", 404);
	}

	return jsonResponse(job);
}

// ── Raw API Passthrough ─────────────────────────────────────────────

// The raw passthrough tool group and action become path segments in the
// upstream URL (/api/v2/<toolGroup>/<action>). Restrict them to a safe
// character set so a network caller cannot inject "../" or other path/URL
// metacharacters to reach a different endpoint.
const RAW_SEGMENT_PATTERN = /^[A-Za-z0-9_]+$/;

/** The station a raw (un)subscribe_market names; absent means the docked station, or every watch. */
function marketBaseIdParam(params: Record<string, unknown>): string | undefined {
	const baseId = params["base_id"];
	return typeof baseId === "string" && baseId.length > 0 ? baseId : undefined;
}

export async function handleRawAction(
	req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return errorResponse("Invalid JSON body", 400);
	}

	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return errorResponse("Body must be a JSON object", 400);
	}

	const typed = body as Record<string, unknown>;
	const toolGroup = typed["toolGroup"];
	const action = typed["action"];
	const rawParams = typed["params"];

	if (typeof toolGroup !== "string" || toolGroup.length === 0) {
		return errorResponse("toolGroup is required (string)", 400);
	}

	if (typeof action !== "string" || action.length === 0) {
		return errorResponse("action is required (string)", 400);
	}

	if (!RAW_SEGMENT_PATTERN.test(toolGroup)) {
		return errorResponse("toolGroup contains invalid characters", 400);
	}

	if (!RAW_SEGMENT_PATTERN.test(action)) {
		return errorResponse("action contains invalid characters", 400);
	}

	const actionParams = optionalObject(rawParams);
	if (actionParams === undefined) return errorResponse("params must be a JSON object", 400);

	// Normalize tool group: the SpaceMolt API uses "spacemolt_X" prefixes (e.g.
	// "spacemolt_facility", "spacemolt_market"). Accept short names without the
	// prefix ("facility", "market") and expand them automatically.
	// The base group is just "spacemolt" (no suffix), so that passes through unchanged.
	const resolvedToolGroup = toolGroup.startsWith("spacemolt")
		? toolGroup
		: `spacemolt_${toolGroup}`;

	// While the account is reconnecting, refuse at once. Setpoint's own goals
	// and loops wait for the reconnect (see GameCallGate), but a raw caller has
	// its own timeout: a call it gave up on that then executes after the
	// reconnect is how a mutation runs twice. Failing fast and retryable is
	// what lets it decide.
	if (connectionStatus(account) === "reconnecting") {
		return new Response(
			JSON.stringify({
				error: "This account is reconnecting to the game; retry in a few seconds",
				code: "reconnecting",
				retry_after: 5,
				outcome: "not_sent",
			}),
			{ status: 503, headers: { "Content-Type": "application/json", "Retry-After": "5" } },
		);
	}

	// While the game has the IP blocked, refuse at once rather than holding the
	// caller's connection open until it lifts. The gate would hold the call
	// anyway; this tells the caller how long to wait instead.
	const blockedMs = ctx.gameCallGate.ipBlockRemainingMs();
	if (blockedMs > 0) {
		const retryAfterSeconds = Math.ceil(blockedMs / 1000);
		return new Response(
			JSON.stringify({
				error: `The game has this IP blocked for excessive rate-limit violations; retry in ${retryAfterSeconds}s`,
				code: "ip_blocked",
				retry_after: retryAfterSeconds,
				outcome: "not_sent",
			}),
			{
				status: 503,
				headers: { "Content-Type": "application/json", "Retry-After": String(retryAfterSeconds) },
			},
		);
	}

	// Just after a handover, until this account has been re-read and any
	// action the previous setpoint left queued on it has run, the game may
	// refuse another mutation on it. Refuse raw mutations at once rather than
	// holding them: like a reconnect, a call the caller gave up on that then
	// executed later would run twice. Same code and Retry-After as the
	// outgoing daemon's own refusal during the cutover.
	if (
		ctx.gameCallGate.isHeldAfterHandover(playerIdOf(account)) &&
		ACTIONS[`${resolvedToolGroup}/${action}`]?.kind === "mutation"
	) {
		return new Response(
			JSON.stringify({
				error:
					"setpoint has just taken over and is still checking this account for a command the previous setpoint left queued; retry in a few seconds",
				code: "handover",
				retry_after: 5,
				outcome: "not_sent",
			}),
			{ status: 503, headers: { "Content-Type": "application/json", "Retry-After": "5" } },
		);
	}

	try {
		// subscribe_market/unsubscribe_market and subscribe_observation/unsubscribe_observation
		// go through the lib's typed wrapper methods rather than the generic
		// account.send() dispatch below. The lib seeds and drops the caches read by
		// GET /accounts/:playerId/market|observation either way; the wrappers fix
		// the response shape callers of these four actions rely on, the snapshot
		// as both `result` and `structuredContent`.
		if (resolvedToolGroup === "spacemolt_market" && action === "subscribe_market") {
			const snapshot = await account.subscribeMarket(marketBaseIdParam(actionParams));
			return jsonResponse({ result: snapshot, structuredContent: snapshot });
		}
		if (resolvedToolGroup === "spacemolt_market" && action === "unsubscribe_market") {
			await account.unsubscribeMarket(marketBaseIdParam(actionParams));
			return jsonResponse({ result: null, structuredContent: undefined });
		}
		if (resolvedToolGroup === "spacemolt" && action === "subscribe_observation") {
			const snapshot = await account.subscribeObservation(actionParams["active_scan"] === true);
			return jsonResponse({ result: snapshot, structuredContent: snapshot });
		}
		if (resolvedToolGroup === "spacemolt" && action === "unsubscribe_observation") {
			await account.unsubscribeObservation();
			return jsonResponse({ result: null, structuredContent: undefined });
		}

		// The game refuses a storage view repeated within a tick, and several
		// processes can share one account through this passthrough; a repeat is
		// answered from the earlier view. See storage-view-sharing.ts.
		if (resolvedToolGroup === "spacemolt_storage" && action === "view") {
			const { result: view, shared } = await shareStorageView(account, actionParams, () =>
				account.query(resolvedToolGroup, action, actionParams),
			);
			return jsonResponse({
				result: view.result,
				structuredContent: view.structuredContent,
				...(shared ? { shared: true } : {}),
			});
		}
		// A raw mutation may move storage in ways the state cache does not show,
		// such as a transfer between storage compartments. Views are dropped once
		// it has run, so none taken before it outlives it. They are kept while it
		// is queued: storage cannot change until it runs, and the game refuses a
		// repeated view meanwhile, so a caller interleaving views with queued
		// mutations (one view per craft submitted) would otherwise be refused
		// on every view after the first.
		const isMutation = ACTIONS[`${resolvedToolGroup}/${action}`]?.kind === "mutation";

		// account.send() dispatches to query/mutate by the spec's mutation flag.
		// Mutations resolve with { command, tick, delta, autoDocked?, autoUndocked? };
		// queries resolve with { result, structuredContent? }. Normalize both to a
		// stable envelope. Push events (notifications) arrive on the event stream,
		// not on command results, so there is nothing to relay here.
		const response = await account.send(resolvedToolGroup, action, actionParams).finally(() => {
			if (isMutation) forgetStorageViews(account);
		});
		return jsonResponse(
			"delta" in response
				? {
						result: response.delta,
						structuredContent: response.delta,
						tick: response.tick,
						command: response.command,
					}
				: {
						result: response.result,
						structuredContent: response.structuredContent,
					},
		);
	} catch (err) {
		const apiErr =
			err instanceof ApiError || err instanceof SpacemoltError ? ` [code: ${err.code}]` : "";
		// Logged as well as returned: the caller sees the error, but without a
		// daemon-side record a failure can only be investigated from the
		// caller's own logs. A "No response to …" timeout is ambiguous — the
		// request may have run — as is a socket that closed with the request in
		// flight, so the message is kept verbatim. `outcome` carries the verdict.
		withAccountLogging(
			() => account,
			() =>
				log.warn(
					`[${playerIdOf(account)}] Raw ${resolvedToolGroup}/${action} failed: ${errorMessage(err)}${apiErr}`,
				),
		);
		const code = err instanceof ApiError || err instanceof SpacemoltError ? err.code : undefined;
		return jsonResponse(
			{
				error: `API call failed: ${errorMessage(err)}${apiErr}`,
				...(code !== undefined ? { code } : {}),
				outcome: rawFailureOutcome(err),
			},
			500,
		);
	}
}

// ── State ───────────────────────────────────────────────────────────

export function handleGetState(_req: Request, params: RouteParams, ctx: HandlerContext): Response {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	const state = ctx.store.getState(playerIdOf(account));
	if (!state) {
		return errorResponse("No state available", 404);
	}

	return jsonResponse(state);
}

export async function handleRefreshState(
	_req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	try {
		// refresh() re-seeds the lib's push-fed state cache via get_status; the
		// account's onStateChange stream projects the change into the store
		// synchronously before this resolves.
		await account.refresh();

		const state = ctx.store.getState(playerIdOf(account));
		if (!state) {
			return errorResponse("No state available after refresh", 500);
		}
		return jsonResponse(state);
	} catch (err) {
		const msg = err instanceof ApiError ? err.message : errorMessage(err);
		log.error(`State refresh failed for ${playerId}: ${msg}`);
		return errorResponse(`Refresh failed: ${msg}`, 502);
	}
}

const VALID_SECTIONS = new Set<string>(STATE_SECTION_KEYS);

export function handleGetStateSection(
	_req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Response {
	const playerId = params["playerId"];
	const section = params["section"];
	if (!playerId || !section) {
		return errorResponse("Missing playerId or section", 400);
	}

	if (!VALID_SECTIONS.has(section)) {
		return errorResponse(
			`Invalid section: ${section}. Valid: ${[...VALID_SECTIONS].join(", ")}`,
			400,
		);
	}

	const sectionAccount = resolveAccount(ctx, playerId);
	if (!sectionAccount) {
		return errorResponse("Account not found", 404);
	}

	const data = ctx.store.getSection(playerIdOf(sectionAccount), section as StateSectionKey);
	if (data === undefined) {
		return errorResponse(`No ${section} data available`, 404);
	}

	return jsonResponse(data);
}

// ── Loops ───────────────────────────────────────────────────────────

export function handleGetLoop(_req: Request, params: RouteParams, ctx: HandlerContext): Response {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const loopAccount = resolveAccount(ctx, playerId);
	if (!loopAccount) {
		return errorResponse("Account not found", 404);
	}

	const status = ctx.loopManager.getStatus(playerIdOf(loopAccount));
	return jsonResponse(status ?? { running: false });
}

export async function handlePatchLoop(
	req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return errorResponse("Invalid JSON body", 400);
	}

	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return errorResponse("Body must be a JSON object", 400);
	}

	const patch = body as Record<string, unknown>;
	if (Object.keys(patch).length === 0) {
		return errorResponse("Patch body must not be empty", 400);
	}

	const current = ctx.loopManager.getStatus(playerIdOf(account));
	if (!current?.running) {
		return errorResponse("No loop running on this account", 409);
	}

	let applied = patch;
	// Validate patch keys against the loop's zod partial schema (from
	// `@setpoint/protocol`, the single source of truth for loop option
	// shapes) — the patch merges keys verbatim into the persisted config, so
	// an unknown key (e.g. a body wrapped in {"options": ...}) would silently
	// corrupt it. `loopPatchSchemas[type].shape` is a plain object, not a zod
	// object with `.strict()`, so `.parse()` alone would silently strip
	// unknown keys rather than reject them — hence the explicit key check.
	if (isLoopType(current.type)) {
		const validKeys = Object.keys(loopPatchSchemas[current.type].shape);
		const unknown = Object.keys(patch).filter((k) => !validKeys.includes(k));
		if (unknown.length > 0) {
			const hint = unknown.includes("options")
				? ' Patch fields go at the top level (e.g. {"junkItemIds":[...]}), not nested under "options".'
				: "";
			return errorResponse(
				`Unknown option key(s) for ${current.type} loop: ${unknown.map((k) => `"${k}"`).join(", ")}.${hint} Valid keys: ${validKeys.join(", ")}`,
				400,
			);
		}

		try {
			applied = parseLoopPatch(current.type, patch);
		} catch (err) {
			return errorResponse(formatLoopPatchError(err), 400);
		}
	}

	const status = ctx.loopManager.patchLoopOptions(playerIdOf(account), applied);
	if (!status) {
		return errorResponse("No loop running on this account", 409);
	}

	return jsonResponse(status);
}

export async function handleStopLoop(
	_req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	const actualId = playerIdOf(account);

	const aborted = ctx.loopManager.abortLoop(actualId);
	// Always delete persisted config — even if no in-memory loop was found,
	// there may be a stale config file from a previous run.
	ctx.loopManager.deleteLoopConfig(actualId, ctx.configDir).catch((err) => {
		log.warn(`Failed to delete loop config: ${errorMessage(err)}`);
	});

	if (!aborted) {
		return errorResponse("No loop running on this account", 404);
	}

	log.info(`[${actualId}] Loop stopped via DELETE /loop`);
	return jsonResponse({ message: "Loop stop signal sent" });
}

/**
 * Get an account's combat-mode override. `"flee"` (the default) is
 * setpoint's built-in auto-flee response on combat entry; `"external"`
 * skips it, for accounts driven by hand-written combat logic outside
 * setpoint (see `CombatModeStore`'s doc comment).
 */
export async function handleGetCombatMode(
	_req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	const actualId = playerIdOf(account);
	return jsonResponse({ playerId: actualId, mode: ctx.combatModeStore.get(actualId) });
}

/** Set and persist an account's combat-mode override — takes effect on the next combat entry, no restart needed. */
export async function handleSetCombatMode(
	req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return errorResponse("Invalid JSON body", 400);
	}

	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return errorResponse("Body must be a JSON object", 400);
	}

	const mode = (body as Record<string, unknown>)["mode"];
	if (mode !== "flee" && mode !== "external") {
		return errorResponse('mode must be "flee" or "external"', 400);
	}

	const actualId = playerIdOf(account);
	await ctx.combatModeStore.set(actualId, mode);
	return jsonResponse({ playerId: actualId, mode });
}

/** `GET /accounts/:playerId/hazard-mode` — the account's response to POI hazards. */
export async function handleGetHazardMode(
	_req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}
	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}
	const actualId = playerIdOf(account);
	return jsonResponse({ playerId: actualId, ...ctx.hazardModeStore.get(actualId) });
}

/**
 * `PATCH /accounts/:playerId/hazard-mode` — set it. Body is
 * `{ "mode": "retreat" | "external" }` or
 * `{ "mode": "tolerate", "minHullPct": <0-100> }`. Persisted; takes effect on
 * the next hazard warning, no restart.
 */
export async function handleSetHazardMode(
	req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}
	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return errorResponse("Invalid JSON body", 400);
	}
	const setting = parseHazardSetting(body);
	if (typeof setting === "string") {
		return errorResponse(setting, 400);
	}
	const actualId = playerIdOf(account);
	await ctx.hazardModeStore.set(actualId, setting);
	return jsonResponse({ playerId: actualId, ...setting });
}

/**
 * The 409 for a ship something other than a loop owns: a goal, a hazard
 * retreat, combat recovery, an async job or the combat response. Starting a
 * loop would put two drivers on one ship; the caller waits instead, as a goal
 * submission does.
 */
function loopStartBlockedResponse(ctx: HandlerContext, playerId: string): Response | undefined {
	const executing = ctx.executingGoals.get(playerId);
	if (executing) {
		return errorResponse(
			`A ${executing.goalType} goal is executing on this account. Try again when it finishes.`,
			409,
		);
	}
	if (ctx.jobManager.getRunningJob(playerId)) {
		return errorResponse("An async goal job is already running on this account.", 409);
	}
	return fleeingResponse(ctx, playerId);
}

export async function handleStartLoop(
	req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return errorResponse("Invalid JSON body", 400);
	}

	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return errorResponse("Body must be a JSON object", 400);
	}

	const typed = body as Record<string, unknown>;
	const loopType = typed["type"];

	if (typeof loopType === "string") {
		const deprecated = deprecatedTypeMessage(loopType);
		if (deprecated) {
			return errorResponse(deprecated, 410);
		}
	}

	if (typeof loopType !== "string" || !isLoopType(loopType)) {
		return errorResponse(
			`Unknown loop type: ${String(loopType)}. Supported: ${getLoopTypes().join(", ")}`,
			400,
		);
	}

	const options = typed["options"];
	if (typeof options !== "object" || options === null || Array.isArray(options)) {
		return errorResponse("options must be a JSON object", 400);
	}

	const actualId = playerIdOf(account);

	// Reject bad options before touching a running loop: a typo must not leave
	// the ship with no loop at all. What passed is also what gets saved, so a
	// resumed loop runs on the same options as the one started here.
	let opts: Record<string, unknown>;
	try {
		opts = parseLoopOptions(loopType, options as Record<string, unknown>);
	} catch (err) {
		return errorResponse(formatGoalError(err), 400);
	}

	const owned = loopStartBlockedResponse(ctx, actualId);
	if (owned) return owned;
	if (ctx.claimedAccounts.has(actualId)) {
		return errorResponse("This account is claimed by a fleet operation in progress.", 409);
	}

	// If a loop is already running, stop it and wait for it to actually finish
	// before starting the new one. Evicting the map entry without waiting (as
	// forceRemove() does) lets the old loop's in-flight step keep issuing real
	// navigation/mining commands concurrently with the new loop on the same
	// account — two uncoordinated route planners racing on one ship. See
	// LoopStatus.stopping's doc comment for the contract this must honor.
	if (ctx.loopManager.isRunning(actualId)) {
		log.info(`[${actualId}] Replacing existing loop with new ${loopType} loop`);
		// The wait can last a whole transit. The claim keeps other submissions
		// out, and the checks run again after it, since combat or a hazard
		// retreat takes a ship without asking for a claim.
		ctx.claimedAccounts.add(actualId);
		try {
			ctx.loopManager.abortLoop(actualId);
			const oldPromise = ctx.loopManager.getPromise(actualId);
			if (oldPromise) await oldPromise.catch(() => {});
		} finally {
			ctx.claimedAccounts.delete(actualId);
		}
		const takenMeanwhile = loopStartBlockedResponse(ctx, actualId);
		if (takenMeanwhile) return takenMeanwhile;
	}

	const resolveLive = resolveLiveAccount(ctx, actualId);

	try {
		let status: LoopStatus;

		// `opts` passed the loop's schema above; the casts only restore the type
		// each start method declares for it.
		if (loopType === "mining") {
			const apiOptions = opts as unknown as MiningLoopApiOptions;
			status = ctx.loopManager.startMiningLoop(actualId, apiOptions, resolveLive);
		} else if (loopType === "enhanced-mining") {
			const apiOptions = opts as unknown as EnhancedMiningLoopApiOptions;
			status = ctx.loopManager.startEnhancedMiningLoop(actualId, apiOptions, resolveLive);
		} else if (loopType === "trading") {
			const apiOptions = opts as unknown as TradingLoopApiOptions;
			status = ctx.loopManager.startTradingLoop(actualId, apiOptions, resolveLive);
		} else if (loopType === "hauling") {
			const apiOptions = opts as unknown as HaulingLoopApiOptions;
			status = ctx.loopManager.startHaulingLoop(actualId, apiOptions, resolveLive);
		} else if (loopType === "storage-transfer") {
			const apiOptions = opts as unknown as StorageTransferLoopApiOptions;
			status = ctx.loopManager.startStorageTransferLoop(actualId, apiOptions, resolveLive);
		} else if (loopType === "salvage") {
			const apiOptions = opts as unknown as SalvageLoopApiOptions;
			status = ctx.loopManager.startSalvageLoop(actualId, apiOptions, resolveLive);
		} else if (loopType === "roaming-salvage") {
			const apiOptions = opts as unknown as RoamingSalvageLoopApiOptions;
			status = ctx.loopManager.startRoamingSalvageLoop(actualId, apiOptions, resolveLive);
		} else if (loopType === "tow-salvage") {
			const apiOptions = opts as unknown as TowSalvageLoopApiOptions;
			status = ctx.loopManager.startTowSalvageLoop(actualId, apiOptions, resolveLive);
		} else if (loopType === "exploration") {
			const apiOptions = opts as unknown as ExplorationLoopApiOptions;
			status = ctx.loopManager.startExplorationLoop(actualId, apiOptions, resolveLive);
		} else if (loopType === "guard") {
			const apiOptions = opts as unknown as GuardLoopApiOptions;
			status = ctx.loopManager.startGuardLoop(actualId, apiOptions, resolveLive);
		} else {
			throw new HttpError(`Unsupported loop type: ${loopType}`, 400);
		}

		// Persist loop config for auto-resume on restart
		ctx.loopManager.saveLoopConfig(actualId, loopType, opts, ctx.configDir).catch((err) => {
			log.warn(`Failed to save loop config: ${errorMessage(err)}`);
		});

		return jsonResponse(status, 201);
	} catch (err) {
		const message = formatGoalError(err);
		const status = message.includes("already running") ? 409 : 400;
		return errorResponse(message, status);
	}
}

// ── Abort ────────────────────────────────────────────────────────────

/**
 * Abort an account's in-progress work.
 *
 * **Default mode** (no `force` in body): Reports what's currently running,
 * including progress (current step, remaining steps, destination info).
 * Suggests using `force: true` if the caller wants to actually stop.
 *
 * **Force mode** (`force: true` in body): Fires AbortSignal on all running
 * loops/goals/jobs and cleans up in-memory state immediately. Old promises
 * settle in the background (deep blocking waits in Session don't check
 * abort signals, so waiting for settlement can take 30s+).
 */
export async function handleAbortAccount(
	req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	const actualId = playerIdOf(account);

	// Parse optional body for force flag
	let force = false;
	try {
		const body = await req.json();
		if (
			typeof body === "object" &&
			body !== null &&
			(body as Record<string, unknown>)["force"] === true
		) {
			force = true;
		}
	} catch {
		// No body or invalid JSON — default mode
	}

	// Gather current status
	const loopStatus = ctx.loopManager.getStatus(actualId);
	const loopProgress = ctx.loopManager.getProgress(actualId);
	const syncGoal = ctx.executingGoals.get(actualId);
	const runningJob = ctx.jobManager.getRunningJob(actualId);
	const jobExecution = runningJob ? ctx.jobManager.getExecutionForAccount(actualId) : undefined;

	const isIdle = !loopStatus?.running && !syncGoal && !runningJob;

	if (isIdle) {
		return jsonResponse({ message: "Account is idle, nothing to abort." });
	}

	if (!force) {
		// Default mode: report status without stopping
		const status: Record<string, unknown> = {};

		if (loopStatus?.running) {
			status["loop"] = {
				type: loopStatus.type,
				startedAt: loopStatus.startedAt,
				lastStep: loopStatus.lastStep,
				options: loopStatus.options,
				progress: loopProgress ?? null,
			};
		}

		if (syncGoal) {
			status["syncGoal"] = {
				goalType: syncGoal.goalType,
				goalOptions: syncGoal.goalOptions,
				startedAt: syncGoal.startedAt,
				progress: syncGoal.progress,
			};
		}

		if (runningJob) {
			status["asyncJob"] = {
				jobId: runningJob.jobId,
				goalType: runningJob.goalType,
				goalOptions: runningJob.goalOptions,
				submittedAt: runningJob.submittedAt,
				progress: jobExecution?.progress ?? null,
			};
		}

		return jsonResponse({
			message:
				"Account has active work. Use force: true to stop immediately. Note: force-stopping may leave ship in a lawless system.",
			status,
		});
	}

	// Force mode: fire abort signals and clean up in-memory state immediately.
	// Deep blocking waits (action_in_progress retries, transit polls) in the
	// Session layer don't check abort signals, so waiting for promises to settle
	// can take 30s+. Instead, signal everything, clean up state, and let the old
	// promises settle in the background.
	forceReleaseAccount(ctx, actualId);
	return jsonResponse({ message: "Account aborted — abort signals fired and state cleaned up." });
}

// ── Log Level ────────────────────────────────────────────────────────

const VALID_LOG_LEVELS: ReadonlySet<string> = new Set(["debug", "info", "warn", "error"]);

export function handleGetLogLevel(
	_req: Request,
	_params: RouteParams,
	_ctx: HandlerContext,
): Response {
	return jsonResponse({ level: getLogLevel() });
}

export async function handleSetLogLevel(
	req: Request,
	_params: RouteParams,
	_ctx: HandlerContext,
): Promise<Response> {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return errorResponse("Invalid JSON body", 400);
	}

	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return errorResponse("Body must be a JSON object", 400);
	}

	const typed = body as Record<string, unknown>;
	const level = typed["level"];

	if (typeof level !== "string" || !VALID_LOG_LEVELS.has(level)) {
		return errorResponse(
			`Invalid level: ${String(level)}. Valid: ${[...VALID_LOG_LEVELS].join(", ")}`,
			400,
		);
	}

	const previous = getLogLevel();
	setLogLevel(level as LogLevel);

	return jsonResponse({ level, previous });
}

// ── Dashboard ───────────────────────────────────────────────────────

export function handleDashboardData(
	_req: Request,
	_params: RouteParams,
	ctx: HandlerContext,
): Response {
	const accounts = ctx.manager.getAll().map((account) => {
		const id = playerIdOf(account);
		return {
			player_id: id,
			username: account.id,
			status: connectionStatus(account),
			state: ctx.store.getState(id),
			loop: ctx.loopManager.getStatus(id) ?? null,
			hasRunningJob: ctx.jobManager.isRunning(id),
			runningJob: ctx.jobManager.getRunningJob(id) ?? null,
			hasExecutingGoal: ctx.executingGoals.has(id),
			executingGoal: ctx.executingGoals.get(id) ?? null,
			recentJobs: ctx.jobManager.listByAccount(id, 5),
		};
	});

	const uptimeMs = Date.now() - new Date(ctx.startedAt).getTime();
	return jsonResponse({ startedAt: ctx.startedAt, uptimeMs, accounts });
}

// ── Validation helpers ─────────────────────────────────────────────

/** All loop types recognized by `@setpoint/protocol`'s `loopSchemas`/`loopPatchSchemas`. */
function getLoopTypes(): LoopType[] {
	return Object.keys(loopSchemas) as LoopType[];
}

/** Type guard narrowing a raw string to `LoopType` if it's a known, schema-backed loop type. */
function isLoopType(type: string): type is LoopType {
	return Object.hasOwn(loopSchemas, type);
}

/**
 * Format a `handlePatchLoop` validation error into a readable 400 message.
 *
 * Mirrors `formatGoalError` (see `goal-registry.ts`), but without the
 * "options." path prefix — a loop PATCH body is a flat partial merged
 * directly onto the live options, not wrapped in an `options` object like
 * `handleStartLoop`'s body.
 */
function formatLoopPatchError(err: unknown): string {
	if (isZodLikeError(err)) {
		return err.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
	}
	return err instanceof Error ? err.message : "Invalid patch options";
}

// ── Map data endpoints ──────────────────────────────────────────────────────

export async function handleGetSystem(
	_req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	const systemId = params["systemId"];

	try {
		// If requesting a specific system, check if the account is currently there.
		// get_system always returns the player's current system regardless of params.
		// For remote systems, use faction intel instead.
		const actualId = playerIdOf(account);
		const state = ctx.store.getState(actualId);
		const currentSystemId = state?.location?.system_id;

		if (!systemId || systemId === currentSystemId) {
			// Account is in the requested system (or no system specified) — get_system
			// always returns the player's current system and takes no params.
			const result = await account.query("spacemolt", "get_system");
			return jsonResponse(result.structuredContent);
		}

		// Remote system: try to find an account that's actually IN that system
		for (const other of ctx.manager.getAll()) {
			const otherState = ctx.store.getState(playerIdOf(other));
			if (otherState?.location?.system_id === systemId) {
				const result = await other.query("spacemolt", "get_system");
				return jsonResponse(result.structuredContent);
			}
		}

		// No account in target system — fall back to faction intel
		const intelResult = await account.query("spacemolt_intel", "query_intel", {
			system_id: systemId,
		});
		const entries = intelResult.structuredContent?.["entries"] as
			| Array<Record<string, unknown>>
			| undefined;
		const entry = entries?.[0];

		if (!entry) {
			return errorResponse(`No intel available for system ${systemId}`, 404);
		}

		// Reshape intel data to match the get_system format.
		// As of v0.245.0, intel entries include full POI details (position, class,
		// description, base_name) matching get_system/get_poi output.
		const rawPois = (entry["pois"] as Array<Record<string, unknown>> | undefined) ?? [];
		const rawConns = (entry["connections"] as Array<unknown> | undefined) ?? [];

		return jsonResponse({
			system: {
				id: entry["system_id"] ?? systemId,
				name: entry["name"] ?? systemId,
				description: entry["description"],
				empire: entry["empire"],
				security_status:
					entry["police_level"] !== undefined
						? (entry["police_level"] as number) > 0
							? "secure"
							: "lawless"
						: undefined,
				connections: rawConns.map((conn: unknown) => {
					if (typeof conn === "string") {
						return { system_id: conn, name: conn, distance: 0 };
					}
					const c = conn as Record<string, unknown>;
					return {
						system_id: c["system_id"] ?? c["id"] ?? "",
						name: c["name"] ?? c["system_id"] ?? "",
						distance: (c["distance"] as number) ?? 0,
					};
				}),
				pois: rawPois.map((p: Record<string, unknown>) => ({
					id: p["id"],
					name: p["name"],
					type: p["type"],
					position: (p["position"] as { x: number; y: number } | undefined) ?? { x: 0, y: 0 },
					...(p["class"] !== undefined ? { class: p["class"] } : {}),
					...(p["description"] !== undefined ? { description: p["description"] } : {}),
					...(p["has_base"] !== undefined ? { has_base: p["has_base"] } : {}),
					...(p["base_id"] !== undefined ? { base_id: p["base_id"] } : {}),
					...(p["base_name"] !== undefined ? { base_name: p["base_name"] } : {}),
					...(p["resources"] !== undefined ? { resources: p["resources"] } : {}),
				})),
			},
			source: "intel",
		});
	} catch (err) {
		return errorResponse(`System fetch failed: ${errorMessage(err)}`, 500);
	}
}

// ── Market / Observation ────────────────────────────────────────────
//
// These read the lib's `MarketCache`/`ObservationCache` directly (no SQLite
// mirror — the same as `account.state` for goals). There is no subscribe
// endpoint here: issue `spacemolt_market.subscribe_market` or
// `spacemolt.subscribe_observation` via the raw passthrough
// (`POST /accounts/:playerId/raw`) first, then read with these.

function serializeMarketBook(book: MarketBook): MarketBookSnapshot {
	return {
		base_id: book.base_id,
		...(book.base_name !== undefined ? { base_name: book.base_name } : {}),
		tick: book.tick,
		items: [...book.items.values()],
	};
}

function serializeObservation(view: ObservationView): ObservationSnapshot {
	return {
		...(view.poi_id !== undefined ? { poi_id: view.poi_id } : {}),
		...(view.system_id !== undefined ? { system_id: view.system_id } : {}),
		tick: view.tick,
		nearby: [...view.nearby.values()],
		offlineCollapsed: view.offlineCollapsed,
		pirates: [...view.pirates.values()],
		empireNpcs: [...view.empireNpcs.values()],
		creatures: [...view.creatures.values()],
		prizes: [...view.prizes.values()],
		arenaNpcs: [...view.arenaNpcs.values()],
		repeaters: [...view.repeaters.values()],
		shipCounts: Object.fromEntries(view.shipCounts),
		cloaked: [...view.cloaked.values()],
		unknownSignature: view.unknownSignature,
		activeScan: view.activeScan,
	};
}

export function handleGetMarket(_req: Request, params: RouteParams, ctx: HandlerContext): Response {
	const playerId = params["playerId"];
	const baseId = params["baseId"];
	if (!playerId || !baseId) {
		return errorResponse("Missing playerId or baseId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	const book = account.market(baseId);
	if (!book) {
		return errorResponse(
			`No market data for base "${baseId}" — subscribe first via the raw passthrough (toolGroup: "spacemolt_market", action: "subscribe_market")`,
			404,
		);
	}

	return jsonResponse(serializeMarketBook(book));
}

export function handleGetObservation(
	_req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Response {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	const view = account.observation();
	if (!view) {
		return errorResponse(
			'No observation data — subscribe first via the raw passthrough (toolGroup: "spacemolt", action: "subscribe_observation")',
			404,
		);
	}

	return jsonResponse(serializeObservation(view));
}

// ── Crafting Events ──────────────────────────────────────────────────

const SSE_HEADERS: Record<string, string> = {
	"Content-Type": "text/event-stream",
	"Cache-Control": "no-cache",
	Connection: "keep-alive",
};

/**
 * Streams `crafting_update` pushes for an account as Server-Sent Events:
 * the buffered backlog immediately on connect, then each new push live as it
 * arrives. Unlike market/observation, no subscribe-first step is needed —
 * the server sends `crafting_update` automatically whenever the account has
 * jobs in progress (see `CraftingEventsStore`/`onCraftingUpdate` in
 * `lib-manager.ts`).
 */
export function handleCraftingEvents(
	_req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Response {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	const actualId = playerIdOf(account);
	const encoder = new TextEncoder();
	let unsubscribe: (() => void) | undefined;

	const stream = new ReadableStream<Uint8Array>({
		start(controller): void {
			for (const envelope of ctx.craftingEventsStore.recent(actualId)) {
				controller.enqueue(encoder.encode(`data: ${JSON.stringify(envelope)}\n\n`));
			}
			unsubscribe = ctx.craftingEventsStore.subscribe(actualId, (envelope) => {
				controller.enqueue(encoder.encode(`data: ${JSON.stringify(envelope)}\n\n`));
			});
		},
		cancel(): void {
			unsubscribe?.();
		},
	});

	return new Response(stream, { headers: SSE_HEADERS });
}

// ── Combat Events ────────────────────────────────────────────────────

/**
 * Streams self-relevant combat pushes for an account as Server-Sent Events:
 * the buffered backlog immediately on connect, then each new push live as it
 * arrives. Includes both raw `battle_*`/`player_died`/`player_kill`
 * notifications the combat detector confirmed involve this account, and
 * synthetic `combat_interrupted`/`combat_recovery_*` events setpoint itself
 * emits (see `CombatReactor`). No subscribe-first step
 * is needed, same as crafting events.
 */
export function handleCombatEvents(
	_req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Response {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	const actualId = playerIdOf(account);
	const encoder = new TextEncoder();
	let unsubscribe: (() => void) | undefined;

	const stream = new ReadableStream<Uint8Array>({
		start(controller): void {
			for (const envelope of ctx.combatEventsStore.recent(actualId)) {
				controller.enqueue(encoder.encode(`data: ${JSON.stringify(envelope)}\n\n`));
			}
			unsubscribe = ctx.combatEventsStore.subscribe(actualId, (envelope) => {
				controller.enqueue(encoder.encode(`data: ${JSON.stringify(envelope)}\n\n`));
			});
		},
		cancel(): void {
			unsubscribe?.();
		},
	});

	return new Response(stream, { headers: SSE_HEADERS });
}

// ── Pirate Radio Events ──────────────────────────────────────────────

/**
 * Streams intercepted pirate transmissions for an account as Server-Sent
 * Events: the buffered backlog immediately on connect, then each new push
 * live as it arrives. No subscribe-first step is needed — the server sends
 * `pirate_radio` to any account in range to intercept — same as crafting and
 * combat events.
 */
export function handlePirateRadioEvents(
	_req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Response {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	const actualId = playerIdOf(account);
	const encoder = new TextEncoder();
	let unsubscribe: (() => void) | undefined;

	const stream = new ReadableStream<Uint8Array>({
		start(controller): void {
			for (const envelope of ctx.pirateRadioStore.recent(actualId)) {
				controller.enqueue(encoder.encode(`data: ${JSON.stringify(envelope)}\n\n`));
			}
			unsubscribe = ctx.pirateRadioStore.subscribe(actualId, (envelope) => {
				controller.enqueue(encoder.encode(`data: ${JSON.stringify(envelope)}\n\n`));
			});
		},
		cancel(): void {
			unsubscribe?.();
		},
	});

	return new Response(stream, { headers: SSE_HEADERS });
}

/**
 * `GET /accounts/:playerId/observation/events` — Server-Sent Events stream of
 * `observation_update` pushes: the buffered backlog immediately on connect,
 * then each new push live as it arrives.
 *
 * Unlike crafting, combat and pirate radio, this feed requires a subscription:
 * the game server sends `observation_update` only while an observation watch
 * is active, and silently drops the watch when the ship leaves the POI. So
 * opening this stream subscribes the account if it isn't already, and
 * `ObservationSubscriptionKeeper` re-establishes the watch after each move for
 * as long as a subscriber is attached. The subscribe is awaited before the
 * stream opens: a failure comes back as 409 rather than as a stream that
 * silently never emits.
 *
 * Pass `?activeScan=true` to run an active sensor sweep, which resolves
 * cloaked contacts at the cost of being detectable. An already-running sweep
 * satisfies a subscriber that didn't ask for one.
 *
 * The events are the server's frames verbatim — `*_changed`/`*_departed`
 * pairs, not `GET .../observation`'s merged current view. Reach for this when
 * an arrival or a departure is the thing being acted on, since a merged view
 * cannot distinguish "left" from "was never here"; reach for the snapshot when
 * the question is only who is here now.
 */
export async function handleObservationEvents(
	req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	const actualId = playerIdOf(account);
	const activeScan = new URL(req.url).searchParams.get("activeScan") === "true";

	let release: () => void;
	try {
		release = await ctx.observationSubscriptions.acquire(actualId, account, activeScan);
	} catch (err) {
		return errorResponse(`Could not subscribe to the observation watch: ${errorMessage(err)}`, 409);
	}

	const encoder = new TextEncoder();
	let unsubscribe: (() => void) | undefined;

	const stream = new ReadableStream<Uint8Array>({
		start(controller): void {
			for (const envelope of ctx.observationEventsStore.recent(actualId)) {
				controller.enqueue(encoder.encode(`data: ${JSON.stringify(envelope)}\n\n`));
			}
			unsubscribe = ctx.observationEventsStore.subscribe(actualId, (envelope) => {
				controller.enqueue(encoder.encode(`data: ${JSON.stringify(envelope)}\n\n`));
			});
		},
		cancel(): void {
			unsubscribe?.();
			release();
		},
	});

	return new Response(stream, { headers: SSE_HEADERS });
}

/**
 * Run a unit of work for an account as cancellable, registered work.
 *
 * Anything long-running MUST go through here rather than just claiming the
 * account. `forceReleaseAccount` — used by `DELETE /accounts/:id/abort` and by
 * the combat reactor on combat entry — cancels through `executingGoals`; work
 * that only sits in `claimedAccounts` is invisible to it, so an abort reports
 * success while the goal keeps flying the ship. It is also what makes
 * `hasExecutingGoal` true on the dashboard.
 */
async function runCancellable<T>(
	ctx: HandlerContext,
	playerId: string,
	goalType: string,
	goalOptions: Record<string, unknown>,
	run: (signal: AbortSignal) => Promise<T>,
	callerSignal?: AbortSignal,
): Promise<T> {
	const controller = new AbortController();
	const onCallerGone = (): void => controller.abort();
	if (callerSignal?.aborted) controller.abort();
	callerSignal?.addEventListener("abort", onCallerGone, { once: true });
	const progress: ProgressRef = {
		goalType,
		goalOptions,
		completedSteps: [],
		remainingSteps: [],
	};
	const promise = run(controller.signal);

	const entry: ExecutingGoalEntry = {
		goalType,
		goalOptions,
		startedAt: new Date().toISOString(),
		controller,
		progress,
		promise,
	};
	ctx.executingGoals.set(playerId, entry);

	try {
		return await promise;
	} finally {
		callerSignal?.removeEventListener("abort", onCallerGone);
		releaseExecutingGoal(ctx.executingGoals, playerId, entry);
	}
}

/** How often the battle-log tail asks for new ticks. One game tick. */
const BATTLE_LOG_POLL_MS = 10_000;

/** The most ticks the game returns per battle-log page. */
const BATTLE_LOG_PAGE_SIZE = 200;

/**
 * Stream a battle's tick-by-tick log as Server-Sent Events.
 *
 * `battle/status` only reports other participants as percentages and only
 * answers for the asking account, so following a fight with N pilots means N
 * polls per tick. The battle log carries absolute hull, shield, zone, stance
 * and target for EVERY participant plus per-weapon attack rows, so one tail
 * describes the whole fight.
 *
 * Polled on demand rather than tailed in the background: it costs nothing when
 * nobody is watching, and a client that cares is by definition connected. The
 * cursor advances by tick, so a reconnecting client resumes with `sinceTick`
 * instead of replaying the fight.
 */
export function handleBattleLogEvents(
	req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Response {
	const account = resolveAccount(ctx, params["playerId"] ?? "");
	if (!account) {
		return errorResponse("Account not found", 404);
	}
	const actualId = playerIdOf(account);

	const url = new URL(req.url);
	const battleIdParam = url.searchParams.get("battleId") ?? undefined;
	const sinceTickParam = Number(url.searchParams.get("sinceTick"));
	let cursor = Number.isFinite(sinceTickParam) ? sinceTickParam : 0;

	const encoder = new TextEncoder();
	let timer: ReturnType<typeof setInterval> | undefined;
	let closed = false;

	const stream = new ReadableStream<Uint8Array>({
		start(controller): void {
			const send = (payload: unknown): void => {
				if (closed) return;
				controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
			};

			/**
			 * End the tail for real. Without this, a battle that finished kept the
			 * poll interval alive, so a client that stopped reading without closing
			 * its EventSource drew an extra battle.status/battle.log game query
			 * every ten seconds forever.
			 */
			const finish = (payload: unknown): void => {
				// The client may have left while a poll was in flight, which already
				// closed the stream.
				if (closed) return;
				send(payload);
				closed = true;
				if (timer) clearInterval(timer);
				timer = undefined;
				controller.close();
			};

			let polling = false;
			const poll = async (): Promise<void> => {
				// A slow poll must not overlap the next: both would send the same ticks.
				if (polling || closed) return;
				polling = true;
				try {
					const live = ctx.manager.getByPlayerId(actualId);
					if (!live) {
						finish({ type: "ended", reason: "account_disconnected" });
						return;
					}

					let battleId = battleIdParam;
					if (battleId === undefined) {
						const status = await live.commands.spacemolt_battle.status();
						battleId = (status.structuredContent as { battle_id?: string } | undefined)?.battle_id;
						if (battleId === undefined) return;
					}

					let body: { entries?: Array<{ tick?: number }>; status?: string } | undefined;
					let more = true;
					while (more && !closed) {
						const from = cursor;
						const page = (
							await live.commands.spacemolt_battle.log({
								id: battleId,
								tick_start: cursor,
								limit: BATTLE_LOG_PAGE_SIZE,
							})
						).structuredContent as (typeof body & { has_more?: boolean }) | undefined;
						body = page;
						for (const entry of page?.entries ?? []) {
							send({ type: "tick", battleId, entry });
							if (typeof entry.tick === "number" && entry.tick >= cursor) {
								cursor = entry.tick + 1;
							}
						}
						more = page?.has_more === true && cursor > from;
					}

					if (body?.status === "completed") {
						finish({ type: "ended", reason: "battle_completed", battleId });
					}
				} catch (err) {
					// A battle that has ended, or an account no longer in one, answers
					// with an error here. That is a normal end to the tail: say why,
					// then actually stop, rather than re-querying the game every tick
					// on behalf of a fight that is over.
					finish({ type: "error", message: errorMessage(err) });
				} finally {
					polling = false;
				}
			};

			// Flush a frame immediately. A stream that writes no bytes leaves the
			// response headers unsent, so a client waits on a connection that
			// looks dead until the first tick happens to produce output.
			send({ type: "open", battleId: battleIdParam ?? null, sinceTick: cursor });

			void poll();
			timer = setInterval(() => {
				void poll();
			}, BATTLE_LOG_POLL_MS);
		},
		cancel(): void {
			closed = true;
			if (timer) clearInterval(timer);
		},
	});

	return new Response(stream, { headers: SSE_HEADERS });
}

/**
 * Account id recorded for a batch job, which has no single owner.
 *
 * Deliberately not a player id: a batch spans accounts, and per-account
 * blocking is already handled inside the batch itself via `claimedAccounts`
 * and `runCancellable`, not through this record. The job row exists so a
 * caller can poll one id for the whole batch.
 */
const BATCH_JOB_OWNER = "*batch*";

/**
 * Start work as a background job and answer immediately with its id.
 *
 * The point of setpoint is that a caller should not have to hold a connection
 * open for work measured in minutes, or lose the answer when its own tooling
 * restarts. A submitted job survives both: the daemon keeps running it, and
 * `GET /jobs/:jobId` is a short, retryable read.
 *
 * Mirrors the async goal path, including registering the execution so
 * `forceReleaseAccount` can cancel it.
 */
function startJob<T>(
	ctx: HandlerContext,
	accountId: string,
	jobType: string,
	jobOptions: Record<string, unknown>,
	work: (signal: AbortSignal) => Promise<T>,
): Response {
	const job = ctx.jobManager.create(accountId, jobType, jobOptions);
	try {
		const controller = new AbortController();
		const progress: ProgressRef = {
			goalType: jobType,
			goalOptions: jobOptions,
			completedSteps: [],
			remainingSteps: [],
		};
		const promise = work(controller.signal)
			.then((result) => {
				ctx.jobManager.complete(job.jobId, result as GoalResult);
			})
			.catch((err: unknown) => {
				const message = errorMessage(err);
				log.error(`[${accountId}] Async job ${job.jobId} (${jobType}) failed: ${message}`);
				ctx.jobManager.fail(job.jobId, message);
			});
		ctx.jobManager.registerExecution(job.jobId, controller, progress, promise);
	} catch (err) {
		ctx.jobManager.fail(job.jobId, errorMessage(err));
		return errorResponse(`${jobType} setup failed: ${errorMessage(err)}`, 500);
	}
	return jsonResponse({ job_id: job.jobId }, 202);
}

/**
 * The 409 checks a fleet operation runs on its leader, shared by the sync and
 * async entry points so the two cannot drift apart.
 */
function leaderBusyResponse(ctx: HandlerContext, leaderId: string): Response | undefined {
	if (ctx.loopManager.isRunning(leaderId)) {
		return errorResponse("A loop is running on the leader account. Stop it first.", 409);
	}
	if (ctx.jobManager.isRunning(leaderId)) {
		return errorResponse("An async job is already running on the leader account.", 409);
	}
	if (ctx.executingGoals.has(leaderId)) {
		return errorResponse("A goal is already executing on the leader account.", 409);
	}
	if (ctx.claimedAccounts.has(leaderId)) {
		return errorResponse("Another request for the leader account is in flight.", 409);
	}
	return fleeingResponse(ctx, leaderId);
}

/**
 * An AbortSignal that fires when either input does.
 *
 * A batch has two reasons to stop: the whole batch was aborted, or this one
 * account was released on its own. Both must reach the goal.
 */
function anySignal(signals: AbortSignal[]): AbortSignal {
	const controller = new AbortController();
	for (const signal of signals) {
		if (signal.aborted) {
			controller.abort();
			break;
		}
		signal.addEventListener("abort", () => controller.abort(), { once: true });
	}
	return controller.signal;
}

/** Parse and validate a batch body, shared by the sync and async handlers. */
function parseBatchBody(
	body: unknown,
): { playerIds: string[]; type: string; options: unknown } | { error: string } {
	const { playerIds, type, options } = (body ?? {}) as Record<string, unknown>;
	if (
		!Array.isArray(playerIds) ||
		playerIds.length === 0 ||
		playerIds.some((entry) => typeof entry !== "string")
	) {
		return { error: "playerIds is required (non-empty array of player ids or usernames)" };
	}
	if (typeof type !== "string") {
		return { error: "type is required (goal type)" };
	}
	return { playerIds: playerIds as string[], type, options };
}

/** Parse and validate a fleet-move body, shared by the sync and async handlers. */
function parseFleetMoveBody(body: unknown): { options: FleetMoveOptions } | { error: string } {
	const { systemId, poiId, baseId, refuel, repair, maxWaitMs } = (body ?? {}) as Record<
		string,
		unknown
	>;
	if (typeof systemId !== "string" || typeof poiId !== "string") {
		return { error: "systemId and poiId are required (strings)" };
	}
	// Refuelling and repairing require a station. Asking for either without a
	// baseId cannot be satisfied, and answering once here beats failing every
	// member individually for not being docked somewhere it was never sent.
	if ((refuel === true || repair === true) && typeof baseId !== "string") {
		return { error: "refuel and repair require baseId — there is nowhere to dock without one" };
	}
	return {
		options: {
			systemId,
			poiId,
			...(typeof baseId === "string" ? { baseId } : {}),
			...(typeof refuel === "boolean" ? { refuel } : {}),
			...(typeof repair === "boolean" ? { repair } : {}),
			...(typeof maxWaitMs === "number" ? { maxWaitMs } : {}),
		},
	};
}

// ── Fleet ───────────────────────────────────────────────────────────

/**
 * Reconcile the game fleet led by this account to an exact membership.
 *
 * Claims only the LEADER. Members are never claimed or released — a member
 * already working is reported as busy in its own subject and left alone.
 */
export async function handleEnsureFleet(
	req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const account = resolveAccount(ctx, params["playerId"] ?? "");
	if (!account) {
		return errorResponse(`Account not found: ${params["playerId"]}`, 404);
	}
	const leaderId = playerIdOf(account);

	const busy = leaderBusyResponse(ctx, leaderId);
	if (busy) return busy;
	// Claimed synchronously, before any await, for the same reason goal
	// submission claims here: two concurrent requests must not both pass.
	ctx.claimedAccounts.add(leaderId);

	try {
		let body: unknown;
		try {
			body = await req.json();
		} catch {
			return errorResponse("Invalid JSON body", 400);
		}

		const members = (body as { members?: unknown })?.members;
		if (!Array.isArray(members) || members.some((m) => typeof m !== "string")) {
			return errorResponse("members is required (array of player ids or usernames)", 400);
		}

		const result = await runCancellable(
			ctx,
			leaderId,
			"ensure-fleet",
			{ members },
			(signal) =>
				ensureFleet(
					makeLibGoalContext(resolveLiveAccount(ctx, leaderId), signal),
					makeFleetAccess(ctx as unknown as FleetAccessDeps),
					{ members: members as string[] },
				),
			req.signal,
		);
		return jsonResponse(result);
	} catch (err) {
		log.error(`[${leaderId}] ensure-fleet failed: ${errorMessage(err)}`);
		return errorResponse(`ensure-fleet failed: ${errorMessage(err)}`, 500);
	} finally {
		ctx.claimedAccounts.delete(leaderId);
	}
}

/**
 * Move the fleet this account leads, then bring every member to readiness.
 *
 * Claims only the leader, like ensure-fleet: members are carried by the game's
 * own fleet movement, not commanded individually.
 */
export async function handleFleetMove(
	req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const account = resolveAccount(ctx, params["playerId"] ?? "");
	if (!account) {
		return errorResponse(`Account not found: ${params["playerId"]}`, 404);
	}
	const leaderId = playerIdOf(account);

	const busyLeader = leaderBusyResponse(ctx, leaderId);
	if (busyLeader) return busyLeader;
	ctx.claimedAccounts.add(leaderId);

	try {
		let body: unknown;
		try {
			body = await req.json();
		} catch {
			return errorResponse("Invalid JSON body", 400);
		}

		const parsed = parseFleetMoveBody(body);
		if ("error" in parsed) return errorResponse(parsed.error, 400);
		const moveOptions = parsed.options;

		const result = await runCancellable(
			ctx,
			leaderId,
			"fleet-move",
			moveOptions as unknown as Record<string, unknown>,
			(signal) =>
				fleetMove(
					makeLibGoalContext(resolveLiveAccount(ctx, leaderId), signal),
					makeFleetAccess(ctx as unknown as FleetAccessDeps),
					moveOptions,
				),
			req.signal,
		);
		return jsonResponse(result);
	} catch (err) {
		log.error(`[${leaderId}] fleet-move failed: ${errorMessage(err)}`);
		return errorResponse(`fleet-move failed: ${errorMessage(err)}`, 500);
	} finally {
		ctx.claimedAccounts.delete(leaderId);
	}
}

/**
 * Record that an external combat driver is alive for this account.
 *
 * Deliberately a heartbeat rather than a command count: the most common tick in
 * a well-fought battle is one where the driver holds and lets auto-fire
 * resolve, so "sent no command" is not evidence of a dead driver. A driver
 * pings this every tick it is alive, whether or not it acted.
 */
export function handleCombatHeartbeat(
	_req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Response {
	const account = resolveAccount(ctx, params["playerId"] ?? "");
	if (!account) {
		return errorResponse(`Account not found: ${params["playerId"]}`, 404);
	}
	const playerId = playerIdOf(account);
	ctx.combatHeartbeats?.beat(playerId);
	return jsonResponse({ playerId, acknowledgedAt: new Date().toISOString() });
}

/**
 * Cancel a running job by id.
 *
 * The account-scoped abort reaches goals and fleet operations through the
 * account they run on. A batch spans accounts, so this is the only handle on
 * it — hence an id-based route rather than only the per-account one.
 */
export function handleAbortJob(_req: Request, params: RouteParams, ctx: HandlerContext): Response {
	const jobId = params["jobId"];
	if (!jobId) return errorResponse("Missing jobId", 400);

	const record = ctx.jobManager.get(jobId);
	if (!record) return errorResponse(`Job not found: ${jobId}`, 404);

	// Idempotent: cancelling a job that already finished is not an error, it is
	// a caller and a daemon that raced, and the caller got the outcome it wanted.
	const aborted = ctx.jobManager.abort(jobId);
	if (!aborted) {
		return jsonResponse({ jobId, aborted: false, status: record.status });
	}
	log.info(`[${record.accountId}] Job ${jobId} (${record.goalType ?? "?"}) aborted by request`);
	return jsonResponse({ jobId, aborted: true });
}

// ── Batch goals ─────────────────────────────────────────────────────

/**
 * Run one goal across several accounts and answer once, keyed by player id.
 *
 * Accounts are independent and `@spacemolt/lib` serialises mutations per
 * account, so these run concurrently rather than one round trip at a time —
 * which is the entire point for a caller driving dozens of ships.
 *
 * An account already busy is reported and skipped, never preempted, matching
 * the rest of the fleet surface. Each account's result carries its own
 * ticksUsed, so a caller can see which one paced the batch.
 */
/**
 * Run one goal across many accounts. Shared by the sync and async entry points
 * so their behaviour cannot drift.
 */
export async function runBatchGoal(
	ctx: HandlerContext,
	playerIds: string[],
	type: string,
	options: unknown,
	signal?: AbortSignal,
): Promise<FleetOperationResult> {
	const accounts: Record<string, GoalResult> = {};
	const started = new Set<string>();

	const runOne = async (idOrName: string): Promise<[string, GoalResult] | undefined> => {
		if (signal?.aborted === true) {
			return [
				idOrName,
				{ success: false, message: "aborted", alreadySatisfied: false, ticksUsed: 0 },
			];
		}
		const account = resolveAccount(ctx, idOrName);
		if (!account) {
			return [
				idOrName,
				{ success: false, message: "not_connected", alreadySatisfied: false, ticksUsed: 0 },
			];
		}
		const playerId = playerIdOf(account);
		// The same ship named twice, by id and by name: its one run answers for
		// both, rather than the second reporting it busy with the first.
		if (started.has(playerId)) return undefined;
		started.add(playerId);

		const busy = makeFleetAccess(ctx as unknown as FleetAccessDeps).busyReason(playerId);
		if (busy !== undefined) {
			return [playerId, { success: false, message: busy, alreadySatisfied: false, ticksUsed: 0 }];
		}
		if (ctx.claimedAccounts.has(playerId)) {
			return [
				playerId,
				{ success: false, message: "busy:claimed", alreadySatisfied: false, ticksUsed: 0 },
			];
		}
		ctx.claimedAccounts.add(playerId);

		try {
			const goalOptions = (options ?? {}) as Record<string, unknown>;
			const goal = createGoal(type, goalOptions);
			const resolveMember = resolveLiveAccount(ctx, playerId);
			const result = await runCancellable(ctx, playerId, type, goalOptions, (perAccount) =>
				withAccountLogging(resolveMember, async () => {
					const either = signal === undefined ? perAccount : anySignal([signal, perAccount]);
					const memberCtx = makeLibGoalContext(resolveMember, either);
					// Live only if the cache is stale, as for a single goal.
					await memberCtx.refreshState();
					if (either.aborted) return failed("aborted", 0);
					return goal.execute(memberCtx);
				}),
			);
			return [playerId, result];
		} catch (err) {
			log.error(`[${playerId}] batch goal ${type} failed: ${errorMessage(err)}`);
			return [
				playerId,
				{ success: false, message: errorMessage(err), alreadySatisfied: false, ticksUsed: 0 },
			];
		} finally {
			// Freed as each ship finishes, not when the slowest one does.
			ctx.claimedAccounts.delete(playerId);
		}
	};

	for (const entry of await Promise.all(playerIds.map(runOne))) {
		if (entry !== undefined) accounts[entry[0]] = entry[1];
	}

	const ticks = Object.values(accounts).reduce((sum, r) => sum + r.ticksUsed, 0);
	return fleetOperation(accounts, ticks);
}

export async function handleBatchGoal(
	req: Request,
	_params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return errorResponse("Invalid JSON body", 400);
	}
	const parsed = parseBatchBody(body);
	if ("error" in parsed) return errorResponse(parsed.error, 400);
	// A caller that hung up gets no answer, so the work stops with it, as a sync
	// goal's does. The async route is for work that should outlive the request.
	return jsonResponse(
		await runBatchGoal(ctx, parsed.playerIds, parsed.type, parsed.options, req.signal),
	);
}

/**
 * Async sibling of `handleEnsureFleet`. Answers 202 with a job id; poll
 * `GET /jobs/:jobId`.
 */
export async function handleEnsureFleetAsync(
	req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const account = resolveAccount(ctx, params["playerId"] ?? "");
	if (!account) {
		return errorResponse(`Account not found: ${params["playerId"]}`, 404);
	}
	const leaderId = playerIdOf(account);

	const busy = leaderBusyResponse(ctx, leaderId);
	if (busy) return busy;

	// Claim synchronously, before the first await. Without this the body read
	// below is a window in which a second submission passes the same checks and
	// starts a second job on one leader — two navigate chains interleaving on
	// one ship. Released once startJob's job record becomes the durable marker.
	ctx.claimedAccounts.add(leaderId);
	try {
		return await submit();
	} catch (err) {
		log.error(`[${leaderId}] ensure-fleet submission failed: ${errorMessage(err)}`);
		return errorResponse(`ensure-fleet failed: ${errorMessage(err)}`, 500);
	} finally {
		ctx.claimedAccounts.delete(leaderId);
	}

	async function submit(): Promise<Response> {
		let body: unknown;
		try {
			body = await req.json();
		} catch {
			return errorResponse("Invalid JSON body", 400);
		}
		const members = (body as { members?: unknown })?.members;
		if (!Array.isArray(members) || members.some((m) => typeof m !== "string")) {
			return errorResponse("members is required (array of player ids or usernames)", 400);
		}

		return startJob(ctx, leaderId, "ensure-fleet", { members }, (signal) =>
			ensureFleet(
				makeLibGoalContext(resolveLiveAccount(ctx, leaderId), signal),
				makeFleetAccess(ctx as unknown as FleetAccessDeps),
				{ members: members as string[] },
			),
		);
	}
}

/**
 * Async sibling of `handleFleetMove`. The one that most needs it: a
 * region-crossing move of a large fleet runs for many minutes, which is longer
 * than a caller should hold a connection open for.
 */
export async function handleFleetMoveAsync(
	req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const account = resolveAccount(ctx, params["playerId"] ?? "");
	if (!account) {
		return errorResponse(`Account not found: ${params["playerId"]}`, 404);
	}
	const leaderId = playerIdOf(account);

	const busy = leaderBusyResponse(ctx, leaderId);
	if (busy) return busy;

	// Claim synchronously, before the first await. Without this the body read
	// below is a window in which a second submission passes the same checks and
	// starts a second job on one leader — two navigate chains interleaving on
	// one ship. Released once startJob's job record becomes the durable marker.
	ctx.claimedAccounts.add(leaderId);
	try {
		return await submit();
	} catch (err) {
		log.error(`[${leaderId}] fleet-move submission failed: ${errorMessage(err)}`);
		return errorResponse(`fleet-move failed: ${errorMessage(err)}`, 500);
	} finally {
		ctx.claimedAccounts.delete(leaderId);
	}

	async function submit(): Promise<Response> {
		let body: unknown;
		try {
			body = await req.json();
		} catch {
			return errorResponse("Invalid JSON body", 400);
		}
		const parsed = parseFleetMoveBody(body);
		if ("error" in parsed) return errorResponse(parsed.error, 400);

		return startJob(
			ctx,
			leaderId,
			"fleet-move",
			parsed.options as unknown as Record<string, unknown>,
			(signal) =>
				fleetMove(
					makeLibGoalContext(resolveLiveAccount(ctx, leaderId), signal),
					makeFleetAccess(ctx as unknown as FleetAccessDeps),
					parsed.options,
				),
		);
	}
}

/** Async sibling of `handleBatchGoal`. */
export async function handleBatchGoalAsync(
	req: Request,
	_params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	let body: unknown;
	try {
		body = await req.json();
	} catch {
		return errorResponse("Invalid JSON body", 400);
	}
	const parsed = parseBatchBody(body);
	if ("error" in parsed) return errorResponse(parsed.error, 400);

	return startJob(
		ctx,
		BATCH_JOB_OWNER,
		`batch:${parsed.type}`,
		{ playerIds: parsed.playerIds, type: parsed.type, options: parsed.options },
		(signal) => runBatchGoal(ctx, parsed.playerIds, parsed.type, parsed.options, signal),
	);
}

/**
 * `GET /accounts/:playerId/market/events` — Server-Sent Events stream of
 * `market_update` pushes: the buffered backlog (last 50) immediately on
 * connect, then each new push live as it arrives.
 *
 * The game only sends market updates while a subscription is active, and the
 * subscription belongs to the station the ship is docked at — it lapses on
 * undock. So opening this stream subscribes if the account is docked, and
 * `MarketSubscriptionKeeper` re-subscribes on each dock while a subscriber is
 * attached. An account opened while undocked gets a stream that starts
 * emitting at its next dock; a subscribe that fails while docked comes back as
 * 409 rather than as a stream that silently never emits.
 *
 * Each event is the server's frame verbatim. It reports price levels, not
 * orders: no order IDs and no fill events.
 */
export async function handleMarketEvents(
	_req: Request,
	params: RouteParams,
	ctx: HandlerContext,
): Promise<Response> {
	const playerId = params["playerId"];
	if (!playerId) {
		return errorResponse("Missing playerId", 400);
	}

	const account = resolveAccount(ctx, playerId);
	if (!account) {
		return errorResponse("Account not found", 404);
	}

	const actualId = playerIdOf(account);

	let release: () => void;
	try {
		release = await ctx.marketSubscriptions.acquire(actualId, account);
	} catch (err) {
		return errorResponse(`Could not subscribe to the station market: ${errorMessage(err)}`, 409);
	}

	const encoder = new TextEncoder();
	let unsubscribe: (() => void) | undefined;

	const stream = new ReadableStream<Uint8Array>({
		start(controller): void {
			// Already serialized on receipt — see marketEventsStore in index.ts.
			for (const json of ctx.marketEventsStore.recent(actualId)) {
				controller.enqueue(encoder.encode(`data: ${json}\n\n`));
			}
			unsubscribe = ctx.marketEventsStore.subscribe(actualId, (json) => {
				controller.enqueue(encoder.encode(`data: ${json}\n\n`));
			});
		},
		cancel(): void {
			unsubscribe?.();
			release();
		},
	});

	return new Response(stream, { headers: SSE_HEADERS });
}
