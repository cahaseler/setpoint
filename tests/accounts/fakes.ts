import type {
	BattleFeedEntry,
	BattleFeedResponse,
	ClerkPlayer,
	Commands,
	ConnectionClosedError,
	GameState,
	MarketBook,
	MutationResult,
	ObservationView,
	QueryResult,
	RateLimitedInfo,
	RawFrame,
	RegisterParams,
	RegisterResult,
	StateSection,
	SubscribeMarketResponse,
	SubscribeObservationResponse,
} from "@spacemolt/lib";
import type { AccountClientLike, LibManagedAccount } from "../../src/accounts/lib-types.js";
import type { DeepPartial } from "../helpers/deep-partial.js";

/** Generic recording proxy: any `commands.<group>.<action>(...)` call resolves to an empty MutationResult. */
function makeFakeCommands(): Commands {
	const groupProxy = new Proxy(
		{},
		{
			get: (_group, action) => {
				if (typeof action !== "string") return undefined;
				return (): Promise<MutationResult> =>
					Promise.resolve({ command: action, tick: 0, delta: {} });
			},
		},
	);
	const commandsProxy = new Proxy(
		{},
		{
			get: (_target, group) => {
				if (typeof group !== "string") return undefined;
				return groupProxy;
			},
		},
	);
	return commandsProxy as unknown as Commands;
}

export class FakeAccount implements LibManagedAccount {
	closed = false;
	private _state: GameState;
	private listener: ((changed: StateSection[]) => void) | null = null;
	readonly commands: Commands = makeFakeCommands();
	private readonly marketBooks = new Map<string, MarketBook>();
	private _observation: ObservationView | null = null;
	private readonly notificationHandlers = new Map<
		string,
		Set<(payload: Record<string, unknown>) => void>
	>();
	private readonly anyHandlers = new Set<(frame: RawFrame) => void>();
	constructor(
		/** Settable: an account whose first state read failed has none until a later one works. */
		public playerId: string,
		readonly id: string,
		initialState: DeepPartial<GameState> = {},
	) {
		this._state = initialState as GameState;
	}
	get player(): GameState["player"] {
		// Only `id` is ever read by the account layer; the rest of V2Player is
		// irrelevant to these tests, so it is not spelled out.
		return { id: this.playerId } as GameState["player"];
	}
	get state(): Readonly<GameState> {
		return this._state;
	}
	/** Test helper: replace state and emit the given changed sections. */
	emitStateChange(changed: StateSection[], nextState?: DeepPartial<GameState>): void {
		if (nextState) {
			this._state = nextState as GameState;
		}
		this.listener?.(changed);
	}
	onStateChange(listener: (changed: StateSection[]) => void): void {
		this.listener = listener;
	}
	refresh(): Promise<Readonly<GameState>> {
		return Promise.resolve(this._state);
	}
	query(_tool: string, action: string, _payload?: Record<string, unknown>): Promise<QueryResult> {
		return Promise.resolve({ result: action, structuredContent: {} });
	}
	send(
		_tool: string,
		action: string,
		_payload?: Record<string, unknown>,
	): Promise<QueryResult | MutationResult> {
		return Promise.resolve({ command: action, tick: 0, delta: {} });
	}
	mutate(
		_tool: string,
		action: string,
		_payload?: Record<string, unknown>,
	): Promise<MutationResult> {
		return Promise.resolve({ command: action, tick: 0, delta: {} });
	}
	close(): void {
		this.closed = true;
	}
	market(baseId: string): MarketBook | undefined {
		return this.marketBooks.get(baseId);
	}
	/** Simulates having subscribed and received data for a base's order book. */
	setMarketBook(baseId: string, book: MarketBook): void {
		this.marketBooks.set(baseId, book);
	}
	/** No response fidelity needed here — tests seed the cache directly via `setMarketBook`. */
	marketSubscribed = false;
	subscribeMarket(_baseId?: string): Promise<SubscribeMarketResponse> {
		this.marketSubscribed = true;
		return Promise.resolve({} as SubscribeMarketResponse);
	}
	unsubscribeMarket(_baseId?: string): Promise<void> {
		this.marketSubscribed = false;
		return Promise.resolve();
	}
	observation(): ObservationView | null {
		return this._observation;
	}
	/** Simulates having subscribed and received observation-watch data. */
	setObservation(view: ObservationView | null): void {
		this._observation = view;
	}
	observationSubscribed = false;
	observationActiveScan = false;
	/** Every `subscribeObservation` call this fake has seen, in order. */
	readonly observationSubscribeCalls: boolean[] = [];
	/** Set to make `subscribeObservation` reject, for testing the failure path. */
	observationSubscribeError: Error | null = null;

	/**
	 * Tracks subscription state so the observation keeper can be tested, but no
	 * response fidelity — tests seed the cache directly via `setObservation`.
	 */
	subscribeObservation(activeScan = false): Promise<SubscribeObservationResponse> {
		this.observationSubscribeCalls.push(activeScan);
		if (this.observationSubscribeError) return Promise.reject(this.observationSubscribeError);
		this.observationSubscribed = true;
		this.observationActiveScan = activeScan;
		return Promise.resolve({} as SubscribeObservationResponse);
	}
	battlesSubscribed = false;
	/** The battles in progress the feed reports once subscribed. */
	battlesInProgress: BattleFeedEntry[] = [];
	/** Set to make `subscribeBattles` reject. */
	battleSubscribeError: Error | null = null;
	battleSubscribeCalls = 0;
	subscribeBattles(): Promise<BattleFeedResponse> {
		this.battleSubscribeCalls++;
		if (this.battleSubscribeError) return Promise.reject(this.battleSubscribeError);
		this.battlesSubscribed = true;
		return Promise.resolve({
			action: "subscribe_battles",
			active: this.battlesInProgress,
			message: "",
		});
	}
	unsubscribeBattles(): Promise<void> {
		this.battlesSubscribed = false;
		return Promise.resolve();
	}
	battles(): BattleFeedEntry[] | null {
		return this.battlesSubscribed ? this.battlesInProgress : null;
	}
	private readonly disconnectedListeners = new Set<(err: ConnectionClosedError) => void>();
	onDisconnected(listener: (err: ConnectionClosedError) => void): () => void {
		this.disconnectedListeners.add(listener);
		return () => this.disconnectedListeners.delete(listener);
	}
	private readonly rateLimitedListeners = new Set<(info: RateLimitedInfo) => void>();
	onRateLimited(listener: (info: RateLimitedInfo) => void): () => void {
		this.rateLimitedListeners.add(listener);
		return () => this.rateLimitedListeners.delete(listener);
	}
	/** Simulates the lib about to retry a rate-limited call. */
	emitRateLimited(info: RateLimitedInfo): void {
		for (const listener of this.rateLimitedListeners) listener(info);
	}
	/** Simulates the socket closing unexpectedly, as the lib reports it. */
	emitDisconnected(err: ConnectionClosedError): void {
		for (const listener of this.disconnectedListeners) listener(err);
	}

	unsubscribeObservation(): Promise<void> {
		this.observationSubscribed = false;
		this.observationActiveScan = false;
		return Promise.resolve();
	}
	/**
	 * Simulates the server silently dropping the watch when the ship leaves the
	 * watched POI — the lib mirrors this by clearing `observationSubscribed`.
	 */
	dropObservationSubscription(): void {
		this.observationSubscribed = false;
		this.observationActiveScan = false;
	}
	on(type: string, handler: (payload: Record<string, unknown>) => void): () => void {
		let handlers = this.notificationHandlers.get(type);
		if (!handlers) {
			handlers = new Set();
			this.notificationHandlers.set(type, handlers);
		}
		handlers.add(handler);
		return () => handlers?.delete(handler);
	}
	onAny(handler: (frame: RawFrame) => void): () => void {
		this.anyHandlers.add(handler);
		return () => this.anyHandlers.delete(handler);
	}
	/**
	 * Test helper: simulates a typed server push (e.g. crafting_update) arriving.
	 * Mirrors the lib's dispatch — per-type listeners get the payload, `onAny`
	 * listeners get the whole frame.
	 */
	emitNotification(type: string, payload: Record<string, unknown>): void {
		for (const handler of this.notificationHandlers.get(type) ?? []) {
			handler(payload);
		}
		for (const handler of this.anyHandlers) {
			handler({ type, payload });
		}
	}
}

export class FakeClient implements AccountClientLike {
	lastFilter?: ((p: ClerkPlayer) => boolean) | undefined;
	/** Number of times listOwnedPlayers() has been called — for TTL-cache tests. */
	listOwnedPlayersCallCount = 0;
	/** Usernames whose connect fails for good, and why. */
	readonly connectFailures = new Map<string, Error>();
	private connected = new Map<string, FakeAccount>();
	private readonly connectedListeners = new Set<(account: LibManagedAccount) => void>();
	private readonly reconnectedListeners = new Set<(account: LibManagedAccount) => void>();
	private readonly disconnectedListeners = new Set<
		(id: string, err: ConnectionClosedError) => void
	>();
	constructor(
		private readonly players: ClerkPlayer[],
		private readonly accountsByUsername: Map<string, FakeAccount>,
	) {}
	connectOwned(opts: {
		filter?: (p: ClerkPlayer) => boolean;
		onConnect?: (account: LibManagedAccount) => void;
		onError?: (id: string, error: unknown) => void;
	}): Promise<LibManagedAccount[]> {
		this.lastFilter = opts.filter;
		const selected = opts.filter ? this.players.filter(opts.filter) : this.players;
		// Matches the real lib's connectIds(), which returns only the accounts
		// connected by THIS call — not the client's whole accumulated connected
		// set — so a targeted single-account connectOwned() (connectOne()) can
		// destructure its result without picking up an unrelated account
		// connected by an earlier call.
		const justConnected: LibManagedAccount[] = [];
		for (const player of selected) {
			const failure = this.connectFailures.get(player.username);
			if (failure) {
				opts.onError?.(player.username, failure);
				continue;
			}
			const acct = this.accountsByUsername.get(player.username);
			if (acct) {
				this.connected.set(player.username, acct);
				justConnected.push(acct);
				// Matches the real lib's ordering (persistent onAccountConnected
				// listeners fire inside connect(), before connectIds's per-call
				// onConnect wrapper runs) — callers rely on indexing having already
				// happened by the time their onConnect callback fires.
				this.notifyConnected(acct);
				opts.onConnect?.(acct);
			}
		}
		return Promise.resolve(justConnected);
	}
	/** Connect a single stored account by username. Throws if it isn't in the fixture map (simulates unknown creds). */
	connect(id: string): Promise<LibManagedAccount> {
		const acct = this.accountsByUsername.get(id);
		if (!acct) {
			return Promise.reject(new Error(`FakeClient.connect: no stored account for "${id}"`));
		}
		this.connected.set(id, acct);
		this.notifyConnected(acct);
		return Promise.resolve(acct);
	}
	/** Registers a brand-new account: creates and connects a FakeAccount keyed by username, playerId `pid-<username>`. */
	register(
		params: RegisterParams,
	): Promise<{ account: LibManagedAccount; result: RegisterResult }> {
		const playerId = `pid-${params.username}`;
		const account = new FakeAccount(playerId, params.username);
		this.accountsByUsername.set(params.username, account);
		this.connected.set(params.username, account);
		this.notifyConnected(account);
		return Promise.resolve({
			account,
			result: {
				password: "generated-password",
				player_id: playerId,
				state: {} as unknown as RegisterResult["state"],
			},
		});
	}
	/** Passthrough over the fixture player list, ignoring connection status. */
	listOwnedPlayers(): Promise<ClerkPlayer[]> {
		this.listOwnedPlayersCallCount++;
		return Promise.resolve(this.players);
	}
	accounts(): LibManagedAccount[] {
		return [...this.connected.values()];
	}
	account(id: string): LibManagedAccount | undefined {
		return this.connected.get(id);
	}
	remove(id: string): Promise<void> {
		this.connected.get(id)?.close();
		this.connected.delete(id);
		return Promise.resolve();
	}
	closeAll(): void {
		for (const a of this.connected.values()) {
			a.close();
		}
		this.connected.clear();
	}
	onAccountConnected(listener: (account: LibManagedAccount) => void): () => void {
		this.connectedListeners.add(listener);
		return () => this.connectedListeners.delete(listener);
	}
	onAccountReconnected(listener: (account: LibManagedAccount) => void): () => void {
		this.reconnectedListeners.add(listener);
		return () => this.reconnectedListeners.delete(listener);
	}
	onAccountDisconnected(listener: (id: string, err: ConnectionClosedError) => void): () => void {
		this.disconnectedListeners.add(listener);
		return () => this.disconnectedListeners.delete(listener);
	}
	private notifyConnected(account: LibManagedAccount): void {
		for (const listener of this.connectedListeners) listener(account);
	}
	/**
	 * Test helper: simulates a successful reconnect-in-place for `id` — the
	 * real lib reuses the same `Account` instance across a reconnect, so
	 * unlike the initial connect, this fires `onAccountReconnected` (purely
	 * informational), never `onAccountConnected` again.
	 */
	simulateReconnected(id: string): void {
		const acct = this.connected.get(id);
		if (!acct) return;
		for (const listener of this.reconnectedListeners) listener(acct);
	}
	/** Test helper: simulates a terminal disconnect (no reconnect) for `id`. */
	simulateDisconnected(id: string, err: ConnectionClosedError): void {
		this.connected.delete(id);
		for (const listener of this.disconnectedListeners) listener(id, err);
	}
}
