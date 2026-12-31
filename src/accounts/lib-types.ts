import type {
	BattleFeedEntry,
	BattleFeedResponse,
	ClerkPlayer,
	Commands,
	ConnectionClosedError,
	GameState,
	MarketBook,
	MutationResult,
	NotificationPayloads,
	ObservationView,
	QueryResult,
	RateLimitedInfo,
	RawFrame,
	RegisterParams,
	RegisterResult,
	StateSection,
	SubscribeMarketResponse,
	SubscribeObservationResponse,
	TypedNotificationType,
} from "@spacemolt/lib";

/**
 * Superset boundary over a lib `Account`, covering both the account-manager's
 * connection-lifecycle needs and the server layer's need to issue
 * commands/queries/mutations directly. The real lib `Account` satisfies this
 * structurally (verified against `node_modules/@spacemolt/lib/dist/account.d.ts`).
 *
 * `player` reuses `GameState["player"]` rather than a hand-rolled shape — the
 * real `Account.player` getter returns exactly that slice, which has no
 * `username` field (`id` is also optional there, not guaranteed). The store
 * key / username this account is managed under is `account.id`, not
 * `account.player.username`.
 */
export interface LibManagedAccount {
	readonly player?: GameState["player"];
	/** Store key / username this account is managed under (Account.id). */
	readonly id?: string | undefined;
	/**
	 * Whether the socket is up and logged in right now. False while the lib is
	 * reconnecting after a drop. Absent on test doubles that never disconnect.
	 */
	readonly authenticated?: boolean;
	/**
	 * Highest game tick observed on this connection, from the welcome and every
	 * tick-bearing frame since. There is no per-tick push, so it can lag the
	 * game's own tick. Absent on test doubles that do not model ticks.
	 */
	readonly currentTick?: number;
	/** Live push-fed state cache. Treat as read-only. */
	readonly state: Readonly<GameState>;
	/** Force a live `get_status` re-seed of the cache. Returns the refreshed state. */
	refresh(): Promise<Readonly<GameState>>;
	/**
	 * Typed, generated command facade grouped by tool:
	 * `account.commands.spacemolt.jump({ id: 'sol' })`.
	 */
	readonly commands: Commands;
	/** Run a read-only command; resolves synchronously with the result. */
	query(tool: string, action: string, payload?: Record<string, unknown>): Promise<QueryResult>;
	/**
	 * Run a command, dispatching to `query`/`mutate` based on the spec's
	 * `x-is-mutation` classification.
	 */
	send(
		tool: string,
		action: string,
		payload?: Record<string, unknown>,
	): Promise<QueryResult | MutationResult>;
	/** Run a mutation; resolves when the action executes on a later tick. */
	mutate(tool: string, action: string, payload?: Record<string, unknown>): Promise<MutationResult>;
	onStateChange(listener: (changed: StateSection[]) => void): void;
	/**
	 * Fires when this account's socket closes other than by our own `close()`,
	 * carrying the close code and reason. For a client-managed account this is
	 * the moment the connection is lost — the client then decides whether to
	 * reconnect — and it fires again for each reconnect attempt that fails.
	 */
	onDisconnected(listener: (err: ConnectionClosedError) => void): () => void;
	/**
	 * Fires before each automatic retry of a `rate_limited` call, with the
	 * command, the attempt number and the wait (jitter included). The lib
	 * retries these silently, so this is the only record that a slow call was
	 * slow because the game throttled it.
	 */
	onRateLimited(listener: (info: RateLimitedInfo) => void): () => void;
	close(): void;
	/**
	 * The cached order book for a base, if watched. The lib seeds it from the
	 * `subscribe_market` response, whichever path sent it, and its internal
	 * `market_update` listener keeps it current with incremental deltas.
	 */
	market(baseId: string): MarketBook | undefined;
	/**
	 * Watch the order book of the station you're docked at, or, with a base or
	 * station POI ID, of another charted station. Each call adds one station;
	 * read each book with `market(snapshot.base_id)`.
	 */
	subscribeMarket(baseId?: string): Promise<SubscribeMarketResponse>;
	/**
	 * Whether this account watches at least one station's market, which need
	 * not be the docked one. Goes false on its own when the ship undocks: the
	 * server drops every watch silently and the lib mirrors that.
	 */
	readonly marketSubscribed: boolean;
	/** Stop one station's watch by base ID or the POI ID used to subscribe; omit it to stop all. */
	unsubscribeMarket(baseId?: string): Promise<void>;
	/**
	 * The current observation-watch view, if subscribed. As with `market()`,
	 * the lib seeds it from the `subscribe_observation` response, whichever
	 * path sent it, and its internal `observation_update` listener keeps it
	 * current with incremental deltas.
	 */
	observation(): ObservationView | null;
	/** Subscribe to a presence change-feed at your current POI/system; seeds the observation cache read via `observation()`. */
	subscribeObservation(activeScan?: boolean): Promise<SubscribeObservationResponse>;
	/**
	 * Whether an observation watch is currently subscribed. Goes false on its
	 * own when the ship leaves the watched POI: the server drops the
	 * subscription silently and the lib mirrors that. `ObservationSubscriptionKeeper`
	 * reads this to re-establish a watch an event-stream subscriber still wants.
	 */
	readonly observationSubscribed: boolean;
	/** The `activeScan` flag the live watch was subscribed with, if any. */
	readonly observationActiveScan: boolean;
	/** Unsubscribe from the observation watch and clear its cache. */
	unsubscribeObservation(): Promise<void>;
	/**
	 * Follow the battles of every pilot on the website account and of their
	 * factions. One account's subscription covers all of them; `BattleFeed`
	 * decides which one holds it. The lib restores it on a reconnect.
	 */
	subscribeBattles(): Promise<BattleFeedResponse>;
	/** Whether this account holds a battle feed subscription. */
	readonly battlesSubscribed: boolean;
	unsubscribeBattles(): Promise<void>;
	/** The battles in progress, or null when not subscribed. */
	battles(): BattleFeedEntry[] | null;
	/**
	 * Listen for a typed server push by notification type (e.g. `crafting_update`).
	 * Returns an unsubscribe function. Unlike market/observation, most
	 * notification types (including `crafting_update`) require no explicit
	 * subscribe call — the server sends them automatically whenever relevant.
	 * Two overloads (matching the real lib `Account.on`): a typed one for
	 * known notification types, and a loose one for untyped/future ones.
	 */
	on<K extends TypedNotificationType>(
		type: K,
		handler: (payload: NotificationPayloads[K]) => void,
	): () => void;
	on(type: string, handler: (payload: Record<string, unknown>) => void): () => void;
	/**
	 * Listen for every inbound push frame, including `msg_type`s with no
	 * published schema. `frame.type` is the `msg_type`; the lib routes
	 * anything it doesn't recognise here rather than dropping it. Returns an
	 * unsubscribe function.
	 */
	onAny(handler: (frame: RawFrame) => void): () => void;
}

/** The subset of a lib `Account` the account layer (connection/state) depends on. */
export type LibAccountLike = Pick<
	LibManagedAccount,
	"player" | "id" | "state" | "onStateChange" | "close"
>;

/** The subset of the lib `SpacemoltClient` the account layer depends on. */
export interface AccountClientLike {
	/**
	 * `onConnect` fires as each account finishes connecting — a fleet-wide call
	 * can legitimately take minutes (the lib paces connects to respect the
	 * server's per-IP WS-connection cap), so callers that need each account
	 * usable as soon as it's up (not just once the whole batch settles) should
	 * index/wire it here rather than waiting on the returned array.
	 */
	connectOwned(opts: {
		filter?: (p: ClerkPlayer) => boolean;
		onConnect?: (account: LibManagedAccount) => void;
		/** An account that failed to connect for good. The call itself only skips it. */
		onError?: (id: string, error: unknown) => void;
	}): Promise<LibManagedAccount[]>;
	/** Connect one stored account by store-key/username. Requires creds already in the lib's credential store. */
	connect(id: string): Promise<LibManagedAccount>;
	/** Register a brand-new account: connect, register, and persist the generated credentials. */
	register(params: RegisterParams): Promise<{ account: LibManagedAccount; result: RegisterResult }>;
	/** List the player accounts the Clerk user owns. Requires a Clerk API key. */
	listOwnedPlayers(): Promise<ClerkPlayer[]>;
	accounts(): LibManagedAccount[];
	account(id: string): LibManagedAccount | undefined;
	remove(id: string): Promise<void>;
	closeAll(): void;
	/**
	 * Fires the first time an id becomes a connected+authenticated account —
	 * the initial connect only. Does NOT fire again on a later reconnect
	 * after an unexpected disconnect — the lib reconnects in place (the same
	 * `LibManagedAccount` instance survives), so nothing needs re-indexing;
	 * see `onAccountReconnected` for that event instead. Returns an
	 * unsubscribe function.
	 */
	onAccountConnected(listener: (account: LibManagedAccount) => void): () => void;
	/**
	 * Fires after an already-connected account's connection is restored
	 * following an unexpected disconnect — the same instance throughout,
	 * reconnected in place. Purely informational (e.g. logging); nothing
	 * needs re-indexing since the instance never changed.
	 */
	onAccountReconnected(listener: (account: LibManagedAccount) => void): () => void;
	/**
	 * Fires when an account is dropped for good: a terminal close (session
	 * replaced by another connection, or an auth timeout) that is never
	 * reconnected, or a reconnect attempt that exhausted its retries (see
	 * `SpacemoltClientOptions.connectRetry`, configured generously in
	 * `src/index.ts` so a routine outage doesn't exhaust it prematurely).
	 */
	onAccountDisconnected(listener: (id: string, err: ConnectionClosedError) => void): () => void;
}

/** The player_id for a managed account. Throws if the account has no `player.id` yet. */
export function playerId(account: LibManagedAccount): string {
	const id = account.player?.id;
	if (!id) {
		throw new Error("Account has no player_id (player state not yet available)");
	}
	return id;
}
