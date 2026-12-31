import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	CombatEnvelope,
	CombatNotificationType,
	CraftingUpdateEvent,
	LoopType,
	MarketUpdateEnvelope,
	MarketUpdateEvent,
	ObservationUpdateEnvelope,
	ObservationUpdateEvent,
	PirateRadioEnvelope,
	PirateRadioEvent,
} from "@setpoint/protocol";
import {
	type GameState,
	type NotificationPayloads,
	STATE_SECTIONS,
	SpacemoltClient,
	type StateSection,
} from "@spacemolt/lib";
import { GameCallGate } from "./accounts/game-call-gate.js";
import { parseLibConfig } from "./accounts/lib-config.js";
import { LibAccountManager } from "./accounts/lib-manager.js";
import { type LibManagedAccount, playerId as playerIdOf } from "./accounts/lib-types.js";
import { CombatHeartbeatStore } from "./combat/combat-heartbeat.js";
import { CombatModeStore } from "./combat/combat-mode-store.js";
import { CombatReactor } from "./combat/combat-reactor.js";
import { HazardModeStore } from "./combat/hazard-mode-store.js";
import { HazardReactor } from "./combat/hazard-reactor.js";
import {
	bindWithRetry,
	findIncumbent,
	readRelease,
	startStandbyControl,
	takeOverFrom,
} from "./lifecycle/handover.js";
import { Lifecycle } from "./lifecycle/lifecycle.js";
import type { ExecutingGoalEntry } from "./server/account-release.js";
import { startGoalJob } from "./server/goal-job.js";
import { createGoal } from "./server/goal-registry.js";
import { startServer } from "./server/index.js";
import type { JobManager } from "./server/job-manager.js";
import { startJobPruner } from "./server/job-pruner.js";
import { LoopManager } from "./server/loop-manager.js";
import { parseLoopOptions } from "./server/loop-options.js";
import { makeProjectingOnStateChange } from "./state/attach-projector.js";
import { BattleFeed } from "./state/battle-feed.js";
import { CraftingEventsStore } from "./state/crafting-events-store.js";
import { createDatabase } from "./state/database.js";
import { logDrift } from "./state/drift-logger.js";
import { type DriftSweep, startDriftSweep } from "./state/drift-sweep.js";
import { createEventBuffer } from "./state/event-buffer.js";
import { MarketSubscriptionKeeper } from "./state/market-subscription.js";
import { ObservationSubscriptionKeeper } from "./state/observation-subscription.js";
import { StateProjector } from "./state/projector.js";
import { diffGameState } from "./state/state-diff.js";
import { StateStore } from "./state/store.js";
import { errorMessage } from "./util/errors.js";
import { type LogLevel, createLogger, enableFileLogging, setLogLevel } from "./util/logger.js";
import { installCrashSafetyHandlers } from "./util/process-safety.js";

const VALID_LOG_LEVELS: ReadonlySet<string> = new Set(["debug", "info", "warn", "error"]);
const envLogLevel = process.env["SM_LOG_LEVEL"];
if (envLogLevel && VALID_LOG_LEVELS.has(envLogLevel)) {
	setLogLevel(envLogLevel as LogLevel);
}

const log = createLogger("main");

/**
 * Where the daemon keeps its state: `config/`, `data/` and `logs/`.
 *
 * Defaults to the checkout the code runs from. Set `SETPOINT_HOME` to run the
 * code from one directory and keep state in another — a deploy runs each
 * release from its own checkout while every release shares one home, so the
 * database, loop configs and the `daemon.log` that monitors watch stay put
 * across releases and through a handover between two of them.
 */
const SETPOINT_HOME = process.env["SETPOINT_HOME"] || join(import.meta.dir, "..");
const CONFIG_DIR = join(SETPOINT_HOME, "config");
const DB_PATH = join(SETPOINT_HOME, "data", "dispatcher.db");
const LOG_PATH = join(SETPOINT_HOME, "logs", "daemon.log");
const API_PORT = Number(process.env["SM_PORT"]) || 7580;

/** Read config/dispatcher.json, returning `{}` if it is missing or unreadable. */
async function readDispatcherConfig(): Promise<unknown> {
	try {
		return JSON.parse(await readFile(join(CONFIG_DIR, "dispatcher.json"), "utf-8"));
	} catch {
		return {};
	}
}

async function main(): Promise<void> {
	log.info("setpoint starting...");

	// Is another setpoint already serving? If so this process is its successor:
	// it connects every account in standby while the incumbent keeps working,
	// then asks it to hand over. See lifecycle/handover.ts.
	const lifecycle = new Lifecycle(readRelease(import.meta.dir));
	const incumbent = await findIncumbent(API_PORT);

	// Load config: Clerk API key (env wins) + optional owned-player filter.
	log.info(`Loading config from ${CONFIG_DIR}`);
	const libConfig = parseLibConfig(process.env, await readDispatcherConfig());

	// Initialize database and state
	const db = createDatabase(DB_PATH);
	const store = new StateStore(db);
	const projector = new StateProjector(store);

	// Keeps an observation watch alive for accounts with a live event-stream
	// subscriber. Declared before onStateChange, which re-establishes a watch the
	// server dropped on a move.
	const observationSubscriptions = new ObservationSubscriptionKeeper();
	// The same for market subscriptions, which the server drops on every undock.
	const marketSubscriptions = new MarketSubscriptionKeeper();

	// Project every lib state change into SQLite, then log the changed sections.
	const projectOnChange = makeProjectingOnStateChange(projector);
	let server: ReturnType<typeof startServer> | undefined;
	const onStateChange = (
		playerId: string,
		changed: StateSection[],
		account: LibManagedAccount,
	): void => {
		// In standby the incumbent still owns the mirror and the log; writing both
		// from two processes for the length of the overlap only doubles them.
		// It ends when this process starts serving, not at READY: from then on the
		// mirror and the streams are its own to keep current.
		if (lifecycle.phase === "standby" && server === undefined) return;
		projectOnChange(playerId, changed, account);
		// A move silently voids the account's observation watch server-side. Only
		// accounts with a live event-stream subscriber are affected; the keeper
		// returns immediately for everyone else.
		if (changed.includes("location")) {
			observationSubscriptions.resubscribeIfDropped(playerId, account);
			marketSubscriptions.resubscribeIfDropped(playerId, account);
		}
		log.info(`[${playerId}] State updated: ${changed.join(", ")}`);
	};

	// Log server-side state drift a refresh() reveals that no push notification
	// already applied — diagnostic data for deciding which lib notification
	// types need wiring. See state/state-diff.ts and state/drift-logger.ts.
	const onDrift = (
		playerId: string,
		before: Readonly<GameState>,
		after: Readonly<GameState>,
		account: LibManagedAccount,
	): void => {
		logDrift({ playerId, username: account.id, drifts: diffGameState(before, after) });
	};

	// Buffers crafting_update pushes per account for GET /accounts/:id/crafting/events (SSE).
	const craftingEventsStore = new CraftingEventsStore();
	const onCraftingUpdate = (playerId: string, event: CraftingUpdateEvent): void => {
		craftingEventsStore.record(playerId, event);
	};

	// Buffers pirate_radio pushes per account for
	// GET /accounts/:id/pirate-radio/events (SSE). Like crafting, the server
	// sends these unprompted, so there is no subscription side to manage.
	const pirateRadioStore = createEventBuffer<PirateRadioEnvelope>();
	const onPirateRadio = (playerId: string, event: PirateRadioEvent): void => {
		pirateRadioStore.record(playerId, { receivedAt: new Date().toISOString(), event });
	};

	// Buffers observation_update pushes per account for
	// GET /accounts/:id/observation/events (SSE). Unlike the two above, the
	// server only sends these while a watch is subscribed, so the keeper
	// establishes one when a stream opens and re-establishes it after each move.
	// Buffers market_update pushes per account for
	// GET /accounts/:id/market/events (SSE), serialized once on receipt.
	// A push can carry a whole station's book — up to ~19KB of JSON — so
	// these are stored as the JSON the stream sends rather than as object
	// graphs several times that size, and the backlog keeps the default 50.
	// It was 500 at first: by 2026-10-25 that held 280MB of JSON across 36
	// accounts and was most of the daemon's 720MB resident memory.
	const marketEventsStore = createEventBuffer<string>();
	const onMarketUpdate = (playerId: string, event: MarketUpdateEvent): void => {
		const envelope: MarketUpdateEnvelope = { receivedAt: new Date().toISOString(), event };
		marketEventsStore.record(playerId, JSON.stringify(envelope));
	};

	const observationEventsStore = createEventBuffer<ObservationUpdateEnvelope>();
	const onObservationUpdate = (playerId: string, event: ObservationUpdateEvent): void => {
		observationEventsStore.record(playerId, { receivedAt: new Date().toISOString(), event });
	};

	// Per-account combat-response override (flee vs. externally-driven combat
	// logic) — loaded before the reactor and server both need it.
	const combatModeStore = await CombatModeStore.load(CONFIG_DIR);
	// Per-account response to POI hazards (game v0.687.0). See
	// combat/hazard-reactor.ts; built late, like the combat reactor.
	const hazardModeStore = await HazardModeStore.load(CONFIG_DIR);
	const hazardRef: { current: HazardReactor | undefined } = { current: undefined };
	// In memory only: a heartbeat asserts a driver process is alive right now,
	// so a value surviving a restart would be a lie about one that isn't.
	const combatHeartbeats = new CombatHeartbeatStore();

	// Combat detection (src/combat/) needs executingGoals/claimedAccounts —
	// otherwise built privately inside startServer() — and loopManager/
	// jobManager, which don't exist until startServer() returns. Constructed
	// here, up front, and shared into both startServer() and the CombatReactor
	// built just below it, rather than each building its own copy.
	const executingGoals: Map<string, ExecutingGoalEntry> = new Map();
	const claimedAccounts = new Set<string>();
	const combatEventsStore = createEventBuffer<CombatEnvelope>();

	// Late-bound: CombatReactor can't be constructed until after startServer()
	// returns (it needs loopManager/jobManager), but LibAccountManager's
	// onCombatUpdate callback must be registered before that — same ordering
	// already established for onStateChange/onCraftingUpdate above. Safe
	// because onCombatUpdate only ever *fires* during manager.connect(), which
	// runs after both startServer() and the reactorRef assignment below
	// complete. A mutable ref object (rather than a reassigned `let`) so
	// `onCombatUpdate`'s captured binding stays a plain `const`.
	const reactorRef: { current: CombatReactor | undefined } = { current: undefined };
	const onCombatUpdate = (
		playerId: string,
		type: CombatNotificationType,
		payload: NotificationPayloads[CombatNotificationType],
	): void => {
		reactorRef.current?.handle(playerId, type, payload);
	};

	// Holds game calls while the game has said to stop: an account
	// rate-limited, or the whole IP blocked. It holds every frame the lib
	// sends, through scheduleSend. See accounts/game-call-gate.ts.
	//
	// CONNECT_BATCH_SIZE: the game caps WebSocket connections at 100 a minute
	// per IP, and the lib's default batch of 100 per 65s sits right at it. After
	// a game restart, opens the server refused while it was coming back appear
	// to count too, and on 2026-11-23 the 100th reconnect in a minute was
	// refused. 90 leaves a margin; the gate releases held opens at the same
	// spacing the lib derives from it.
	const CONNECT_BATCH_SIZE = 90;
	const connectSpacingMs = Math.ceil(60_000 / CONNECT_BATCH_SIZE);
	const gameCallGate = new GameCallGate({ heldOpenSpacingMs: connectSpacingMs });

	// Create the lib client and account manager.
	//
	// connectRetry: a routine, recurring game-server restart or transient
	// network blip must not permanently strand an account — confirmed live on
	// 2026-07-14, when 5 accounts all dropped with an abnormal-closure (code
	// 1006) within the same ~30-minute window and were abandoned under the
	// lib's then-default of 8 retries (~8 minutes worst case), requiring a
	// manual reconnect. Set to a large-but-bounded budget (~3+ hours worst
	// case at the 60s backoff cap) rather than Number.POSITIVE_INFINITY (the
	// lib's own default as of @spacemolt/lib 7.x), so an account the game will
	// never take back is eventually given up on. Terminal closes (session_replaced, auth_timeout) are unaffected
	// — the client never retries those regardless of this budget.
	const client = new SpacemoltClient({
		clerkApiKey: libConfig.clerkApiKey,
		connectRetry: { maxRetries: 200, baseDelayMs: 2000, maxDelayMs: 60_000 },
		connectBatchSize: CONNECT_BATCH_SIZE,
		scheduleSend: gameCallGate.scheduleSend,
		scheduleOpen: gameCallGate.scheduleOpen,
		webSocketFactory: gameCallGate.webSocketFactory,
		// An initial connect refused as rate-limited fails here rather than as a
		// disconnect, so it is reported to the gate from this hook.
		onConnectionStage: (_account, _stage, error) => {
			if (error !== undefined) gameCallGate.noteConnectionClosed(error);
		},
	});
	// The fleet-wide battle feed behind GET /battles/events. One account holds
	// the subscription for all of them.
	const battleFeed: BattleFeed = new BattleFeed(() => manager.getAll());
	const manager: LibAccountManager = new LibAccountManager(client, libConfig, {
		onStateChange,
		onDrift,
		onCraftingUpdate,
		onCombatUpdate,
		onPirateRadio,
		onObservationUpdate,
		onMarketUpdate,
		onBattleFeedUpdate: (event, account) => battleFeed.handleUpdate(account, event),
		onReconnected: (account) => battleFeed.handleReconnected(account),
		gate: gameCallGate,
		onHazardWarning: (playerId, warning) => hazardRef.current?.handle(playerId, warning),
	});

	// Periodically force a refresh() across the whole fleet so idle accounts
	// (no goals/loops running) still get checked for drift, not just ones that
	// happen to trigger an opportunistic refresh. Started on activation: a
	// standby successor must not double the incumbent's traffic.
	let driftSweep: DriftSweep | undefined;
	let jobPruner: { stop: () => void } | undefined;
	let standbyControl: ReturnType<typeof Bun.serve> | undefined;

	/**
	 * Take over serving: bind the API port, recover jobs the previous process
	 * left running, and start the reactors, pruner and drift sweep. Everything
	 * here must run after any incumbent is gone — `startServer` builds the job
	 * manager, whose orphaned-job sweep would otherwise fail the incumbent's
	 * live jobs.
	 */
	const activate = async (): Promise<NonNullable<typeof server>> => {
		// Late-bound through reactorRef: the reactor cannot exist until the
		// server has produced the loop and job managers it depends on.
		const started = await bindWithRetry(() =>
			startServer({
				combatHeartbeats,
				isInCombat: (playerId: string) => reactorRef.current?.isInCombat(playerId) ?? false,
				port: API_PORT,
				manager,
				store,
				db,
				client,
				configDir: CONFIG_DIR,
				craftingEventsStore,
				combatEventsStore,
				pirateRadioStore,
				observationEventsStore,
				observationSubscriptions,
				marketEventsStore,
				marketSubscriptions,
				battleFeed,
				gameCallGate,
				hazardModeStore,
				combatModeStore,
				executingGoals,
				claimedAccounts,
				lifecycle,
			}),
		);
		server = started;
		log.info(`Dispatcher running on port ${started.port}. Press Ctrl+C to stop.`);

		// Bound job history: finished jobs past the retention window are deleted
		// in the background. See server/job-pruner.ts.
		jobPruner = startJobPruner(started.jobManager);
		driftSweep = startDriftSweep(manager);

		hazardRef.current = new HazardReactor({
			manager,
			loopManager: started.loopManager,
			jobManager: started.jobManager,
			executingGoals,
			configDir: CONFIG_DIR,
			combatEventsStore,
			hazardModeStore,
			isInCombat: (playerId: string) => reactorRef.current?.isInCombat(playerId) ?? false,
		});

		reactorRef.current = new CombatReactor({
			manager,
			loopManager: started.loopManager,
			jobManager: started.jobManager,
			executingGoals,
			configDir: CONFIG_DIR,
			combatEventsStore,
			combatModeStore,
			heartbeats: combatHeartbeats,
		});

		// A handover hands over: when a successor asks, stop and exit.
		lifecycle.onHandoverRequested(() => void shutdown({ handover: true }));
		return started;
	};

	// Graceful shutdown: stop loops and let in-flight HTTP requests drain
	// (bounded — see stopServerWithGracePeriod) BEFORE disconnecting accounts,
	// so a sync goal mid-request doesn't have its account's socket pulled out
	// from under it while still trying to finish normally.
	let shuttingDown = false;
	const shutdown = async ({ handover = false }: { handover?: boolean } = {}): Promise<void> => {
		// A second SIGINT/SIGTERM while the first shutdown is still draining must
		// not call server.stop() again — verified live that calling it while an
		// earlier unresolved call is pending never resolves (see
		// stopServerWithGracePeriod's doc comment), which would hang this second
		// call forever even though the first is still on track to exit.
		if (shuttingDown) return;
		shuttingDown = true;
		if (!handover) lifecycle.enterStopping();
		log.info(handover ? "Handing over to the successor..." : "Shutting down...");
		driftSweep?.stop();
		jobPruner?.stop();
		reactorRef.current?.stop();
		standbyControl?.stop(true);
		if (server) {
			try {
				await server.stop();
			} catch (err) {
				log.error(`Error while stopping the server: ${errorMessage(err)}`);
			}
		}
		manager.disconnectAll();
		db.close();
		log.info("Goodbye.");
		process.exit(0);
	};

	process.on("SIGINT", () => void shutdown());
	process.on("SIGTERM", () => void shutdown());

	if (incumbent === undefined) {
		// Nobody else is serving: start as today. The HTTP server comes up BEFORE
		// accounts connect, so health checks and state queries are live
		// immediately; each account's loops and jobs resume as soon as it
		// connects, not after the whole fleet does.
		const started = await activate();
		log.info("Connecting accounts in the background...");
		let ready = false;
		const becomeReady = (): void => {
			if (ready) return;
			ready = true;
			lifecycle.enterActive(manager.size);
			// Run one drift sweep pass as soon as the fleet is connected, instead
			// of waiting up to a full interval for the first scheduled pass.
			void driftSweep?.runOnce();
		};
		connectAccounts(manager, store, started, CONFIG_DIR, { onStalled: becomeReady })
			.then(becomeReady)
			.catch((err) => {
				log.error(`Background account connection failed: ${errorMessage(err)}`);
			});
		return;
	}

	// Successor: connect every account alongside the incumbent (the game allows
	// several connections per account since v0.707), then take over. The
	// incumbent keeps serving throughout, so the visible gap is the cutover
	// itself — seconds — rather than the minutes a fleet connect takes.
	lifecycle.enterStandby(incumbent.pid);
	standbyControl = startStandbyControl(API_PORT + 1, () => ({
		...lifecycle.status(),
		accounts: manager.size,
	}));
	// Set at the cutover, for accounts that only connect after it.
	const resumeRef: { current: ((account: LibManagedAccount) => void) | undefined } = {
		current: undefined,
	};
	let connectDone = false;
	let markStalled = (): void => {};
	const stalled = new Promise<void>((resolve) => {
		markStalled = resolve;
	});
	const connecting = connectAccounts(manager, store, undefined, CONFIG_DIR, {
		onStalled: () => markStalled(),
		onAccountReady: (account) => resumeRef.current?.(account),
	}).finally(() => {
		connectDone = true;
	});
	try {
		await Promise.race([connecting, stalled]);
	} catch (err) {
		log.error(`Standby connect failed: ${errorMessage(err)} — the incumbent keeps serving`);
		void shutdown();
		return;
	}
	connecting.catch((err: unknown) => {
		log.error(`Connecting the remaining accounts failed: ${errorMessage(err)}`);
	});
	const current = await findIncumbent(API_PORT);
	const refusal = standbyShortfall(manager.size, current?.accounts);
	if (refusal !== undefined) {
		log.error(`Not taking over: ${refusal}. The incumbent keeps serving.`);
		void shutdown();
		return;
	}
	log.info(`Standby holds ${manager.size} account(s); asking the incumbent to hand over`);
	await takeOverFrom(API_PORT, incumbent);
	standbyControl.stop(true);
	standbyControl = undefined;

	// The incumbent went on accepting settings and new accounts while this
	// process connected, so what was read at startup may be out of date.
	await Promise.all([combatModeStore.reload(), hazardModeStore.reload()]);

	// The incumbent may have queued a command for the next tick just before it
	// stopped, and until that has run the game refuses any other mutation on
	// the account, whoever sends it. Hold every account's mutations from the
	// moment this daemon starts serving until its re-read below says it is
	// clear (see GameCallGate.holdAfterHandover).
	const releaseReread = new Map<string, () => void>();
	for (const account of manager.getAll()) {
		const playerId = playerIdOf(account);
		const reread = new Promise<void>((resolve) => releaseReread.set(playerId, resolve));
		gameCallGate.holdAfterHandover(playerId, account, reread);
	}
	// Until its own loop or job is running again, new work is turned away.
	lifecycle.awaitResume(releaseReread.keys());

	const started = await activate();
	const resumer = await makeResumer(manager, store, started, CONFIG_DIR);
	const resumeLate = (account: LibManagedAccount): void => resumer.resume(account);
	resumeRef.current = resumeLate;
	// Standby's caches took the server's pushes but not the results of commands
	// the incumbent sent, so a ship the incumbent moved can still be cached
	// where it was. Re-read every account before anything acts on that state,
	// and resume each as soon as its own re-read is in.
	const takeUp = async (account: LibManagedAccount): Promise<void> => {
		const playerId = playerIdOf(account);
		try {
			await account.refresh();
		} catch (err) {
			log.warn(`[${playerId}] Handover re-read failed: ${errorMessage(err)}`);
		} finally {
			releaseReread.get(playerId)?.();
		}
		projectOnChange(playerId, [...STATE_SECTIONS], account);
		observationSubscriptions.resubscribeIfDropped(playerId, account);
		marketSubscriptions.resubscribeIfDropped(playerId, account);
		resumer.resume(account);
		lifecycle.resumed(playerId);
	};
	const held = manager.getAll();
	log.info(`Re-reading ${held.length} account(s) after the handover`);
	// A read waits minutes for an account that is reconnecting, so those are
	// left to finish in their own time rather than holding up the rest.
	const up = held.filter((account) => account.authenticated !== false);
	for (const account of held) if (!up.includes(account)) void takeUp(account);
	await forEachLimited(up, REREAD_CONCURRENCY, takeUp);
	log.info("Handover re-read complete");
	lifecycle.enterActive(manager.size);

	// Accounts added to the allowlist while this process was connecting, and
	// any it could not connect then.
	const known = new Set(libConfig.filter?.usernames?.map((name) => name.toLowerCase()) ?? []);
	const wanted = parseLibConfig(process.env, await readDispatcherConfig()).filter?.usernames ?? [];
	for (const username of wanted) {
		if (manager.getByUsername(username) !== undefined) continue;
		// Still being retried by the fleet connect.
		if (!connectDone && known.has(username.toLowerCase())) continue;
		try {
			resumeLate(await manager.connectOne(username));
			log.info(`[${username}] Connected after the handover`);
		} catch (err) {
			log.warn(`[${username}] Not connected after the handover: ${errorMessage(err)}`);
		}
	}
	await connecting.catch(() => {});
	resumer.finish();
}

/** How many accounts are re-read at once after a handover. */
const REREAD_CONCURRENCY = 8;

/** Run `work` over `items`, at most `limit` at a time. */
async function forEachLimited<T>(
	items: readonly T[],
	limit: number,
	work: (item: T) => Promise<void>,
): Promise<void> {
	const queue = [...items];
	const worker = async (): Promise<void> => {
		for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
	};
	await Promise.all(Array.from({ length: limit }, worker));
}

/**
 * Why a standby holding `held` accounts should not replace an incumbent serving
 * `serving`, or undefined if it may. A few accounts can always be unreachable,
 * but a standby missing much of the fleet has something wrong with it, and
 * taking over would stop every ship it lacks.
 */
export function standbyShortfall(held: number, serving: number | undefined): string | undefined {
	if (serving === undefined || serving === 0) return undefined;
	if (held > 0 && serving - held <= Math.max(3, serving * 0.1)) return undefined;
	return `standby holds ${held} account(s) and the incumbent serves ${serving}`;
}

type LoopConfigEntry = Awaited<ReturnType<typeof LoopManager.loadLoopConfigs>>[number];

/**
 * Connect all owned accounts, resuming each one's persisted loop and any
 * interrupted async jobs as soon as THAT account finishes connecting — not
 * after the whole fleet does. A large fleet's connect is rate-limited by the
 * server's per-IP WS-connection cap and can take minutes; gating resume on
 * the entire batch left an already-connected account idle for the rest of
 * that window for no reason. Runs in the background so the HTTP server can
 * serve health/queries while accounts come online.
 */
/**
 * How the startup connect retries when the fleet-wide connect fails before a
 * single account came up. Exported for tests, which pass a no-op sleep.
 */
export interface ConnectRetryOptions {
	initialDelayMs?: number;
	maxDelayMs?: number;
	sleep?: (ms: number) => Promise<void>;
	/**
	 * Called once if no further account has connected for `stallMs` while some
	 * are still being tried. The lib retries a refused account for hours, and
	 * one such account must not keep the rest of the fleet waiting.
	 */
	onStalled?: () => void;
	stallMs?: number;
	/** Called for every account as it connects, resumed or not. */
	onAccountReady?: (account: LibManagedAccount) => void;
}

/** Longer than the lib's 65s pause between connect batches, so a pause is not taken for a stall. */
const CONNECT_STALL_MS = 180_000;

export async function connectAccounts(
	manager: LibAccountManager,
	store: StateStore,
	server: { loopManager: LoopManager; jobManager: JobManager } | undefined,
	configDir: string,
	{
		initialDelayMs = 15_000,
		maxDelayMs = 300_000,
		sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
		onStalled,
		stallMs = CONNECT_STALL_MS,
		onAccountReady: onReady,
	}: ConnectRetryOptions = {},
): Promise<void> {
	// No server means standby: connect, but resume nothing — the incumbent is
	// still running every loop and job. They are resumed at cutover by
	// resumeConnectedAccounts.
	const resumer = server ? await makeResumer(manager, store, server, configDir) : undefined;

	let connectedCount = 0;
	let stallTimer: ReturnType<typeof setTimeout> | undefined;
	const onAccountReady = (account: LibManagedAccount): void => {
		connectedCount++;
		resumer?.resume(account);
		onReady?.(account);
		if (onStalled === undefined) return;
		clearTimeout(stallTimer);
		stallTimer = setTimeout(() => {
			log.warn(
				`No account has connected for ${Math.round(stallMs / 1000)}s; going on with ${connectedCount} while the rest are retried`,
			);
			onStalled();
		}, stallMs);
	};

	// The fleet-wide connect starts by listing owned accounts over HTTP, and that
	// fails outright while the game is restarting for a deploy. A daemon that
	// gave up there would serve no accounts until someone restarted it — which
	// happened on 2026-10-13, when setpoint started inside a game deploy window.
	// Retry with backoff for as long as it takes, but only while nothing has
	// connected: a failure after some accounts came up is not a "game is down"
	// failure, and re-running the fleet connect over live sessions would fight
	// them.
	for (let delayMs = initialDelayMs; ; delayMs = Math.min(delayMs * 2, maxDelayMs)) {
		try {
			await manager.connect(onAccountReady);
			break;
		} catch (err) {
			if (connectedCount > 0) {
				clearTimeout(stallTimer);
				throw err;
			}
			log.warn(
				`Fleet connect failed before any account connected (${errorMessage(err)}); retrying in ${Math.round(delayMs / 1000)}s`,
			);
			await sleep(delayMs);
		}
	}
	clearTimeout(stallTimer);

	if (connectedCount === 0) {
		log.warn("No accounts connected at startup. The server is up; add accounts via the API.");
		return;
	}
	resumer?.finish();
}

/**
 * Resume persisted loops and interrupted jobs for every account a standby
 * successor already holds, at the moment it takes over.
 */
export async function resumeConnectedAccounts(
	manager: LibAccountManager,
	store: StateStore,
	server: { loopManager: LoopManager; jobManager: JobManager },
	configDir: string,
): Promise<void> {
	const resumer = await makeResumer(manager, store, server, configDir);
	for (const account of manager.getAll()) resumer.resume(account);
	resumer.finish();
}

/**
 * Per-account resume of persisted loops and interrupted async jobs, shared by
 * a cold start (resume each account as it connects) and a handover (resume
 * them all at cutover).
 */
async function makeResumer(
	manager: LibAccountManager,
	store: StateStore,
	server: { loopManager: LoopManager; jobManager: JobManager },
	configDir: string,
): Promise<{ resume: (account: LibManagedAccount) => void; finish: () => void }> {
	const loopConfigs = await LoopManager.loadLoopConfigs(configDir);
	const pendingLoopConfigs = new Map(loopConfigs.map((config) => [config.playerId, config]));
	if (pendingLoopConfigs.size > 0) {
		log.info(`Found ${pendingLoopConfigs.size} persisted loop config(s), resuming...`);
	}
	return {
		resume: (account) => {
			if (!account.player?.id) {
				// The client's own onAccountConnected listener already warns and
				// skips indexing for this case (see LibAccountManager's constructor)
				// — nothing to resume for an account that was never indexed.
				return;
			}
			const playerId = playerIdOf(account);
			logAccountState(account, store);
			void resumeJobsForAccount(server.jobManager, manager, playerId);
			const loopConfig = pendingLoopConfigs.get(playerId);
			if (loopConfig) {
				pendingLoopConfigs.delete(playerId);
				resumeLoopConfig(server.loopManager, manager, loopConfig);
			}
		},
		// What is left belongs to accounts that never connected.
		finish: () => {
			for (const config of pendingLoopConfigs.values()) {
				log.warn(`[${config.playerId}] Account not connected, skipping loop resume`);
			}
			const stranded = server.jobManager.failStranded();
			if (stranded > 0) log.warn(`Failed ${stranded} job(s) whose accounts did not connect`);
		},
	};
}

/** Log a one-line summary of an account's state as soon as it connects. */
function logAccountState(account: LibManagedAccount, store: StateStore): void {
	const state = store.getState(playerIdOf(account));
	if (!state) {
		log.warn(`[${account.id ?? "?"}] No state available`);
		return;
	}
	const player = state.player;
	const ship = state.ship;
	const location = state.location;
	log.info(
		`[${account.id ?? "?"}] ` +
			`Credits: ${player?.credits ?? "?"} | ` +
			`Ship: ${ship?.class_name ?? ship?.class_id ?? "?"} ` +
			`(Hull: ${ship?.hull ?? "?"}/${ship?.max_hull ?? "?"}, ` +
			`Fuel: ${ship?.fuel ?? "?"}/${ship?.max_fuel ?? "?"}) | ` +
			`Location: ${location?.system_name ?? "?"} - ${location?.poi_name ?? "space"} ` +
			`${location?.docked_at ? "(docked)" : "(undocked)"}`,
	);
}

/**
 * Re-queue any pending jobs for a single account.
 */
async function resumeJobsForAccount(
	jobManager: JobManager,
	manager: LibAccountManager,
	playerId: string,
): Promise<void> {
	const pendingJobs = jobManager.listPendingForAccount(playerId);
	if (pendingJobs.length === 0) return;

	const account = manager.getByPlayerId(playerId);
	if (!account) return;

	for (const job of pendingJobs) {
		if (!job.goalType || job.goalOptions === undefined) {
			jobManager.fail(job.jobId, "Daemon restarted before job completed");
			continue;
		}

		let goal: ReturnType<typeof createGoal>;
		try {
			goal = createGoal(job.goalType, job.goalOptions as Record<string, unknown>);
		} catch {
			jobManager.fail(job.jobId, "Failed to reconstruct goal for resumption");
			continue;
		}

		jobManager.requeue(job.jobId);
		startGoalJob(jobManager, {
			jobId: job.jobId,
			playerId,
			goalType: job.goalType,
			goalOptions: job.goalOptions as Record<string, unknown>,
			goal,
			// Resolve fresh from the manager on every access rather than closing over
			// `account` — a resumed job can outlive the connection it was resumed on.
			resolveLive: () => {
				const live = manager.getByPlayerId(playerId);
				if (!live) {
					throw new Error(`Account ${playerId} is no longer connected`);
				}
				return live;
			},
			refreshFirst: false,
		});

		log.info(`[${playerId}] Resumed async job ${job.jobId} (${job.goalType})`);
	}
}

/**
 * Start one persisted loop config on its (already-connected) account.
 * Shared by `connectAccounts`'s per-account resume and, directly, by tests.
 */
export function resumeLoopConfig(
	loopManager: LoopManager,
	manager: LibAccountManager,
	config: LoopConfigEntry,
): void {
	type StartFn = (
		playerId: string,
		options: never,
		resolveAccount: () => LibManagedAccount,
	) => unknown;

	const startMethodMap: Record<string, StartFn | undefined> = {
		mining: loopManager.startMiningLoop.bind(loopManager) as StartFn,
		"enhanced-mining": loopManager.startEnhancedMiningLoop.bind(loopManager) as StartFn,
		trading: loopManager.startTradingLoop.bind(loopManager) as StartFn,
		hauling: loopManager.startHaulingLoop.bind(loopManager) as StartFn,
		"storage-transfer": loopManager.startStorageTransferLoop.bind(loopManager) as StartFn,
		salvage: loopManager.startSalvageLoop.bind(loopManager) as StartFn,
		"tow-salvage": loopManager.startTowSalvageLoop.bind(loopManager) as StartFn,
		exploration: loopManager.startExplorationLoop.bind(loopManager) as StartFn,
		guard: loopManager.startGuardLoop.bind(loopManager) as StartFn,
		"roaming-salvage": loopManager.startRoamingSalvageLoop.bind(loopManager) as StartFn,
	};

	const startFn = startMethodMap[config.type];
	if (!startFn) {
		log.warn(`[${config.playerId}] Unknown loop type '${config.type}', skipping`);
		return;
	}

	try {
		(
			startFn as (
				pid: string,
				opts: Record<string, unknown>,
				resolveAccount: () => LibManagedAccount,
			) => unknown
		)(config.playerId, parseLoopOptions(config.type as LoopType, config.options), () => {
			const live = manager.getByPlayerId(config.playerId);
			if (!live) {
				throw new Error(`Account ${config.playerId} is no longer connected`);
			}
			return live;
		});
		log.info(`[${config.playerId}] Resumed ${config.type} loop`);
	} catch (err) {
		log.warn(`[${config.playerId}] Failed to resume ${config.type} loop: ${errorMessage(err)}`);
	}
}

// Side effects that belong to RUNNING the daemon, not to importing this module.
// `connectAccounts`/`resumeLoopConfig` are imported from here by tests; before
// this guard, that import turned on file logging for the whole test process and
// every subsequent test line was appended to the live logs/daemon.log that the
// operational sessions grep — fabricated goal activity in the real log.
if (import.meta.main) {
	// Writes to logs/daemon.log alongside stdout.
	enableFileLogging(LOG_PATH);
	installCrashSafetyHandlers(log);

	main().catch((err) => {
		log.error(`Fatal error: ${errorMessage(err)}`);
		process.exit(1);
	});
}
