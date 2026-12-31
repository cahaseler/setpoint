import {
	type BattleFeedUpdateEvent,
	COMBAT_NOTIFICATION_TYPES,
	type CombatNotificationType,
	type CraftingUpdateEvent,
	type MarketUpdateEvent,
	type ObservationUpdateEvent,
	type PirateRadioEvent,
} from "@setpoint/protocol";
import {
	type ClerkPlayer,
	type GameState,
	type NotificationPayloads,
	type RegisterParams,
	type RegisterResult,
	STATE_SECTIONS,
	type StateSection,
} from "@spacemolt/lib";
import { recordHoldUpdate } from "../dispatcher/hold-state.js";
import { markStateFresh } from "../dispatcher/state-freshness.js";
import { errorMessage } from "../util/errors.js";
import { createLogger } from "../util/logger.js";
import type { GameCallGate } from "./game-call-gate.js";
import { type LibConfig, buildOwnedFilter } from "./lib-config.js";
import type { AccountClientLike, LibManagedAccount } from "./lib-types.js";
import { classifyServerNotice, createNoticeRateLimiter } from "./server-notices.js";

const log = createLogger("lib-account-mgr");

/** How long a `listOwned()` result is trusted before refreshing from Clerk. Keeps a polling dashboard from hammering Clerk's API on every GET /accounts request. */
const OWNED_LIST_TTL_MS = 60_000;

/** How often, and how far apart, an account whose first state read failed is read again. */
const IDENTITY_READ_ATTEMPTS = 3;
const IDENTITY_READ_DELAY_MS = 10_000;

/** How long one server-notice `msg_type` stays suppressed after being logged. A broadcast reaches every account's socket at once, so without this a single announcement writes one line per connected account. */
const NOTICE_LOG_WINDOW_MS = 60_000;

export interface LibAccountManagerOptions {
	/** Called on every account state change: (playerId, changed sections, the account). Phase 2 wires the SQLite projector here. */
	onStateChange?: (playerId: string, changed: StateSection[], account: LibManagedAccount) => void;
	/**
	 * Called whenever a live `refresh()` reveals fields that changed without a
	 * corresponding push update having already applied them to the cache —
	 * i.e. a gap in the lib's notification coverage. Wired by wrapping
	 * `account.refresh()` once per account in `indexAndWire`, so every
	 * existing and future call site (opportunistic post-mutation refreshes,
	 * the diagnostic sweep in `state/drift-sweep.ts`, etc.) is covered without
	 * changes at the call site.
	 */
	onDrift?: (
		playerId: string,
		before: Readonly<GameState>,
		after: Readonly<GameState>,
		account: LibManagedAccount,
	) => void;
	/**
	 * Called on every `crafting_update` push for an account. Unlike
	 * market/observation, this notification type requires no explicit
	 * subscribe call — the server sends it automatically whenever the account
	 * has jobs in progress — so wiring it here (once per account, in
	 * `indexAndWire`) is sufficient; there's no subscribe-first step for
	 * callers to remember.
	 */
	onCraftingUpdate?: (
		playerId: string,
		event: CraftingUpdateEvent,
		account: LibManagedAccount,
	) => void;
	/**
	 * Called on every combat-relevant push for an account (see
	 * `COMBAT_NOTIFICATION_TYPES` in `@setpoint/protocol`) — `battle_*`,
	 * `player_died`, `player_kill`. Like crafting, these require no explicit
	 * subscribe call. Wired once per account in `indexAndWire`.
	 */
	onCombatUpdate?: (
		playerId: string,
		type: CombatNotificationType,
		payload: NotificationPayloads[CombatNotificationType],
		account: LibManagedAccount,
	) => void;
	/**
	 * Called on every `pirate_radio` push for an account — an intercepted
	 * pirate transmission. Like crafting and combat, this needs no explicit
	 * subscribe call; the server sends it to any account in range to
	 * intercept. Wired once per account in `indexAndWire`.
	 */
	onPirateRadio?: (playerId: string, event: PirateRadioEvent, account: LibManagedAccount) => void;
	/**
	 * Called on every `observation_update` push for an account — the
	 * change-feed of players, pirates, creatures, empire NPCs and prizes at
	 * the watched POI. Unlike every other push wired here, the server only
	 * sends these while an observation watch is subscribed; wiring the
	 * listener once per account in `indexAndWire` is still right, but keeping
	 * a watch alive is `ObservationSubscriptionKeeper`'s job.
	 */
	onObservationUpdate?: (
		playerId: string,
		event: ObservationUpdateEvent,
		account: LibManagedAccount,
	) => void;
	/**
	 * Called on every `market_update` push for an account — order book changes
	 * at the station it is docked at. Like observation, the server only sends
	 * these while a subscription is active; keeping one alive is
	 * `MarketSubscriptionKeeper`'s job.
	 */
	onMarketUpdate?: (playerId: string, event: MarketUpdateEvent, account: LibManagedAccount) => void;
	/**
	 * Called on every `battle_feed_update` push. Only the account holding the
	 * battle feed subscription receives any; see `BattleFeed`.
	 */
	onBattleFeedUpdate?: (event: BattleFeedUpdateEvent, account: LibManagedAccount) => void;
	/**
	 * Called when an account's connection is back after a drop, with the lib's
	 * subscriptions already restored.
	 */
	onReconnected?: (account: LibManagedAccount) => void;
	/**
	 * Holds game calls back while the game has said to stop — an account
	 * rate-limited, or the IP blocked. Installed on every account as it is
	 * indexed. See `game-call-gate.ts`.
	 */
	gate?: GameCallGate;
	/**
	 * Called on every `hazard_warning` push (game v0.687.0), before log
	 * collapsing — the hazard reactor decides whether to pull the ship out.
	 */
	onHazardWarning?: (playerId: string, warning: NotificationPayloads["hazard_warning"]) => void;
	/** Wait between attempts to read an account that connected without its state. Overridable for tests. */
	identityReadDelayMs?: number;
}

/**
 * Owns the lib client and the connected accounts. `connect()` calls
 * `connectOwned` with the configured filter, indexes accounts by player_id and
 * username, and wires each account's state-change stream to the optional hook.
 */
export class LibAccountManager {
	private readonly byPlayerId = new Map<string, LibManagedAccount>();
	private readonly usernameToPlayerId = new Map<string, string>();
	/** Usernames/ids with an in-flight connectOne/register call. */
	private readonly connecting = new Set<string>();
	/** Accounts being read again because they connected without a player_id. */
	private readonly identifying = new WeakMap<LibManagedAccount, Promise<boolean>>();
	/** Cached `listOwned()` result and the time it was fetched, for the TTL below. */
	private ownedListCache: { players: ClerkPlayer[]; fetchedAt: number } | undefined;
	/** Shared across every account so one fleet-wide broadcast logs once, not once per socket. */
	private readonly noticeLimiter = createNoticeRateLimiter({ windowMs: NOTICE_LOG_WINDOW_MS });
	/**
	 * Separate from `noticeLimiter`, and keyed per account rather than per type:
	 * a hazard doses a ship every tick it stays, so one ship at a hazard would
	 * otherwise write a warning every ten seconds, and one account's repeats
	 * must not hide another account's first warning.
	 */
	private readonly perAccountLimiter = createNoticeRateLimiter({ windowMs: NOTICE_LOG_WINDOW_MS });

	constructor(
		private readonly client: AccountClientLike,
		private readonly config: LibConfig,
		private readonly opts: LibAccountManagerOptions = {},
	) {
		// Only fires on an id's very first connect — a later reconnect after an
		// unexpected disconnect happens in place (the same LibManagedAccount
		// instance survives; see AccountClientLike.onAccountReconnected below),
		// so indexAndWire only needs to run here, not again per reconnect.
		// Registered once here, up front, rather than per connect()/connectOne()/
		// register() call, so this still applies no matter which of those a
		// given account came in through.
		this.client.onAccountConnected((account) => {
			if (!account.player?.id) {
				void this.identify(account);
				return;
			}
			this.indexAndWire(account);
		});
		// The same instance survives a reconnect in place, so nothing needs
		// re-indexing; this makes a recovered account visible in the log instead
		// of an outage silently ending with no record of it, and tells the
		// battle feed that pushes may have been missed.
		this.client.onAccountReconnected((account) => {
			log.info(`[${account.id ?? "?"}] Account reconnected`);
			try {
				this.opts.onReconnected?.(account);
			} catch (err) {
				log.error(`[${account.id ?? "?"}] onReconnected handler threw: ${errorMessage(err)}`);
			}
		});
		this.client.onAccountDisconnected((id, err) => {
			log.warn(
				`[${id}] Account disconnected and will not be reconnected (code=${err.code ?? "?"}): ${err.message}`,
			);
			// Terminal — the lib will never reconnect this id (a store-key/username,
			// not a player_id) on its own. Leaving the dead instance indexed would make
			// every later lookup (goal execution, loop start) resolve to a permanently
			// closed socket instead of a clean "account not found".
			const usernameKey = id.toLowerCase();
			const playerId = this.usernameToPlayerId.get(usernameKey);
			if (playerId) {
				this.byPlayerId.delete(playerId);
				this.usernameToPlayerId.delete(usernameKey);
			}
		});
	}

	/**
	 * Index an account that connected without its state. The lib carries on when
	 * the read after login fails, but without a player_id setpoint cannot place
	 * the account, and the lib still holds it: every later attempt to add it
	 * would get this same instance back. So read it again, and if that keeps
	 * failing remove it from the lib, so that a later attempt starts clean.
	 */
	private identify(account: LibManagedAccount): Promise<boolean> {
		let identified = this.identifying.get(account);
		if (identified === undefined) {
			identified = this.readIdentity(account);
			this.identifying.set(account, identified);
		}
		return identified;
	}

	private async readIdentity(account: LibManagedAccount): Promise<boolean> {
		const label = account.id ?? "?";
		const delayMs = this.opts.identityReadDelayMs ?? IDENTITY_READ_DELAY_MS;
		log.warn(`[${label}] Connected without its state; reading it again`);
		for (let attempt = 1; attempt <= IDENTITY_READ_ATTEMPTS; attempt++) {
			await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
			try {
				await account.refresh();
			} catch (err) {
				log.warn(
					`[${label}] State read ${attempt}/${IDENTITY_READ_ATTEMPTS} failed: ${errorMessage(err)}`,
				);
			}
			if (account.player?.id) {
				this.indexAndWire(account);
				return true;
			}
		}
		log.error(`[${label}] Has no player_id, so it cannot be used; disconnecting it`);
		if (account.id !== undefined) await this.client.remove(account.id);
		return false;
	}

	/**
	 * Index a newly-connected account by player_id and username, wire its
	 * onStateChange stream to the optional hook, and backfill the projector
	 * with the account's current state. Shared by `connect()`, `connectOne()`,
	 * and `register()` so every connection path gets identical treatment.
	 */
	private indexAndWire(account: LibManagedAccount): string {
		const playerId = account.player?.id;
		if (!playerId) {
			throw new Error("Connected account has no player_id after connect");
		}
		this.byPlayerId.set(playerId, account);
		if (typeof account.id === "string") {
			this.usernameToPlayerId.set(account.id.toLowerCase(), playerId);
		}
		// The start of an outage, with the server's close code and reason. The
		// client logs only the reconnect, so without this a stall shows up as a
		// bare "Account reconnected" with no record of when the connection died
		// or why — which hid a days-long single-account drop cycle.
		const label = account.id ?? playerId;
		account.onDisconnected((err) => {
			this.opts.gate?.noteConnectionClosed(err);
			log.warn(
				`[${label}] Connection lost (code=${err.code ?? "?"}${err.reason ? `, reason=${err.reason}` : ""}): ${err.message}`,
			);
		});
		const gate = this.opts.gate;
		gate?.install(playerId, account);
		account.onRateLimited((info) => {
			gate?.noteRateLimited(playerId, info.delayMs);
			log.info(
				`[${label}] Rate limited on ${info.command}: retry ${info.attempt} in ${Math.round(info.delayMs)}ms`,
			);
		});
		// POI hazards (game v0.687.0) damage hull every tick a ship stays undocked
		// at the POI, or on each mining action, and the ship is lost if hull
		// reaches 0. Logged at warn with the hull left, so a ship being worn down
		// is visible however it is being driven. Repeats are collapsed per account.
		const onHazardWarning = this.opts.onHazardWarning;
		account.on("hazard_warning", (w) => {
			try {
				onHazardWarning?.(playerId, w);
			} catch (err) {
				log.error(`[${playerId}] onHazardWarning handler threw: ${errorMessage(err)}`);
			}
			const suppressed = this.perAccountLimiter.admit(`hazard:${playerId}`, Date.now());
			if (suppressed === null) return;
			const repeats = suppressed > 0 ? ` (+${suppressed} more dose(s) since the last line)` : "";
			log.warn(
				`[${label}] Hazard ${w.hazard.type} (severity ${w.hazard.severity}): hull ${w.hull}/${w.max_hull}, ${w.dose_pct}% per dose${repeats} — ${w.message}`,
			);
		});
		// Warp-scrambler holds: a customs inspection (up to 3 ticks), a cargo
		// scan or a toll. While held, jump and travel wait and dock is refused,
		// so the start of every hold on one of our ships is logged at warn, its
		// end at info, and both are recorded for the goals that wait one out (see
		// `hold-state.ts`). A hold this account places on someone else is logged
		// at info.
		account.on("hold_update", (hold) => {
			if (hold.target_id === playerId) {
				recordHoldUpdate(account, hold);
				if (hold.event === "started") {
					log.warn(
						`[${label}] Held by ${hold.holder_name} (${hold.source}) since tick ${hold.start_tick} — ${hold.message}`,
					);
				} else {
					log.info(
						`[${label}] Hold by ${hold.holder_name} (${hold.source}) ended: ${hold.reason ?? "no reason given"}`,
					);
				}
				return;
			}
			log.info(
				`[${label}] Hold on ${hold.target_name} (${hold.source}) ${hold.event}${hold.reason ? `: ${hold.reason}` : ""}`,
			);
		});
		// A Pathfinder drift crossing storm weather. A deflection matters — the
		// ship is off its plotted bearing until re-plotted — so every one is
		// logged. Buffeting that left the heading alone is collapsed per account.
		account.on("pathfinder_storm", (storm) => {
			if (storm.deflected) {
				log.warn(
					`[${label}] Pathfinder storm deflected the ship off its bearing — ${storm.message}`,
				);
				return;
			}
			const suppressed = this.perAccountLimiter.admit(`storm:${playerId}`, Date.now());
			if (suppressed === null) return;
			const repeats = suppressed > 0 ? ` (+${suppressed} more since the last line)` : "";
			log.info(`[${label}] Pathfinder storm, heading held${repeats} — ${storm.message}`);
		});
		const onChange = this.opts.onStateChange;
		if (onChange) {
			// A throwing onChange (e.g. the SQLite projector) must never escape into the
			// lib's frame routing — the lib itself now tolerates this too, but logging it
			// here, through setpoint's own logger, is what actually makes it visible in
			// daemon.log (a bare console.warn from the lib may not be captured there).
			const safeOnChange = (changed: StateSection[]): void => {
				try {
					onChange(playerId, changed, account);
				} catch (err) {
					log.error(`[${playerId}] onStateChange handler threw: ${errorMessage(err)}`);
				}
			};
			account.onStateChange((changed) => {
				markStateFresh(account);
				safeOnChange(changed);
			});
			// Backfill: the lib seeds full state during connect(), before our listener
			// was attached (onStateChange has no replay). Fire once with the current
			// state so the projection reflects freshly-connected accounts. The projector
			// filters undefined sections and applyUpdate skips null/undefined, so passing
			// the full section list is safe and idempotent.
			safeOnChange([...STATE_SECTIONS]);
		}
		// A completed live re-read is fresh state even when it found nothing new.
		// The lib fires onStateChange only for sections whose content changed, so
		// marking freshness there alone would leave an unchanged account stale,
		// and every later refreshState would force another get_status — which
		// the game refuses within a tick as read_repeat_limited.
		const refreshAndMark = account.refresh.bind(account);
		(account as { refresh: LibManagedAccount["refresh"] }).refresh = async () => {
			const after = await refreshAndMark();
			markStateFresh(account);
			return after;
		};
		const onDrift = this.opts.onDrift;
		if (onDrift) {
			const originalRefresh = account.refresh.bind(account);
			// Wraps the single instance every caller (dispatcher, server handlers,
			// the drift sweep) already shares via byPlayerId/usernameToPlayerId — an
			// own-property override shadows the lib's prototype method, so no call
			// site needs to change.
			(account as { refresh: LibManagedAccount["refresh"] }).refresh = async () => {
				// A copy: the lib updates its state object in place, so the original
				// would read the same as `after`. It replaces whole sections rather
				// than editing them, so one level is enough.
				const before = { ...account.state };
				const after = await originalRefresh();
				onDrift(playerId, before, after, account);
				return after;
			};
		}
		const onCraftingUpdate = this.opts.onCraftingUpdate;
		if (onCraftingUpdate) {
			// Wrapped in try/catch so a throwing handler (e.g. an SSE consumer's
			// controller.enqueue() failing) can never escape back into the lib's
			// TypedEmitter.emit() call stack — that emit loop has no isolation of
			// its own between listeners, and a frame-routing call with no
			// try/catch above it must never see an exception from application code.
			account.on("crafting_update", (event) => {
				try {
					onCraftingUpdate(playerId, event, account);
				} catch (err) {
					log.error(`[${playerId}] onCraftingUpdate handler threw: ${errorMessage(err)}`);
				}
			});
		}
		const onCombatUpdate = this.opts.onCombatUpdate;
		if (onCombatUpdate) {
			// Same isolation rationale as onCraftingUpdate above — a throwing
			// handler must never escape back into the lib's frame routing.
			for (const type of COMBAT_NOTIFICATION_TYPES) {
				account.on(type, (payload) => {
					try {
						onCombatUpdate(playerId, type, payload, account);
					} catch (err) {
						log.error(`[${playerId}] onCombatUpdate handler threw: ${errorMessage(err)}`);
					}
				});
			}
		}
		const onPirateRadio = this.opts.onPirateRadio;
		if (onPirateRadio) {
			// Same isolation rationale as the handlers above — a throwing
			// handler must never escape back into the lib's frame routing.
			account.on("pirate_radio", (event) => {
				try {
					onPirateRadio(playerId, event, account);
				} catch (err) {
					log.error(`[${playerId}] onPirateRadio handler threw: ${errorMessage(err)}`);
				}
			});
		}
		const onMarketUpdate = this.opts.onMarketUpdate;
		if (onMarketUpdate) {
			// Same isolation rationale as the handlers above — a throwing
			// handler must never escape back into the lib's frame routing.
			account.on("market_update", (event) => {
				try {
					onMarketUpdate(playerId, event, account);
				} catch (err) {
					log.error(`[${playerId}] onMarketUpdate handler threw: ${errorMessage(err)}`);
				}
			});
		}
		const onBattleFeedUpdate = this.opts.onBattleFeedUpdate;
		if (onBattleFeedUpdate) {
			// Same isolation rationale as the handlers above — a throwing
			// handler must never escape back into the lib's frame routing.
			account.on("battle_feed_update", (event) => {
				try {
					onBattleFeedUpdate(event, account);
				} catch (err) {
					log.error(`[${playerId}] onBattleFeedUpdate handler threw: ${errorMessage(err)}`);
				}
			});
		}
		const onObservationUpdate = this.opts.onObservationUpdate;
		if (onObservationUpdate) {
			// Same isolation rationale as the handlers above — a throwing
			// handler must never escape back into the lib's frame routing.
			account.on("observation_update", (event) => {
				try {
					onObservationUpdate(playerId, event, account);
				} catch (err) {
					log.error(`[${playerId}] onObservationUpdate handler threw: ${errorMessage(err)}`);
				}
			});
		}
		// Surface server-originated notices — above all the warning broadcast
		// shortly before the game server restarts for a deploy. Without this,
		// every push type setpoint doesn't explicitly subscribe to is dropped
		// silently, so a deploy shows up only as an unexplained burst of socket
		// closures. Same try/catch isolation rationale as the handlers above.
		account.onAny((frame) => {
			try {
				const notice = classifyServerNotice(frame.type, frame.payload, frame.request_id);
				if (!notice) return;
				// An unsolicited event happened to this one ship, so another ship's
				// must not hide it. The other kinds are broadcasts.
				const suppressed =
					notice.kind === "unsolicited-event"
						? this.perAccountLimiter.admit(`${notice.type}:${playerId}`, Date.now())
						: this.noticeLimiter.admit(notice.type, Date.now());
				if (suppressed === null) return;
				const alsoSeen =
					suppressed > 0 ? ` (+${suppressed} duplicate(s) suppressed since the last line)` : "";
				const line = `[${playerId}] server notice (${notice.kind}) '${notice.type}'${alsoSeen}: ${notice.summary}`;
				// Only the documented operational pushes earn INFO. The other two
				// kinds are speculative nets for a notice the spec doesn't describe,
				// and in practice they land on ordinary gameplay traffic — NPC customs
				// chatter on the system channel, mission completions — at a volume
				// that buries the thing worth reading. They stay classified and stay
				// available at debug, rather than being dropped outright.
				// An unsolicited event earns INFO for the same reason a lifecycle
				// notice does: it is rare, it explains otherwise-inexplicable
				// behaviour, and nothing else in the daemon reports it.
				if (notice.kind === "server-lifecycle" || notice.kind === "unsolicited-event") {
					log.info(line);
				} else {
					log.debug(line);
				}
			} catch (err) {
				log.error(`[${playerId}] server-notice handler threw: ${errorMessage(err)}`);
			}
		});
		// The lib seeds state during connect() without firing onStateChange (no
		// replay), so mark freshness explicitly here — otherwise a freshly-connected
		// account would read as stale immediately.
		markStateFresh(account);
		return playerId;
	}

	/**
	 * Connect every owned account. Indexing itself happens via the
	 * onAccountConnected listener registered in the constructor, not the
	 * `onAccountReady` param here — that listener also covers every later
	 * reconnect, so there's one indexing path, not two.
	 *
	 * `onAccountReady`, if given, fires once per account as *this* call's
	 * batch connects — scoped to this one `connectOwned`, unlike the
	 * constructor's listener, which lives for the process lifetime. By the
	 * time it fires, `indexAndWire` has already run for that account (the
	 * lib fires its own persistent connected-listeners before invoking this
	 * per-call callback), so `getByPlayerId`/`getByUsername` resolve
	 * correctly inside it. A large fleet's connect can legitimately take
	 * minutes (server-side per-IP WS-connect rate limiting) — callers with
	 * per-account startup work (resuming a persisted loop or job) should use
	 * this instead of waiting for the whole batch to resolve, so an
	 * already-connected account isn't left idle for the rest of the batch.
	 */
	async connect(onAccountReady?: (account: LibManagedAccount) => void): Promise<void> {
		const filter = buildOwnedFilter(this.config.filter);
		await this.client.connectOwned({
			filter,
			...(onAccountReady
				? {
						onConnect: (account: LibManagedAccount): void => {
							if (account.player?.id) {
								onAccountReady(account);
								return;
							}
							void this.identify(account).then((ok) => {
								if (ok) onAccountReady(account);
							});
						},
					}
				: {}),
			onError: (id, err) => log.error(`[${id}] Could not connect: ${errorMessage(err)}`),
		});
		log.info(`Connected ${this.byPlayerId.size} account(s)`);
	}

	/**
	 * Connect a single owned account by player_id or username, looked up fresh
	 * from Clerk via a targeted `connectOwned` filter rather than
	 * `client.connect()` — that method requires credentials already sitting in
	 * the lib's credential store, which only happens for accounts covered by an
	 * earlier `connect()` (fleet-wide, filtered by config) call. An account
	 * added after startup and never in that filter has no stored credentials,
	 * so `client.connect()` fails with a confusing "no stored credentials"
	 * error even though Clerk owns it — reproduced live when `accounts add`ing
	 * accounts outside `config/dispatcher.json`'s static filter. Indexing
	 * happens via the onAccountConnected listener registered in the
	 * constructor, which — unlike this method — treats a missing player_id as
	 * a skip-and-warn (appropriate for a fleet-wide connect where one bad
	 * account shouldn't fail the rest). A single, explicit connectOne() call
	 * should surface that failure to its caller instead of silently
	 * succeeding with nothing indexed.
	 */
	async connectOne(idOrUsername: string): Promise<LibManagedAccount> {
		this.connecting.add(idOrUsername.toLowerCase());
		try {
			const target = idOrUsername.toLowerCase();
			let failure: unknown;
			const [account] = await this.client.connectOwned({
				filter: (p) => p.id === idOrUsername || p.username.toLowerCase() === target,
				onError: (_id, err) => {
					failure = err;
				},
			});
			if (!account && failure !== undefined) {
				throw new Error(`Could not connect "${idOrUsername}": ${errorMessage(failure)}`);
			}
			if (!account) {
				throw new Error(`No account owned by the configured Clerk user matches "${idOrUsername}"`);
			}
			if (!account.player?.id && !(await this.identify(account))) {
				throw new Error("Connected account has no player_id after connect");
			}
			return account;
		} finally {
			this.connecting.delete(idOrUsername.toLowerCase());
		}
	}

	/** Register a brand-new account. Indexing happens via the onAccountConnected listener registered in the constructor — see connectOne() for why this still checks player_id itself. */
	async register(
		params: RegisterParams,
	): Promise<{ account: LibManagedAccount; result: RegisterResult }> {
		this.connecting.add(params.username.toLowerCase());
		try {
			const { account, result } = await this.client.register(params);
			// The player exists whether or not its state can be read, and the
			// password is given out only once, so the caller always gets the result.
			if (!account.player?.id) await this.identify(account);
			return { account, result };
		} finally {
			this.connecting.delete(params.username.toLowerCase());
		}
	}

	/**
	 * List the player accounts the Clerk user owns (connected or not). Cached for
	 * `OWNED_LIST_TTL_MS` so a polling dashboard doesn't trigger a Clerk network
	 * call on every request. If a refresh fails and a stale cached value exists,
	 * that value is returned instead of throwing — the `GET /accounts` handler
	 * already degrades to connected-only accounts on error, so a stale-but-known
	 * owned list is strictly better than dropping to nothing.
	 */
	async listOwned(): Promise<ClerkPlayer[]> {
		const cache = this.ownedListCache;
		if (cache && Date.now() - cache.fetchedAt < OWNED_LIST_TTL_MS) {
			return cache.players;
		}
		try {
			const players = await this.client.listOwnedPlayers();
			this.ownedListCache = { players, fetchedAt: Date.now() };
			return players;
		} catch (err) {
			if (cache) {
				return cache.players;
			}
			throw err;
		}
	}

	/** Whether a connectOne/register call for this id/username is currently in flight. */
	isConnecting(idOrUsername: string): boolean {
		return this.connecting.has(idOrUsername.toLowerCase());
	}

	/** Look up the player_id for a username (case-insensitive). */
	private playerIdForUsername(username: string): string | undefined {
		return this.usernameToPlayerId.get(username.toLowerCase());
	}

	getByPlayerId(playerId: string): LibManagedAccount | undefined {
		return this.byPlayerId.get(playerId);
	}

	getByUsername(username: string): LibManagedAccount | undefined {
		const pid = this.playerIdForUsername(username);
		return pid ? this.byPlayerId.get(pid) : undefined;
	}

	getAll(): LibManagedAccount[] {
		return [...this.byPlayerId.values()];
	}

	get size(): number {
		return this.byPlayerId.size;
	}

	async disconnect(playerId: string): Promise<void> {
		const account = this.byPlayerId.get(playerId);
		if (!account) {
			return;
		}
		// Evict from the lib client registry too (closes + drops), so the manager
		// and the client can't diverge into a stale-closed-account leak. Fall back
		// to a direct close if the account has no id.
		if (typeof account.id === "string") {
			await this.client.remove(account.id);
		} else {
			account.close();
		}
		this.byPlayerId.delete(playerId);
		for (const [username, pid] of this.usernameToPlayerId) {
			if (pid === playerId) {
				this.usernameToPlayerId.delete(username);
			}
		}
	}

	/** Alias for `disconnect()` — removes an account (evicts from the lib client, clears both indexes). */
	async remove(playerId: string): Promise<void> {
		await this.disconnect(playerId);
	}

	disconnectAll(): void {
		this.client.closeAll();
		this.byPlayerId.clear();
		this.usernameToPlayerId.clear();
	}
}
