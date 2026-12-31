import type {
	BattleFeedEntry,
	BattleFeedUpdateEvent,
	CloakedContact,
	CraftingUpdateEvent,
	MarketItem,
	MarketUpdateEvent,
	NotificationPayloads,
	ObservationUpdateEvent,
	ObservedArenaNpc,
	ObservedCreature,
	ObservedEmpireNpc,
	ObservedPirate,
	ObservedPlayer,
	ObservedPrize,
	ObservedRepeater,
	PirateRadioEvent,
} from "./game.js";

/** The outcome of executing a goal. */
export interface GoalResult {
	/** Whether the desired state was achieved. */
	success: boolean;
	/** Human-readable description of what happened. */
	message: string;
	/** Whether the goal was already satisfied before execution. */
	alreadySatisfied: boolean;
	/** Number of mutation actions consumed (each costs a tick). */
	ticksUsed: number;
}

/** Result of a single step within a compound goal. */
export interface StepResult {
	goalName: string;
	result: GoalResult;
}

/** Extended result for compound goals that execute multiple steps. */
export interface CompoundGoalResult extends GoalResult {
	/** Results from each step that was attempted. */
	steps: StepResult[];
}

/** Result of a single loop iteration. */
export interface IterationResult {
	iteration: number;
	result: GoalResult;
}

/** Extended result for goal loops that run multiple iterations. */
export interface LoopResult extends GoalResult {
	/** Results from each iteration that ran. */
	iterations: IterationResult[];
	/** Total number of iterations completed. */
	iterationCount: number;
}

/**
 * What a reconciling goal did to one subject it was asked to bring into line.
 *
 * `"none"` covers both "already correct" and "deliberately skipped" — the two
 * are distinguished by `ok` plus `message`, not by a separate action.
 */
export type ReconcileAction = "none" | "created" | "updated" | "removed";

/** Fields common to every reconciled subject, whether it succeeded or not. */
interface ReconcileSubjectBase {
	/**
	 * Whatever addresses this subject in the game — a `module_id`, a
	 * `player_id`, an `item_id`, a ship uuid. Stable enough to diff two runs.
	 */
	id: string;
	/** What sort of thing this is, so a generic consumer can render it. */
	kind: string;
	action: ReconcileAction;
	/** What was asked for. Keeps a stored result diagnosable without the original request. */
	desired?: Record<string, unknown>;
	after?: Record<string, unknown>;
}

/** A subject that reached the desired state (or was already there). */
export interface ReconcileSubjectOk extends ReconcileSubjectBase {
	ok: true;
	/** Why nothing was done, when `action` is `"none"` — e.g. "above half, reload would discard 4". */
	message?: string;
	before?: Record<string, unknown>;
}

/**
 * A subject that did NOT reach the desired state.
 *
 * `message` and `before` are both required, deliberately. A caller submitting a
 * reconcile request is usually working from its own model of the fleet, and the
 * likeliest reason a subject fails is that the model is wrong — the ship is
 * mid-transit, or is not where the caller believed it was. Returning a bare
 * reason code invites the caller to treat the failure as intentional and move
 * on; returning the state we actually observed forces the discrepancy into the
 * open and makes the caller reconcile against reality.
 *
 * So `before` carries what the ship/member/hold actually looked like at the
 * moment of failure (position, in-transit flag, docked base, current holder),
 * not merely the field that was wrong.
 */
export interface ReconcileSubjectFailed extends ReconcileSubjectBase {
	ok: false;
	/**
	 * A prefixed, machine-readable reason token (`cargo_full`, `not_at_poi`,
	 * `busy:mining-loop`, `ambiguous_ammo`) so a caller can branch without
	 * parsing prose.
	 */
	message: string;
	/** The state actually observed. Required — see above. */
	before: Record<string, unknown>;
}

/** One thing a reconciling goal acted on: a weapon, a fleet member, an item stack, a hull, a module slot. */
export type ReconcileSubject = ReconcileSubjectOk | ReconcileSubjectFailed;

/**
 * Result of a goal that reconciles many subjects toward a desired state.
 *
 * The invariant that matters: `success` is true only when EVERY subject is
 * `ok`, and `alreadySatisfied` only when every action is `"none"`. A goal that
 * fixed four of five guns cannot report success — which is the structural fix
 * for a partial reload reporting a clean result.
 *
 * Facts about the ship or fleet as a whole rather than any one subject (hold
 * capacity, the fleet's id, the hull left parked behind) go in `context`, not
 * smuggled into an unrelated subject.
 */
export interface ReconcileResult extends GoalResult {
	subjects: ReconcileSubject[];
	summary: { total: number; changed: number; unchanged: number; failed: number };
	context?: Record<string, unknown>;
}

/**
 * Result of an operation spanning several accounts — a fleet goal driven from
 * a leader, or one goal submitted across a batch. Keyed by `player_id`, so a
 * caller diffs it against the set it asked for.
 */
export interface FleetOperationResult extends GoalResult {
	accounts: Record<string, GoalResult | ReconcileResult>;
	summary: { total: number; succeeded: number; failed: number };
}

/** Status of a running (or previously run) loop, as exposed by the daemon's loop manager. */
export interface LoopStatus {
	type: string;
	startedAt: string;
	running: boolean;
	/** Message from the most recently completed iteration, updated while running. */
	lastStep?: string;
	/** When `lastStep` was recorded — a `running: true` loop with a stale `lastStepAt` is stalled, not dead. */
	lastStepAt?: string;
	/**
	 * Consecutive failed iterations as of the last one that finished. Zero once
	 * an iteration succeeds. Lets a consumer tell a loop that is failing from
	 * one that simply has not completed its first cycle yet — both report
	 * `running: true`, and before this the only difference was the absence of
	 * `lastStep`, which is also how a healthy first cycle looks.
	 */
	consecutiveFailures?: number;
	/** Message from the most recent failed iteration, including one that failed by throwing. */
	lastFailure?: string;
	/** When `lastFailure` was recorded. */
	lastFailureAt?: string;
	result?: LoopResult;
	/** Original API options (system IDs, etc.) for route visualization. */
	options?: Record<string, unknown>;
}

/**
 * Combat-response mode for an account. `"flee"` (the default) is setpoint's
 * built-in auto-flee response; `"external"` skips it entirely, leaving
 * combat decisions to code outside setpoint — the account is still released
 * from any running loop/goal on combat entry either way, so external combat
 * logic never has to fight a setpoint loop for control, only the built-in
 * flee response.
 */
export type CombatMode = "flee" | "external";

/** Current combat-mode setting for an account, as exposed by GET/PATCH /accounts/:playerId/combat-mode. */
export interface CombatModeStatus {
	playerId: string;
	mode: CombatMode;
}

/**
 * What setpoint does when a ship it is driving takes damage from a POI hazard
 * (game v0.687.0: radiation, tidal shear and the like dose hull every tick a
 * ship stays undocked at the POI, or on each mining action; the ship is lost at
 * zero hull).
 *
 * - `"retreat"` (the default): on the first hazard warning, stop setpoint's
 *   loop or goal on the ship and dock somewhere safe.
 * - `"tolerate"`: keep working while hull stays at or above `minHullPct`, then
 *   retreat. For a ship sent in deliberately — with repair kits aboard, say.
 * - `"external"`: never intervene; the ship's own driver handles hazards.
 *
 * Setpoint only ever acts on work it is running. A ship with no setpoint loop,
 * goal or job is left alone in every mode.
 */
export type HazardMode = "retreat" | "tolerate" | "external";

/** Current hazard-mode setting for an account, as exposed by GET/PATCH /accounts/:playerId/hazard-mode. */
export interface HazardModeStatus {
	playerId: string;
	mode: HazardMode;
	/** Present for `"tolerate"`: the hull percentage below which setpoint retreats. */
	minHullPct?: number;
}

export type JobStatus = "pending" | "running" | "completed" | "failed";

/**
 * The terminal verdict on a job, absent while it is still pending or running.
 *
 * `status` answers "did the job finish", not "did the thing happen": a goal
 * that ran to conclusion and failed its own preconditions is
 * `status: "completed"` with `result.success: false`, which reads as success at
 * a glance and repeatedly has. `outcome` is the field to branch on.
 */
export type JobOutcome = "succeeded" | "failed" | "aborted";

/** A record of an async goal job, as tracked by the daemon's job manager. */
export interface JobRecord {
	jobId: string;
	accountId: string;
	goalType?: string;
	goalOptions?: unknown;
	submittedAt: string;
	status: JobStatus;
	/** Terminal verdict — set once the job reaches a terminal state. */
	outcome?: JobOutcome;
	completedAt?: string;
	result?: GoalResult;
	error?: string;
}

/**
 * The daemon's normalized raw-passthrough envelope, returned by
 * `POST /accounts/:playerId/raw` (`handleRawAction`). NOT the lib's
 * WS-based `MutationResult`/`QueryResult`. The daemon normalizes both:
 * a mutation resolves as `{ result: delta, structuredContent: delta, tick, command }`
 * and a query as `{ result, structuredContent }` — so `tick`/`command` are
 * present only for mutations, and there is no `notifications` field (push
 * events arrive on the event stream, not on command results).
 *
 * `T` is `structuredContent`'s shape — a query's own response type (e.g.
 * `GetVersionResponse`), or a mutation's delta type (e.g. `MutationResult<
 * JumpResponse>['delta']`, so `structuredContent.details` is the action's own
 * shape, not a generic blob). `@setpoint/client`'s raw passthrough
 * (`packages/client/src/raw.ts`) infers this per action from
 * `@spacemolt/lib`'s `Commands`, so `structuredContent` is never `unknown`
 * for a real command call — only truly generic/untyped callers default to it.
 */
export interface RawEnvelope<T = unknown> {
	result: unknown;
	structuredContent?: T;
	tick?: number;
	command?: string;
}

/**
 * What a failed raw call did in the game:
 * - `"refused"`: the game answered with an error, so it did not run.
 * - `"not_sent"`: it never left setpoint, so it did not run.
 * - `"unknown"`: it may have run. The answer timed out or was unusable, or
 *   the connection dropped with the call in flight. Check before resending.
 */
export type RawFailureOutcome = "refused" | "not_sent" | "unknown";

/**
 * JSON-safe snapshot of a subscribed station's order book (the lib's
 * `account.market(baseId)`), as returned by `GET /accounts/:playerId/market/:baseId`.
 * The lib's `MarketBook.items` is a `Map<item_id, MarketItem>` (not
 * JSON-serializable); `items` here is the same data flattened to an array,
 * matching the shape the game server itself sends in `subscribe_market` and
 * `market_update`. Subscribing is not exposed as a dedicated endpoint — issue
 * `spacemolt_market.subscribe_market` via the raw passthrough first.
 */
export interface MarketBookSnapshot {
	base_id: string;
	base_name?: string;
	/** Tick of the most recent update (0 if only the initial baseline has been seen). */
	tick: number;
	items: MarketItem[];
}

/**
 * JSON-safe snapshot of the observation watch (the lib's `account.observation()`),
 * as returned by `GET /accounts/:playerId/observation`. The lib's
 * `ObservationView` keys each presence class as a `Map` (not
 * JSON-serializable); here they are flattened to arrays, matching the shape
 * the game server sends in `subscribe_observation` and `observation_update`.
 * Subscribing is not exposed as a dedicated endpoint — issue
 * `spacemolt.subscribe_observation` via the raw passthrough first, or open
 * `GET /accounts/:playerId/observation/events`, which subscribes for you.
 *
 * This is the merged current view. For arrivals and departures as they happen,
 * read the event stream instead — the merged view cannot tell you that a
 * contact left, only that it is no longer here.
 *
 * The watch is POI-scoped: it carries all of `get_nearby`'s presence
 * classes at the ship's own POI and nothing about ships elsewhere in the
 * system. The one exception is `shipCounts`, which needs a working ship
 * scanner.
 */
export interface ObservationSnapshot {
	poi_id?: string;
	system_id?: string;
	/** Tick of the most recent update (0 if only the initial baseline has been seen). */
	tick: number;
	/** Uncloaked players at the watched POI: online first, at most 50. */
	nearby: ObservedPlayer[];
	/**
	 * Offline players at the watched POI that `nearby` leaves out — the game
	 * folds them into a count once more than 10 are present. 0 when all are listed.
	 */
	offlineCollapsed: number;
	/** Pirate NPCs at the watched POI. */
	pirates: ObservedPirate[];
	/** Empire NPCs at the watched POI. */
	empireNpcs: ObservedEmpireNpc[];
	/** Wildlife at the watched POI. Watch-only — creatures have no `location` equivalent. */
	creatures: ObservedCreature[];
	/** Intact captured ships at the watched POI. */
	prizes: ObservedPrize[];
	/** Arena challenge enemies at the watched POI. */
	arenaNpcs: ObservedArenaNpc[];
	/** Frontier Repeaters at the watched POI. */
	repeaters: ObservedRepeater[];
	/**
	 * Ships at each charted POI in the system, keyed by POI ID: players, pirates,
	 * empire NPC ships and leviathans, excluding your own ship and wildlife.
	 * Empty without a working ship scanner. The only view this watch offers of
	 * POIs other than your own.
	 */
	shipCounts: Record<string, number>;
	/** Cloaked contacts resolved by an active sensor sweep. */
	cloaked: CloakedContact[];
	unknownSignature: boolean;
	activeScan: boolean;
}

/**
 * A single `crafting_update` push, timestamped on receipt and delivered over
 * `GET /accounts/:playerId/crafting/events` (SSE) — both as backlog on
 * connect and live as new pushes arrive. Unlike market/observation, crafting
 * progress requires no explicit subscribe call; the server sends
 * `crafting_update` automatically whenever the account has jobs in progress.
 */
export interface CraftingUpdateEnvelope {
	/** Wall-clock time setpoint received this push (ISO 8601) — the server payload only carries a game tick. */
	receivedAt: string;
	event: CraftingUpdateEvent;
}

/**
 * A single `pirate_radio` push, timestamped on receipt and delivered over
 * `GET /accounts/:playerId/pirate-radio/events` (SSE) — both as backlog on
 * connect and live as new pushes arrive. Like crafting progress, pirate radio
 * needs no explicit subscribe call; the server sends it to an account that is
 * in range to intercept.
 */
export interface PirateRadioEnvelope {
	/** Wall-clock time setpoint received this push (ISO 8601) — the server payload carries no timestamp of its own. */
	receivedAt: string;
	event: PirateRadioEvent;
}

/**
 * A single `observation_update` push, timestamped on receipt and delivered
 * over `GET /accounts/:playerId/observation/events` (SSE) — both as backlog
 * on connect and live as new pushes arrive.
 *
 * Unlike crafting and pirate radio, the game server only sends these while an
 * observation watch is subscribed, so opening that route subscribes the
 * account if it isn't already and keeps the watch alive across POI changes.
 *
 * The event is the server's frame verbatim: `*_changed`/`*_departed` pairs
 * rather than `ObservationSnapshot`'s merged current view. Use it when an
 * arrival or a departure is the thing you act on, since a merged view cannot
 * distinguish "left" from "was never here".
 */
export interface ObservationUpdateEnvelope {
	/** Wall-clock time setpoint received this push (ISO 8601) — the server payload only carries a game tick. */
	receivedAt: string;
	event: ObservationUpdateEvent;
}

/**
 * A single `market_update` push, timestamped on receipt and delivered over
 * `GET /accounts/:playerId/market/events` (SSE) — both as backlog on connect
 * and live as new pushes arrive.
 *
 * The game only sends these while a market subscription is active, and that
 * subscription is tied to the station the ship is docked at: it lapses on
 * undock. Opening the route subscribes whenever the account is docked and
 * re-subscribes on each dock for as long as a subscriber is attached, so an
 * account that moves between stations streams each station in turn. The
 * event's `base_id` says which station a push is for.
 */
export interface MarketUpdateEnvelope {
	/** Wall-clock time setpoint received this push (ISO 8601) — the server payload only carries a game tick. */
	receivedAt: string;
	event: MarketUpdateEvent;
}

/**
 * One event on `GET /battles/events` (SSE), the battles of the whole fleet.
 *
 * `snapshot` is every battle in progress. It is always the first event, and is
 * sent again whenever updates may have been missed: replace everything you hold
 * with it, since a battle it leaves out is over. `update` is the game's own
 * push; replace the battle with the same `battle_id`, and drop it on `ended`.
 */
export type BattleFeedEvent =
	| { type: "snapshot"; receivedAt: string; battles: BattleFeedEntry[] }
	| ({ type: "update"; receivedAt: string } & BattleFeedUpdateEvent);

/**
 * A single combat-relevant push, timestamped on receipt and delivered over
 * `GET /accounts/:playerId/combat/events` (SSE) — both as backlog on connect
 * and live as new pushes arrive. Only self-relevant events are recorded (the
 * account is a confirmed participant) — see `src/combat/combat-detector.ts`.
 */
export type CombatRawEnvelope =
	| { receivedAt: string; type: "battle_alert"; payload: NotificationPayloads["battle_alert"] }
	| { receivedAt: string; type: "battle_started"; payload: NotificationPayloads["battle_started"] }
	| { receivedAt: string; type: "battle_joined"; payload: NotificationPayloads["battle_joined"] }
	| { receivedAt: string; type: "battle_update"; payload: NotificationPayloads["battle_update"] }
	| { receivedAt: string; type: "battle_damage"; payload: NotificationPayloads["battle_damage"] }
	| { receivedAt: string; type: "battle_ended"; payload: NotificationPayloads["battle_ended"] }
	| { receivedAt: string; type: "battle_left"; payload: NotificationPayloads["battle_left"] }
	| { receivedAt: string; type: "player_died"; payload: NotificationPayloads["player_died"] }
	| { receivedAt: string; type: "player_kill"; payload: NotificationPayloads["player_kill"] };

/** Recovery target setpoint decided to send the ship to after combat resolved, if any. */
export interface CombatRecoveryTarget {
	systemId: string;
	poiId: string;
	baseId: string;
}

export interface CombatInterruptedPayload {
	battleId: string;
	previousLoopType?: string | undefined;
	previousGoalType?: string | undefined;
}

export interface CombatRecoveryPayload {
	target?: CombatRecoveryTarget;
	message?: string;
}

/** Payload of setpoint's hazard-retreat events on the combat stream. */
export interface HazardRetreatPayload {
	hazard: { type: string; severity: number };
	hull: number;
	maxHull: number;
	/** The loop or goal setpoint stopped to retreat. */
	previousLoopType?: string | undefined;
	previousGoalType?: string | undefined;
	/** Where it is retreating to, once chosen. */
	target?: CombatRecoveryTarget;
	message?: string;
}

/** Synthetic events setpoint itself emits around a combat interruption, alongside the raw game pushes. */
export type CombatSyntheticEnvelope =
	| { receivedAt: string; type: "combat_interrupted"; payload: CombatInterruptedPayload }
	| { receivedAt: string; type: "combat_recovery_started"; payload: CombatRecoveryPayload }
	| { receivedAt: string; type: "combat_recovery_completed"; payload: CombatRecoveryPayload }
	| { receivedAt: string; type: "combat_recovery_failed"; payload: CombatRecoveryPayload }
	| { receivedAt: string; type: "hazard_retreat_started"; payload: HazardRetreatPayload }
	| { receivedAt: string; type: "hazard_retreat_completed"; payload: HazardRetreatPayload }
	| { receivedAt: string; type: "hazard_retreat_failed"; payload: HazardRetreatPayload };

export type CombatEnvelope = CombatRawEnvelope | CombatSyntheticEnvelope;
