import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
	type Account,
	type ClerkPlayer,
	ConnectionClosedError,
	type GameState,
} from "@spacemolt/lib";
import { GameCallGate } from "../../src/accounts/game-call-gate.js";
import { LibAccountManager } from "../../src/accounts/lib-manager.js";
import type { AccountClientLike, LibManagedAccount } from "../../src/accounts/lib-types.js";
import { activeHold } from "../../src/dispatcher/hold-state.js";
import { STATE_FRESHNESS_TTL_MS, isStateStale } from "../../src/dispatcher/state-freshness.js";
import { setLogLevel } from "../../src/util/logger.js";
import { partial } from "../helpers/deep-partial.js";
import { FakeAccount, FakeClient } from "./fakes.js";

/**
 * Compile-time-only proof that the real lib `Account` structurally satisfies
 * `LibManagedAccount`. Never called; exists so a future `@spacemolt/lib` bump
 * that narrows `Account` fails typecheck here instead of silently drifting.
 */
function _accountSatisfiesLibManagedAccount(account: Account): LibManagedAccount {
	return account;
}
void _accountSatisfiesLibManagedAccount;

const player = (username: string, id: string, over: Partial<ClerkPlayer> = {}): ClerkPlayer => ({
	id,
	username,
	empire: "solarian",
	hidden: false,
	...over,
});

function setup(players: ClerkPlayer[]): { client: FakeClient; accounts: Map<string, FakeAccount> } {
	const accounts = new Map<string, FakeAccount>();
	for (const p of players) {
		accounts.set(p.username, new FakeAccount(p.id, p.username));
	}
	return { client: new FakeClient(players, accounts), accounts };
}

describe("LibAccountManager", () => {
	test("connect() connects owned players and indexes by player_id and username", async () => {
		const { client } = setup([player("Alpha", "pid-a"), player("Beta", "pid-b")]);
		const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
		await mgr.connect();

		expect(mgr.size).toBe(2);
		expect(mgr.getByPlayerId("pid-a")).toBeDefined();
		expect(mgr.getByUsername("beta")).toBeDefined(); // case-insensitive
		expect(mgr.getByUsername("Beta")).toBe(mgr.getByPlayerId("pid-b"));
	});

	test("connect() passes the config filter to connectOwned", async () => {
		const { client } = setup([player("Alpha", "pid-a"), player("Beta", "pid-b")]);
		const mgr = new LibAccountManager(client, {
			clerkApiKey: "k",
			filter: { usernames: ["Alpha"] },
		});
		await mgr.connect();

		expect(mgr.size).toBe(1);
		expect(mgr.getByUsername("alpha")).toBeDefined();
		expect(mgr.getByUsername("beta")).toBeUndefined();
		expect(client.lastFilter).toBeDefined();
	});

	test("connect() indexes each account as it connects, not after the whole batch resolves", async () => {
		const { accounts } = setup([player("Alpha", "pid-a"), player("Beta", "pid-b")]);
		let resolveBeta: () => void = () => {};
		const betaGate = new Promise<void>((resolve) => {
			resolveBeta = resolve;
		});
		const connectedListeners = new Set<(account: LibManagedAccount) => void>();
		const client: AccountClientLike = {
			connectOwned: async (opts) => {
				const alpha = accounts.get("Alpha") as unknown as LibManagedAccount;
				const beta = accounts.get("Beta") as unknown as LibManagedAccount;
				opts.onConnect?.(alpha);
				for (const listener of connectedListeners) listener(alpha);
				await betaGate;
				opts.onConnect?.(beta);
				for (const listener of connectedListeners) listener(beta);
				return [alpha, beta];
			},
			connect: () => Promise.reject(new Error("not used by this test")),
			register: () => Promise.reject(new Error("not used by this test")),
			listOwnedPlayers: () => Promise.resolve([]),
			accounts: () => [],
			account: () => undefined,
			remove: () => Promise.resolve(),
			closeAll: () => {},
			onAccountConnected: (listener) => {
				connectedListeners.add(listener);
				return () => connectedListeners.delete(listener);
			},
			onAccountReconnected: () => () => {},
			onAccountDisconnected: () => () => {},
		};
		const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
		const connectPromise = mgr.connect();

		// Give the onConnect microtask for Alpha a chance to run while Beta is
		// still gated — this is the "single connection shouldn't wait on the
		// whole fleet" behavior connectOwned's onConnect callback exists for.
		await Promise.resolve();
		expect(mgr.getByPlayerId("pid-a")).toBeDefined();
		expect(mgr.getByPlayerId("pid-b")).toBeUndefined();

		resolveBeta();
		await connectPromise;
		expect(mgr.getByPlayerId("pid-b")).toBeDefined();
	});

	test("connect(onAccountReady) fires once per account, after that account is already indexed", async () => {
		const { client } = setup([player("Alpha", "pid-a"), player("Beta", "pid-b")]);
		const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
		const seenAlreadyIndexed: boolean[] = [];
		const readyIds: string[] = [];

		await mgr.connect((account) => {
			readyIds.push(account.player?.id ?? "?");
			seenAlreadyIndexed.push(mgr.getByPlayerId(account.player?.id ?? "") === account);
		});

		expect(readyIds.sort()).toEqual(["pid-a", "pid-b"]);
		expect(seenAlreadyIndexed).toEqual([true, true]);
	});

	test("wires onStateChange per account, passing playerId and the account", async () => {
		const { client, accounts } = setup([player("Alpha", "pid-a"), player("Beta", "pid-b")]);
		const events: Array<{ playerId: string; changed: string[]; accountId: string | undefined }> =
			[];
		const mgr = new LibAccountManager(
			client,
			{ clerkApiKey: "k" },
			{
				onStateChange: (playerId, changed, account) =>
					events.push({ playerId, changed, accountId: account.id }),
			},
		);
		await mgr.connect();

		// connect() also fires onChange once per account as a state backfill
		// (see tests/state/attach-projector.test.ts); clear those before
		// asserting on the emit this test cares about.
		events.length = 0;
		accounts.get("Beta")?.emitStateChange(["location", "ship"]);
		expect(events).toEqual([
			{ playerId: "pid-b", changed: ["location", "ship"], accountId: "Beta" },
		]);
	});

	test("a throwing onStateChange handler is caught and logged, not left to escape into the lib", async () => {
		// Regression: an onStateChange consumer failure (e.g. the SQLite projector)
		// must never propagate back into the lib's frame routing — it should be
		// caught and logged here so it's visible in daemon.log, and so subsequent
		// state changes for the same account keep being delivered normally.
		const { client, accounts } = setup([player("Alpha", "pid-a")]);
		const seen: string[][] = [];
		let calls = 0;
		const mgr = new LibAccountManager(
			client,
			{ clerkApiKey: "k" },
			{
				onStateChange: (_playerId, changed) => {
					calls++;
					if (calls === 1) throw new Error("simulated: projector failed");
					seen.push(changed);
				},
			},
		);
		await expect(mgr.connect()).resolves.toBeUndefined();
		accounts.get("Alpha")?.emitStateChange(["location"]);
		expect(seen).toEqual([["location"]]);
	});

	test("wires onDrift, passing the pre- and post-refresh state plus the account", async () => {
		const { client, accounts } = setup([player("Alpha", "pid-a")]);
		const account = accounts.get("Alpha") as unknown as FakeAccount & {
			refresh: () => Promise<GameState>;
		};
		// Override BEFORE connect(): indexAndWire binds the original refresh at
		// connect time, so an override afterward would never be called.
		account.refresh = () => {
			account.emitStateChange([], { player: { credits: 500 } } as unknown as GameState);
			return Promise.resolve(account.state);
		};

		const drifts: Array<{
			playerId: string;
			before: GameState;
			after: GameState;
			accountId: string | undefined;
		}> = [];
		const mgr = new LibAccountManager(
			client,
			{ clerkApiKey: "k" },
			{
				onDrift: (playerId, before, after, drAccount) =>
					drifts.push({ playerId, before, after, accountId: drAccount.id }),
			},
		);
		await mgr.connect();

		await mgr.getByPlayerId("pid-a")?.refresh();

		expect(drifts).toEqual([
			{
				playerId: "pid-a",
				before: {},
				after: partial<GameState>({ player: { credits: 500 } }),
				accountId: "Alpha",
			},
		]);
	});

	test("calls onDrift even when refresh() returns unchanged state — diffing is the caller's job", async () => {
		const { client } = setup([player("Alpha", "pid-a")]);
		const drifts: unknown[] = [];
		const mgr = new LibAccountManager(
			client,
			{ clerkApiKey: "k" },
			{ onDrift: (playerId, before, after) => drifts.push({ playerId, before, after }) },
		);
		await mgr.connect();

		await mgr.getByPlayerId("pid-a")?.refresh();

		expect(drifts).toHaveLength(1);
	});

	test("wires onCraftingUpdate, passing playerId, the event, and the account", async () => {
		const { client, accounts } = setup([player("Alpha", "pid-a")]);
		const updates: Array<{ playerId: string; runsDone: number; accountId: string | undefined }> =
			[];
		const mgr = new LibAccountManager(
			client,
			{ clerkApiKey: "k" },
			{
				onCraftingUpdate: (playerId, event, account) =>
					updates.push({
						playerId,
						runsDone: (event as { jobs: Array<{ runs_done: number }> }).jobs[0]?.runs_done ?? -1,
						accountId: account.id,
					}),
			},
		);
		await mgr.connect();

		accounts.get("Alpha")?.emitNotification("crafting_update", {
			tick: 100,
			jobs: [
				{
					job_id: "job-1",
					completed: false,
					deposited: [],
					mode: "craft",
					recipe: "widget",
					runs_done: 2,
					runs_remaining: 3,
					storage: "personal",
					venue: "workshop",
				},
			],
		});

		expect(updates).toEqual([{ playerId: "pid-a", runsDone: 2, accountId: "Alpha" }]);
	});

	test("a throwing onCraftingUpdate handler is caught and logged, not left to escape into the lib", async () => {
		const { client, accounts } = setup([player("Alpha", "pid-a")]);
		const mgr = new LibAccountManager(
			client,
			{ clerkApiKey: "k" },
			{
				onCraftingUpdate: () => {
					throw new Error("controller already closed");
				},
			},
		);
		await mgr.connect();

		expect(() =>
			accounts.get("Alpha")?.emitNotification("crafting_update", {
				tick: 100,
				jobs: [
					{
						job_id: "job-1",
						completed: false,
						deposited: [],
						mode: "craft",
						recipe: "widget",
						runs_done: 2,
						runs_remaining: 3,
						storage: "personal",
						venue: "workshop",
					},
				],
			}),
		).not.toThrow();
	});

	test("wires onCombatUpdate for every combat notification type, passing playerId, type, payload, and the account", async () => {
		const { client, accounts } = setup([player("Alpha", "pid-a")]);
		const updates: Array<{ playerId: string; type: string; accountId: string | undefined }> = [];
		const mgr = new LibAccountManager(
			client,
			{ clerkApiKey: "k" },
			{
				onCombatUpdate: (playerId, type, _payload, account) =>
					updates.push({ playerId, type, accountId: account.id }),
			},
		);
		await mgr.connect();

		const account = accounts.get("Alpha");
		account?.emitNotification("battle_alert", { battle_id: "b1" });
		account?.emitNotification("battle_started", { battle_id: "b1" });
		account?.emitNotification("battle_joined", { player_id: "pid-a" });
		account?.emitNotification("battle_update", { battle_id: "b1" });
		account?.emitNotification("battle_damage", { attacker_id: "pid-a" });
		account?.emitNotification("battle_ended", { battle_id: "b1" });
		account?.emitNotification("battle_left", { player_id: "pid-a" });
		account?.emitNotification("player_died", { clone_cost: 100 });
		account?.emitNotification("player_kill", { victim: "someone" });

		expect(updates.map((u) => u.type)).toEqual([
			"battle_alert",
			"battle_started",
			"battle_joined",
			"battle_update",
			"battle_damage",
			"battle_ended",
			"battle_left",
			"player_died",
			"player_kill",
		]);
		expect(updates.every((u) => u.playerId === "pid-a" && u.accountId === "Alpha")).toBe(true);
	});

	test("a throwing onCombatUpdate handler is caught and logged, not left to escape into the lib", async () => {
		const { client, accounts } = setup([player("Alpha", "pid-a")]);
		const mgr = new LibAccountManager(
			client,
			{ clerkApiKey: "k" },
			{
				onCombatUpdate: () => {
					throw new Error("controller already closed");
				},
			},
		);
		await mgr.connect();

		expect(() =>
			accounts.get("Alpha")?.emitNotification("battle_started", { battle_id: "b1" }),
		).not.toThrow();
	});

	test("connect() skips accounts with no player_id", async () => {
		const players = [player("Ghost", "")]; // FakeAccount(playerId="") -> player.id === "" is falsy
		const accounts = new Map<string, FakeAccount>();
		accounts.set("Ghost", new FakeAccount("", "Ghost"));
		const client = new FakeClient(players, accounts);
		const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
		await mgr.connect();
		expect(mgr.size).toBe(0);
		expect(mgr.getByUsername("ghost")).toBeUndefined();
	});

	test("disconnect(playerId) closes and removes the account", async () => {
		const { client, accounts } = setup([player("Alpha", "pid-a")]);
		const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
		await mgr.connect();

		await mgr.disconnect("pid-a");
		expect(mgr.size).toBe(0);
		expect(mgr.getByPlayerId("pid-a")).toBeUndefined();
		expect(mgr.getByUsername("alpha")).toBeUndefined();
		expect(accounts.get("Alpha")?.closed).toBe(true);
	});

	test("disconnect(playerId) evicts from the lib client and clears indexes", async () => {
		const { client, accounts } = setup([player("Alpha", "pid-a")]);
		const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
		await mgr.connect();
		await mgr.disconnect("pid-a");
		expect(mgr.size).toBe(0);
		expect(mgr.getByPlayerId("pid-a")).toBeUndefined();
		expect(mgr.getByUsername("alpha")).toBeUndefined();
		expect(accounts.get("Alpha")?.closed).toBe(true);
		expect(client.account("Alpha")).toBeUndefined(); // removed from the client registry
	});

	test("disconnectAll closes every account", async () => {
		const { client, accounts } = setup([player("Alpha", "pid-a"), player("Beta", "pid-b")]);
		const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
		await mgr.connect();

		mgr.disconnectAll();
		expect(mgr.size).toBe(0);
		expect(accounts.get("Alpha")?.closed).toBe(true);
		expect(accounts.get("Beta")?.closed).toBe(true);
	});

	test("a reconnect happens in place — the same instance stays indexed, no re-index needed", async () => {
		const { client, accounts } = setup([player("Alpha", "pid-a")]);
		const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
		await mgr.connect();

		const original = mgr.getByPlayerId("pid-a");
		expect(original).toBe(accounts.get("Alpha"));

		client.simulateReconnected("Alpha");

		expect(mgr.getByPlayerId("pid-a")).toBe(original);
		expect(mgr.getByUsername("alpha")).toBe(original);
	});

	test("onStateChange keeps working on the original instance after a reconnect, with no double-wiring", async () => {
		const { client, accounts } = setup([player("Alpha", "pid-a")]);
		const stateChanges: string[][] = [];
		const mgr = new LibAccountManager(
			client,
			{ clerkApiKey: "k" },
			{ onStateChange: (_playerId, changed) => stateChanges.push(changed) },
		);
		await mgr.connect();
		stateChanges.length = 0; // clear the connect-time backfill call

		client.simulateReconnected("Alpha");

		const account = accounts.get("Alpha") as FakeAccount;
		account.emitStateChange(["ship"]);
		expect(stateChanges).toEqual([["ship"]]);
	});

	test("onAccountDisconnected is logged and does not throw", async () => {
		const { client } = setup([player("Alpha", "pid-a")]);
		const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
		await mgr.connect();

		expect(() => {
			client.simulateDisconnected("Alpha", new ConnectionClosedError("session replaced", 4001));
		}).not.toThrow();
	});

	test("a terminal onAccountDisconnected purges the dead account from both indexes", async () => {
		const { client } = setup([player("Alpha", "pid-a"), player("Beta", "pid-b")]);
		const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
		await mgr.connect();

		expect(mgr.getByPlayerId("pid-a")).toBeDefined();
		expect(mgr.getByUsername("alpha")).toBeDefined();

		client.simulateDisconnected("Alpha", new ConnectionClosedError("session replaced", 4001));

		// The dead account must resolve as "not found", not as a stale, permanently
		// closed-socket instance — otherwise every later lookup (goal execution,
		// loop start) would keep sending on a socket that will never reconnect.
		expect(mgr.getByPlayerId("pid-a")).toBeUndefined();
		expect(mgr.getByUsername("alpha")).toBeUndefined();
		// Beta, untouched by the disconnect, must still resolve normally.
		expect(mgr.getByPlayerId("pid-b")).toBeDefined();
		expect(mgr.getByUsername("beta")).toBeDefined();
	});

	test("connectOne() indexes the account and backfills the projector", async () => {
		const { client } = setup([player("Alpha", "pid-a")]);
		const events: Array<{ playerId: string; changed: string[] }> = [];
		const mgr = new LibAccountManager(
			client,
			{ clerkApiKey: "k" },
			{ onStateChange: (playerId, changed) => events.push({ playerId, changed }) },
		);

		const account = await mgr.connectOne("Alpha");

		expect(account.id).toBe("Alpha");
		expect(mgr.getByPlayerId("pid-a")).toBe(account);
		expect(mgr.getByUsername("alpha")).toBe(account);
		// Backfill: onChange fires once with every section, same as connect().
		expect(events).toHaveLength(1);
		expect(events[0]?.playerId).toBe("pid-a");
		expect(events[0]?.changed.length).toBeGreaterThan(0);
	});

	test("connectOne() throws when the connected account has no player_id", async () => {
		const players = [player("Ghost", "")];
		const accounts = new Map<string, FakeAccount>();
		accounts.set("Ghost", new FakeAccount("", "Ghost"));
		const client = new FakeClient(players, accounts);
		const mgr = new LibAccountManager(client, { clerkApiKey: "k" }, { identityReadDelayMs: 1 });

		await expect(mgr.connectOne("Ghost")).rejects.toThrow("no player_id");
		// Dropped from the lib too, so adding it again doesn't get the same dead end.
		expect(client.account("Ghost")).toBeUndefined();
	});

	test("an account whose first state read failed is read again, then indexed", async () => {
		const ghost = new FakeAccount("", "Ghost");
		let reads = 0;
		ghost.refresh = () => {
			if (++reads === 1) return Promise.reject(new Error("read_repeat_limited"));
			ghost.playerId = "pid-ghost";
			return Promise.resolve(ghost.state);
		};
		const client = new FakeClient([player("Ghost", "pid-ghost")], new Map([["Ghost", ghost]]));
		const mgr = new LibAccountManager(client, { clerkApiKey: "k" }, { identityReadDelayMs: 1 });

		expect((await mgr.connectOne("Ghost")).id).toBe("Ghost");
		expect(mgr.getByPlayerId("pid-ghost")).toBeDefined();
	});

	test("connectOne() says why an account could not connect", async () => {
		const { client } = setup([player("Alpha", "pid-a")]);
		client.connectFailures.set("Alpha", new Error("token mint refused"));
		const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
		await expect(mgr.connectOne("Alpha")).rejects.toThrow("token mint refused");
	});

	test("onDrift sees the state from before, though the lib updates its object in place", async () => {
		const { client, accounts } = setup([player("Alpha", "pid-a")]);
		const account = accounts.get("Alpha") as FakeAccount;
		const live = { player: { credits: 1 } };
		account.emitStateChange([], live as never);
		account.refresh = () => {
			live.player = { credits: 500 };
			return Promise.resolve(account.state);
		};
		const seen: unknown[] = [];
		const mgr = new LibAccountManager(
			client,
			{ clerkApiKey: "k" },
			{ onDrift: (_id, before, after) => seen.push([before.player, after.player]) },
		);
		await mgr.connect();
		await mgr.getByPlayerId("pid-a")?.refresh();
		expect(seen).toEqual([[{ credits: 1 }, { credits: 500 }]]);
	});

	test("connectOne() connects an owned account never covered by an earlier connect()'s filter", async () => {
		// Reproduces the real bug: a fleet-wide connect() only ran with a filter
		// covering Alpha, so an unfiltered client.connect("Beta") would have
		// found no stored credentials for Beta. connectOne() must resolve Beta
		// straight from Clerk's owned-players list instead of depending on that
		// earlier connect() having already stored its credentials.
		const { client } = setup([player("Alpha", "pid-a"), player("Beta", "pid-b")]);
		const mgr = new LibAccountManager(client, {
			clerkApiKey: "k",
			filter: { usernames: ["Alpha"] },
		});
		await mgr.connect();
		expect(mgr.getByUsername("beta")).toBeUndefined();

		const account = await mgr.connectOne("Beta");

		expect(account.id).toBe("Beta");
		expect(mgr.getByPlayerId("pid-b")).toBe(account);
	});

	test("connectOne() throws a clear error when no owned account matches", async () => {
		const { client } = setup([player("Alpha", "pid-a")]);
		const mgr = new LibAccountManager(client, { clerkApiKey: "k" });

		await expect(mgr.connectOne("Nobody")).rejects.toThrow(/No account owned.*"Nobody"/);
	});

	test("connectOne() tracks isConnecting while the connect is in flight", async () => {
		const { client } = setup([player("Alpha", "pid-a")]);
		const mgr = new LibAccountManager(client, { clerkApiKey: "k" });

		expect(mgr.isConnecting("Alpha")).toBe(false);
		const promise = mgr.connectOne("Alpha");
		expect(mgr.isConnecting("alpha")).toBe(true); // case-insensitive
		await promise;
		expect(mgr.isConnecting("Alpha")).toBe(false);
	});

	test("register() indexes the new account and backfills the projector", async () => {
		const { client } = setup([]);
		const events: Array<{ playerId: string; changed: string[] }> = [];
		const mgr = new LibAccountManager(
			client,
			{ clerkApiKey: "k" },
			{ onStateChange: (playerId, changed) => events.push({ playerId, changed }) },
		);

		const { account, result } = await mgr.register({
			username: "NewPlayer",
			empire: "solarian",
		});

		expect(account.id).toBe("NewPlayer");
		expect(result.player_id).toBe("pid-NewPlayer");
		expect(mgr.getByPlayerId("pid-NewPlayer")).toBe(account);
		expect(mgr.getByUsername("newplayer")).toBe(account);
		expect(events).toHaveLength(1);
		expect(events[0]?.changed.length).toBeGreaterThan(0);
	});

	test("remove(playerId) clears both indexes (same effect as disconnect)", async () => {
		const { client, accounts } = setup([player("Alpha", "pid-a")]);
		const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
		await mgr.connect();

		await mgr.remove("pid-a");
		expect(mgr.size).toBe(0);
		expect(mgr.getByPlayerId("pid-a")).toBeUndefined();
		expect(mgr.getByUsername("alpha")).toBeUndefined();
		expect(accounts.get("Alpha")?.closed).toBe(true);
		expect(client.account("Alpha")).toBeUndefined();
	});

	test("listOwned() passes through the client's owned-player list", async () => {
		const { client } = setup([player("Alpha", "pid-a"), player("Beta", "pid-b")]);
		const mgr = new LibAccountManager(client, { clerkApiKey: "k" });

		const owned = await mgr.listOwned();
		expect(owned.map((p) => p.username)).toEqual(["Alpha", "Beta"]);
	});

	describe("listOwned() TTL cache", () => {
		afterEach(() => {
			spyOn(Date, "now").mockRestore();
		});

		test("repeated calls within the TTL hit the client's listOwnedPlayers only once", async () => {
			const { client } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });

			await mgr.listOwned();
			await mgr.listOwned();
			await mgr.listOwned();

			expect(client.listOwnedPlayersCallCount).toBe(1);
		});

		test("a call after the TTL expires refreshes from the client", async () => {
			const { client } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			const nowSpy = spyOn(Date, "now").mockReturnValue(1_000_000);

			await mgr.listOwned();
			expect(client.listOwnedPlayersCallCount).toBe(1);

			nowSpy.mockReturnValue(1_000_000 + 30_000); // still within the 60s TTL
			await mgr.listOwned();
			expect(client.listOwnedPlayersCallCount).toBe(1);

			nowSpy.mockReturnValue(1_000_000 + 60_001); // past the TTL
			await mgr.listOwned();
			expect(client.listOwnedPlayersCallCount).toBe(2);
		});
	});

	describe("state-freshness marking", () => {
		afterEach(() => {
			spyOn(Date, "now").mockRestore();
		});

		test("connect() records a real freshness timestamp (not just an untracked-is-fresh default)", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			const nowSpy = spyOn(Date, "now").mockReturnValue(1_000_000);
			await mgr.connect();
			nowSpy.mockRestore();

			const account = accounts.get("Alpha") as object;
			// Fresh immediately after connect...
			expect(isStateStale(account, undefined, 1_000_000 + 1_000)).toBe(false);
			// ...but stale once the TTL has actually elapsed since the recorded mark.
			// An untracked account (no markStateFresh call) would never go stale, so
			// this proves a real timestamp was recorded at connect time.
			expect(isStateStale(account, undefined, 1_000_000 + STATE_FRESHNESS_TTL_MS + 1)).toBe(true);
		});

		test("connectOne() records a real freshness timestamp (not just an untracked-is-fresh default)", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			const nowSpy = spyOn(Date, "now").mockReturnValue(1_000_000);
			await mgr.connectOne("Alpha");
			nowSpy.mockRestore();

			const account = accounts.get("Alpha") as object;
			expect(isStateStale(account, undefined, 1_000_000 + 1_000)).toBe(false);
			expect(isStateStale(account, undefined, 1_000_000 + STATE_FRESHNESS_TTL_MS + 1)).toBe(true);
		});

		test("an onStateChange emission re-marks the account fresh", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" }, { onStateChange: () => {} });
			await mgr.connect();

			const account = accounts.get("Alpha");
			if (!account) throw new Error("expected account");

			// Re-mark at a controlled instant, then prove the mark actually moved to
			// it (not just left at the earlier real-time connect() mark).
			const nowSpy = spyOn(Date, "now").mockReturnValue(1_000_000);
			account.emitStateChange(["ship"]);
			nowSpy.mockRestore();

			expect(isStateStale(account as object, undefined, 1_000_000 + 1_000)).toBe(false); // within TTL of the re-mark
			expect(isStateStale(account as object, undefined, 1_000_000 + 40_000)).toBe(true); // past TTL of the re-mark
		});

		test("a refresh that changes nothing still re-marks the account fresh", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" }, { onStateChange: () => {} });
			await mgr.connect();

			// The fake's refresh() fires no onStateChange, as the lib's does when the
			// re-read matches the cache.
			const account = mgr.getByPlayerId("pid-a");
			if (!account || account !== accounts.get("Alpha")) throw new Error("expected account");

			const nowSpy = spyOn(Date, "now").mockReturnValue(1_000_000);
			await account.refresh();
			nowSpy.mockRestore();

			expect(isStateStale(account as object, undefined, 1_000_000 + 1_000)).toBe(false);
			expect(isStateStale(account as object, undefined, 1_000_000 + 40_000)).toBe(true);
		});

		test("a failed refresh does not mark the account fresh", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const fake = accounts.get("Alpha") as unknown as { refresh: () => Promise<GameState> };
			fake.refresh = () => Promise.reject(new Error("read_repeat_limited"));
			const nowSpy = spyOn(Date, "now").mockReturnValue(1_000_000);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			await mgr.connect();

			nowSpy.mockReturnValue(1_000_000 + 40_000);
			await expect(mgr.getByPlayerId("pid-a")?.refresh()).rejects.toThrow("read_repeat_limited");
			nowSpy.mockRestore();

			expect(isStateStale(fake, undefined, 1_000_000 + 40_000)).toBe(true);
		});
	});
	describe("pirate radio", () => {
		test("forwards pirate_radio pushes to onPirateRadio", async () => {
			const events: Array<{ playerId: string; message: string; accountId: string | undefined }> =
				[];
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(
				client,
				{ clerkApiKey: "k" },
				{
					onPirateRadio: (playerId, event, account) =>
						events.push({ playerId, message: event.message, accountId: account.id }),
				},
			);
			await mgr.connect();

			accounts.get("Alpha")?.emitNotification("pirate_radio", {
				message: "we ride at dawn",
				pirate_name: "Blackvane",
				source_system: "sol",
			});

			expect(events).toEqual([
				{ playerId: "pid-a", message: "we ride at dawn", accountId: "Alpha" },
			]);
		});

		test("a throwing onPirateRadio handler is caught and logged, not left to escape into the lib", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(
				client,
				{ clerkApiKey: "k" },
				{
					onPirateRadio: () => {
						throw new Error("controller already closed");
					},
				},
			);
			await mgr.connect();

			expect(() =>
				accounts.get("Alpha")?.emitNotification("pirate_radio", {
					message: "boom",
					pirate_name: "Blackvane",
				}),
			).not.toThrow();
		});

		test("is not wired when no onPirateRadio handler is given", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			await mgr.connect();

			expect(() =>
				accounts.get("Alpha")?.emitNotification("pirate_radio", {
					message: "ignored",
					pirate_name: "Blackvane",
				}),
			).not.toThrow();
		});
	});

	describe("connection loss", () => {
		test("logs the moment a socket closes, with the server's close code and reason", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			await mgr.connect();

			const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
			accounts
				.get("Alpha")
				?.emitDisconnected(new ConnectionClosedError("WebSocket closed", 1011, "internal error"));
			const warnLines = warnSpy.mock.calls.map((c) => String(c[0])).join("\n");
			warnSpy.mockRestore();

			expect(warnLines).toContain(
				"[Alpha] Connection lost (code=1011, reason=internal error): WebSocket closed",
			);
		});

		test("logs each automatic rate-limit retry with its command and wait", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			await mgr.connect();

			const infoSpy = spyOn(console, "info").mockImplementation(() => {});
			accounts
				.get("Alpha")
				?.emitRateLimited({ command: "spacemolt.get_status", attempt: 2, delayMs: 1234.6 });
			const infoLines = infoSpy.mock.calls.map((c) => String(c[0])).join("\n");
			infoSpy.mockRestore();

			expect(infoLines).toContain(
				"[Alpha] Rate limited on spacemolt.get_status: retry 2 in 1235ms",
			);
		});

		test("installs the game-call gate and feeds it each rate-limit retry", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const gate = new GameCallGate();
			const installed: string[] = [];
			const held: Array<{ playerId: string; delayMs: number }> = [];
			gate.install = (playerId) => {
				installed.push(playerId);
			};
			gate.noteRateLimited = (playerId, delayMs) => {
				held.push({ playerId, delayMs });
			};
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" }, { gate });
			await mgr.connect();

			const infoSpy = spyOn(console, "info").mockImplementation(() => {});
			accounts
				.get("Alpha")
				?.emitRateLimited({ command: "spacemolt_storage.view", attempt: 1, delayMs: 41_000 });
			infoSpy.mockRestore();

			expect(installed).toEqual(["pid-a"]);
			expect(held).toEqual([{ playerId: "pid-a", delayMs: 41_000 }]);
		});

		test("feeds each closed connection to the game-call gate", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const gate = new GameCallGate();
			const seen: unknown[] = [];
			gate.noteConnectionClosed = (err) => {
				seen.push(err);
			};
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" }, { gate });
			await mgr.connect();

			const refusal = new ConnectionClosedError(
				"WebSocket connection closed",
				4003,
				"rate_limited retry_after=30",
			);
			const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
			accounts.get("Alpha")?.emitDisconnected(refusal);
			warnSpy.mockRestore();

			expect(seen).toEqual([refusal]);
		});

		test("still logs a close that carries no code", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			await mgr.connect();

			const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
			accounts.get("Alpha")?.emitDisconnected(new ConnectionClosedError("socket error"));
			const warnLines = warnSpy.mock.calls.map((c) => String(c[0])).join("\n");
			warnSpy.mockRestore();

			expect(warnLines).toContain("[Alpha] Connection lost (code=?): socket error");
		});
	});

	describe("warp-scrambler holds", () => {
		const hold = (event: "started" | "ended", targetId: string) => ({
			event,
			holder_id: "npc-customs",
			holder_name: "Pact Border I",
			message: "Customs inspection under way.",
			source: "customs",
			start_tick: 100,
			target_id: targetId,
			target_name: targetId === "pid-a" ? "Alpha" : "Stranger",
			...(event === "ended" ? { reason: "scan_over" } : {}),
		});

		test("logs a hold on our ship at warn and its end at info, and records it while it lasts", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			await mgr.connect();
			const alpha = accounts.get("Alpha");
			if (!alpha) throw new Error("no Alpha");

			const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
			const infoSpy = spyOn(console, "info").mockImplementation(() => {});
			alpha.emitNotification("hold_update", hold("started", "pid-a"));
			const recorded = activeHold(alpha);
			alpha.emitNotification("hold_update", hold("ended", "pid-a"));
			const warnLines = warnSpy.mock.calls.map((c) => String(c[0])).join("\n");
			const infoLines = infoSpy.mock.calls.map((c) => String(c[0])).join("\n");
			warnSpy.mockRestore();
			infoSpy.mockRestore();

			expect(recorded).toEqual({ source: "customs", holderName: "Pact Border I", startTick: 100 });
			expect(activeHold(alpha)).toBeUndefined();
			expect(warnLines).toContain("[Alpha] Held by Pact Border I (customs) since tick 100");
			expect(infoLines).toContain("[Alpha] Hold by Pact Border I (customs) ended: scan_over");
		});

		test("a hold this account places on another pilot is logged but not recorded as ours", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			await mgr.connect();
			const alpha = accounts.get("Alpha");
			if (!alpha) throw new Error("no Alpha");

			const infoSpy = spyOn(console, "info").mockImplementation(() => {});
			alpha.emitNotification("hold_update", hold("started", "pid-x"));
			const infoLines = infoSpy.mock.calls.map((c) => String(c[0])).join("\n");
			infoSpy.mockRestore();

			expect(activeHold(alpha)).toBeUndefined();
			expect(infoLines).toContain("[Alpha] Hold on Stranger (customs) started");
		});
	});

	describe("hazards and Pathfinder storms", () => {
		const hazard = (hull: number) => ({
			dose_pct: 8,
			hazard: { type: "radiation", severity: 3 },
			hull,
			max_hull: 400,
			message: "Radiation is burning through your hull.",
		});

		test("logs a hazard warning with the hull left, collapsing repeats per account", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a"), player("Bravo", "pid-b")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			await mgr.connect();

			const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
			accounts.get("Alpha")?.emitNotification("hazard_warning", hazard(368));
			accounts.get("Alpha")?.emitNotification("hazard_warning", hazard(336));
			accounts.get("Bravo")?.emitNotification("hazard_warning", hazard(390));
			const lines = warnSpy.mock.calls.map((c) => String(c[0]));
			warnSpy.mockRestore();

			const alpha = lines.filter((l) => l.includes("[Alpha] Hazard"));
			expect(alpha).toHaveLength(1);
			expect(alpha[0]).toContain("Hazard radiation (severity 3): hull 368/400, 8% per dose");
			// Another account's first warning is not hidden by Alpha's repeats.
			expect(lines.some((l) => l.includes("[Bravo] Hazard"))).toBe(true);
		});

		test("forwards every hazard warning to onHazardWarning, including collapsed repeats", async () => {
			// The reactor must see each dose — a tolerate floor can be crossed on a
			// warning the log line suppressed.
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const seen: Array<{ playerId: string; hull: number }> = [];
			const mgr = new LibAccountManager(
				client,
				{ clerkApiKey: "k" },
				{ onHazardWarning: (playerId, w) => seen.push({ playerId, hull: w.hull }) },
			);
			await mgr.connect();

			const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
			accounts.get("Alpha")?.emitNotification("hazard_warning", hazard(368));
			accounts.get("Alpha")?.emitNotification("hazard_warning", hazard(336));
			warnSpy.mockRestore();

			expect(seen).toEqual([
				{ playerId: "pid-a", hull: 368 },
				{ playerId: "pid-a", hull: 336 },
			]);
		});

		test("logs every storm deflection at warn", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			await mgr.connect();

			const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
			for (let i = 0; i < 2; i++) {
				accounts.get("Alpha")?.emitNotification("pathfinder_storm", {
					deflected: true,
					message: "Pushed off course.",
				});
			}
			const lines = warnSpy.mock.calls.map((c) => String(c[0]));
			warnSpy.mockRestore();

			expect(lines.filter((l) => l.includes("[Alpha] Pathfinder storm deflected"))).toHaveLength(2);
		});

		test("collapses buffeting that left the heading alone, at info", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			await mgr.connect();

			const infoSpy = spyOn(console, "info").mockImplementation(() => {});
			for (let i = 0; i < 3; i++) {
				accounts
					.get("Alpha")
					?.emitNotification("pathfinder_storm", { deflected: false, message: "Buffeted." });
			}
			const lines = infoSpy.mock.calls.map((c) => String(c[0]));
			infoSpy.mockRestore();

			expect(
				lines.filter((l) => l.includes("[Alpha] Pathfinder storm, heading held")),
			).toHaveLength(1);
		});
	});

	describe("market updates", () => {
		test("forwards market_update pushes to onMarketUpdate", async () => {
			const events: Array<{ playerId: string; baseId: string }> = [];
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(
				client,
				{ clerkApiKey: "k" },
				{ onMarketUpdate: (playerId, event) => events.push({ playerId, baseId: event.base_id }) },
			);
			await mgr.connect();

			accounts.get("Alpha")?.emitNotification("market_update", {
				base_id: "sol_base",
				tick: 3,
				items: [],
			});

			expect(events).toEqual([{ playerId: "pid-a", baseId: "sol_base" }]);
		});

		test("a throwing onMarketUpdate handler is caught, not left to escape into the lib", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(
				client,
				{ clerkApiKey: "k" },
				{
					onMarketUpdate: () => {
						throw new Error("controller already closed");
					},
				},
			);
			await mgr.connect();

			expect(() =>
				accounts.get("Alpha")?.emitNotification("market_update", {
					base_id: "sol_base",
					tick: 3,
					items: [],
				}),
			).not.toThrow();
		});
	});

	describe("battle feed", () => {
		test("forwards battle_feed_update pushes and reconnects, and contains a throwing handler", async () => {
			const error = spyOn(console, "error").mockImplementation(() => {});
			const seen: string[] = [];
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(
				client,
				{ clerkApiKey: "k" },
				{
					onBattleFeedUpdate: (event, account) => {
						seen.push(`update ${event.tick} ${account.id}`);
						throw new Error("stream gone");
					},
					onReconnected: (account) => {
						seen.push(`reconnected ${account.id}`);
						throw new Error("stream gone");
					},
				},
			);
			await mgr.connect();

			accounts.get("Alpha")?.emitNotification("battle_feed_update", { tick: 3, updates: [] });
			client.simulateReconnected("Alpha");

			expect(seen).toEqual(["update 3 Alpha", "reconnected Alpha"]);
			error.mockRestore();
		});
	});

	describe("observation updates", () => {
		test("forwards observation_update pushes to onObservationUpdate", async () => {
			const events: Array<{ playerId: string; tick: number; accountId: string | undefined }> = [];
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(
				client,
				{ clerkApiKey: "k" },
				{
					onObservationUpdate: (playerId, event, account) =>
						events.push({ playerId, tick: event.tick, accountId: account.id }),
				},
			);
			await mgr.connect();

			accounts.get("Alpha")?.emitNotification("observation_update", {
				poi_id: "sol_asteroid_belt",
				system_id: "sol",
				tick: 12,
				unknown_signature: false,
			});

			expect(events).toEqual([{ playerId: "pid-a", tick: 12, accountId: "Alpha" }]);
		});

		test("a throwing onObservationUpdate handler is caught and logged, not left to escape into the lib", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(
				client,
				{ clerkApiKey: "k" },
				{
					onObservationUpdate: () => {
						throw new Error("controller already closed");
					},
				},
			);
			await mgr.connect();

			expect(() =>
				accounts.get("Alpha")?.emitNotification("observation_update", {
					poi_id: "sol_asteroid_belt",
					system_id: "sol",
					tick: 1,
					unknown_signature: false,
				}),
			).not.toThrow();
		});

		test("is not wired when no onObservationUpdate handler is given", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			await mgr.connect();

			expect(() =>
				accounts.get("Alpha")?.emitNotification("observation_update", {
					poi_id: "sol_asteroid_belt",
					system_id: "sol",
					tick: 1,
					unknown_signature: false,
				}),
			).not.toThrow();
		});
	});

	describe("server notices", () => {
		test("logs a system-channel chat message at debug, not info", async () => {
			// System-channel chat is an NPC/customs firehose in production, so it is
			// classified but kept off INFO. It stays reachable at debug.
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			await mgr.connect();

			setLogLevel("debug");
			const infoSpy = spyOn(console, "info").mockImplementation(() => {});
			const debugSpy = spyOn(console, "debug").mockImplementation(() => {});
			accounts.get("Alpha")?.emitNotification("chat_message", {
				channel: "system",
				content: "customs inspection pending",
			});
			const infoLines = infoSpy.mock.calls.map((c) => String(c[0])).join("\n");
			const debugLines = debugSpy.mock.calls.map((c) => String(c[0])).join("\n");
			infoSpy.mockRestore();
			debugSpy.mockRestore();
			setLogLevel("info");

			expect(debugLines).toContain("customs inspection pending");
			expect(infoLines).not.toContain("server notice");
		});

		test("logs an undocumented push type at debug, not info", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			await mgr.connect();

			setLogLevel("debug");
			const infoSpy = spyOn(console, "info").mockImplementation(() => {});
			const debugSpy = spyOn(console, "debug").mockImplementation(() => {});
			accounts.get("Alpha")?.emitNotification("some_new_push", { seconds: 30 });
			const infoLines = infoSpy.mock.calls.map((c) => String(c[0])).join("\n");
			const debugLines = debugSpy.mock.calls.map((c) => String(c[0])).join("\n");
			infoSpy.mockRestore();
			debugSpy.mockRestore();
			setLogLevel("info");

			expect(debugLines).toContain("undocumented-push");
			expect(infoLines).not.toContain("server notice");
		});

		test("keeps high-volume gameplay traffic off INFO entirely", async () => {
			// Regression guard: these are the frames that buried the restart warning
			// at a ratio of roughly 600:1 when every classified notice logged at INFO.
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			await mgr.connect();

			const infoSpy = spyOn(console, "info").mockImplementation(() => {});
			const account = accounts.get("Alpha");
			account?.emitNotification("ok", { action: "jump", destination: "sol" });
			account?.emitNotification("complete_mission", { mission_id: "m1" });
			account?.emitNotification("chat_message", { channel: "system", content: "customs" });
			const infoLines = infoSpy.mock.calls.map((c) => String(c[0])).join("\n");
			infoSpy.mockRestore();

			expect(infoLines).not.toContain("server notice");
		});

		test("does not log ordinary gameplay pushes or player chat", async () => {
			const { client, accounts } = setup([player("Alpha", "pid-a")]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			await mgr.connect();

			const infoSpy = spyOn(console, "info").mockImplementation(() => {});
			accounts.get("Alpha")?.emitNotification("mining_yield", { quantity: 3 });
			accounts.get("Alpha")?.emitNotification("chat_message", {
				channel: "global",
				content: "anyone selling ore?",
			});
			const logged = infoSpy.mock.calls.map((c) => String(c[0])).join("\n");
			infoSpy.mockRestore();

			expect(logged).not.toContain("server notice");
		});

		test("a fleet-wide restart broadcast logs once, not once per account", async () => {
			const { client, accounts } = setup([
				player("Alpha", "pid-a"),
				player("Beta", "pid-b"),
				player("Gamma", "pid-c"),
			]);
			const mgr = new LibAccountManager(client, { clerkApiKey: "k" });
			await mgr.connect();

			const infoSpy = spyOn(console, "info").mockImplementation(() => {});
			for (const id of ["Alpha", "Beta", "Gamma"]) {
				accounts.get(id)?.emitNotification("server_restart_warning", {
					message: "Server restarting for deploy",
					seconds_until_restart: 30,
				});
			}
			const lines = infoSpy.mock.calls
				.map((c) => String(c[0]))
				.filter((line) => line.includes("server notice"));
			infoSpy.mockRestore();

			expect(lines).toHaveLength(1);
		});
	});
});
