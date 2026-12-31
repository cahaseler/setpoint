import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	CombatEnvelope,
	CombatMode,
	CraftingUpdateEnvelope,
	CraftingUpdateEvent,
	MarketUpdateEnvelope,
	ObservationUpdateEnvelope,
	PirateRadioEnvelope,
} from "@setpoint/protocol";
import {
	type ClerkPlayer,
	ConnectionClosedError,
	type GameState,
	SpacemoltError,
} from "@spacemolt/lib";
import { GameCallGate } from "../../src/accounts/game-call-gate.js";
import type { CombatModeStore } from "../../src/combat/combat-mode-store.js";
import { HazardModeStore } from "../../src/combat/hazard-mode-store.js";
import { markStateFresh } from "../../src/dispatcher/state-freshness.js";
import { Lifecycle } from "../../src/lifecycle/lifecycle.js";
import { EventStreams } from "../../src/server/event-stream.js";
import {
	type HandlerContext,
	handleAbortAccount,
	handleAddAccount,
	handleBattleFeedEvents,
	handleBattleLogEvents,
	handleCombatEvents,
	handleCraftingEvents,
	handleDashboardData,
	handleDeleteAccount,
	handleEnsureFleetAsync,
	handleExecuteGoal,
	handleExecuteGoalAsync,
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
	handleRegisterAccount,
	handleRestartNotice,
	handleSetCombatMode,
	handleSetHazardMode,
	handleSetLogLevel,
	handleStartLoop,
	handleStopLoop,
	runBatchGoal,
} from "../../src/server/handlers.js";
import { JobManager } from "../../src/server/job-manager.js";
import type { LoopManager, LoopStatus } from "../../src/server/loop-manager.js";
import { BattleFeed } from "../../src/state/battle-feed.js";
import { CraftingEventsStore } from "../../src/state/crafting-events-store.js";
import { createMemoryDatabase } from "../../src/state/database.js";
import { createEventBuffer } from "../../src/state/event-buffer.js";
import { MarketSubscriptionKeeper } from "../../src/state/market-subscription.js";
import { ObservationSubscriptionKeeper } from "../../src/state/observation-subscription.js";
import type { StateStore } from "../../src/state/store.js";
import type { StoredGameState } from "../../src/state/store.js";
import {
	FakeLibManagedAccount,
	type FakeLibManagerOverrides,
	makeFakeLibManager,
} from "../dispatcher/lib-fakes.js";
import type { DeepPartial } from "../helpers/deep-partial.js";
import { makeObservationUpdateEvent } from "../helpers/observation.js";
import { makePirateRadioEvent } from "../helpers/pirate-radio.js";

// ── Mock Factories ───────────────────────────────────────────────────

/** In-memory stand-in for CombatModeStore — no filesystem I/O, same get/set/clear contract. */
class FakeCombatModeStore {
	private readonly modes = new Map<string, CombatMode>();
	get(playerId: string): CombatMode {
		return this.modes.get(playerId) ?? "flee";
	}
	set(playerId: string, mode: CombatMode): Promise<void> {
		this.modes.set(playerId, mode);
		return Promise.resolve();
	}
	clear(playerId: string): Promise<void> {
		this.modes.delete(playerId);
		return Promise.resolve();
	}
}

function makeAccount(
	playerId: string,
	username = "TestPlayer",
	state?: GameState,
): FakeLibManagedAccount {
	return new FakeLibManagedAccount({
		playerId,
		username,
		...(state ? { state } : {}),
	});
}

function makeState(overrides: DeepPartial<StoredGameState> = {}): StoredGameState {
	return {
		player: undefined,
		ship: undefined,
		cargo: undefined,
		location: undefined,
		modules: undefined,
		skills: undefined,
		missions: undefined,
		queue: undefined,
		updatedAt: new Date().toISOString(),
		// Fixtures name only the fields a test is about; the cast is the seam
		// between that and the complete stored shape.
		...overrides,
	} as StoredGameState;
}

function makeContext(
	overrides: Partial<{
		accounts: FakeLibManagedAccount[];
		state: StoredGameState | null;
		loopStatus: LoopStatus | undefined;
		loopRunning: boolean;
		/** Owned-but-not-connected players returned by manager.listOwned(). */
		owned: ClerkPlayer[];
		/** Usernames/ids the manager reports as currently connecting. */
		connecting: string[];
	}> &
		FakeLibManagerOverrides = {},
): HandlerContext {
	const accounts = overrides.accounts ?? [];

	const managerOverrides: FakeLibManagerOverrides = {
		listOwned: overrides.listOwned ?? (() => Promise.resolve(overrides.owned ?? [])),
		isConnecting:
			overrides.isConnecting ??
			((idOrUsername: string) =>
				(overrides.connecting ?? []).some((u) => u.toLowerCase() === idOrUsername.toLowerCase())),
		...(overrides.connectOne ? { connectOne: overrides.connectOne } : {}),
		...(overrides.register ? { register: overrides.register } : {}),
		...(overrides.remove ? { remove: overrides.remove } : {}),
	};
	const manager = makeFakeLibManager(accounts, managerOverrides);

	const store = {
		getState: mock(() => overrides.state ?? null),
		getSection: mock((_id: string, section: string) => {
			const s = overrides.state;
			if (!s) return undefined;
			return s[section as keyof StoredGameState];
		}),
		getAllAccountIds: mock(() => []),
	} as unknown as StateStore;

	const loopManager = {
		getStatus: mock(() => overrides.loopStatus),
		isRunning: mock(() => overrides.loopRunning ?? false),
		startMiningLoop: mock(() => ({
			type: "mining",
			startedAt: new Date().toISOString(),
			running: true,
		})),
		startEnhancedMiningLoop: mock(() => ({
			type: "enhanced-mining",
			startedAt: new Date().toISOString(),
			running: true,
		})),
		startSalvageLoop: mock(() => ({
			type: "salvage",
			startedAt: new Date().toISOString(),
			running: true,
		})),
		startTowSalvageLoop: mock(() => ({
			type: "tow-salvage",
			startedAt: new Date().toISOString(),
			running: true,
		})),
		startTradingLoop: mock(() => ({
			type: "trading",
			startedAt: new Date().toISOString(),
			running: true,
		})),
		startHaulingLoop: mock(() => ({
			type: "hauling",
			startedAt: new Date().toISOString(),
			running: true,
		})),
		startStorageTransferLoop: mock(() => ({
			type: "storage-transfer",
			startedAt: new Date().toISOString(),
			running: true,
		})),
		startExplorationLoop: mock(() => ({
			type: "exploration",
			startedAt: new Date().toISOString(),
			running: true,
		})),
		startGuardLoop: mock(() => ({
			type: "guard",
			startedAt: new Date().toISOString(),
			running: true,
		})),
		abortLoop: mock(() => overrides.loopRunning ?? false),
		forceRemove: mock(() => {}),
		getPromise: mock(() => (overrides.loopRunning ? Promise.resolve() : undefined)),
		getProgress: mock(() => undefined),
		patchLoopOptions: mock((_id: string, _patch: Record<string, unknown>) =>
			overrides.loopStatus ? { ...overrides.loopStatus, options: { patched: true } } : undefined,
		),
		saveLoopConfig: mock(() => Promise.resolve()),
		deleteLoopConfig: mock(() => Promise.resolve()),
	} as unknown as LoopManager;

	return {
		manager,
		store,
		loopManager,
		jobManager: new JobManager(createMemoryDatabase()),
		client: {} as HandlerContext["client"],
		configDir: "config",
		startedAt: "2026-01-01T00:00:00.000Z",
		executingGoals: new Map(),
		claimedAccounts: new Set(),
		craftingEventsStore: new CraftingEventsStore(),
		combatEventsStore: createEventBuffer<CombatEnvelope>(),
		pirateRadioStore: createEventBuffer<PirateRadioEnvelope>(),
		observationEventsStore: createEventBuffer<ObservationUpdateEnvelope>(),
		observationSubscriptions: new ObservationSubscriptionKeeper(),
		marketEventsStore: createEventBuffer<string>(),
		marketSubscriptions: new MarketSubscriptionKeeper(),
		battleFeed: new BattleFeed(() => accounts),
		gameCallGate: new GameCallGate(),
		hazardModeStore: { get: () => ({ mode: "retreat" }) } as unknown as HazardModeStore,
		lifecycle: new Lifecycle(),
		eventStreams: new EventStreams(),
		combatModeStore: new FakeCombatModeStore() as unknown as CombatModeStore,
	};
}

/** Let background work started by a handler run to completion. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

/** A POST with a JSON body, for the ownership tests. */
const post = (body: unknown): Request =>
	new Request("http://localhost/", {
		method: "POST",
		body: JSON.stringify(body),
		headers: { "Content-Type": "application/json" },
	});

const MINING_OPTIONS = {
	miningSystemId: "sol",
	beltPoiId: "belt",
	sellSystemId: "sol",
	sellStationPoiId: "station",
	sellBaseId: "base",
};

/** An account whose first state read blocks until `finish` is called. */
function accountWithSlowRead(): { account: FakeLibManagedAccount; finish: () => void } {
	const account = makeAccount("p1", "Al", {
		location: { system_id: "sol", poi_id: "station", docked_at: "base" },
	} as GameState);
	markStateFresh(account, 0);
	let finish = (): void => {};
	const blocked = new Promise<void>((resolve) => {
		finish = resolve;
	});
	account.refresh = async () => {
		await blocked;
		return account.state;
	};
	return { account, finish };
}

// ── Ship ownership ───────────────────────────────────────────────────

describe("one driver per ship", () => {
	const quiet = (): (() => void) => {
		const spies = [
			spyOn(console, "warn").mockImplementation(() => {}),
			spyOn(console, "error").mockImplementation(() => {}),
		];
		return () => {
			for (const spy of spies) spy.mockRestore();
		};
	};

	test("an async goal answers its job id while the first state read is still waiting", async () => {
		const { account, finish } = accountWithSlowRead();
		const ctx = makeContext({ accounts: [account] });
		const res = await handleExecuteGoalAsync(
			post({ type: "ensure-undocked" }),
			{ playerId: "p1" },
			ctx,
		);
		expect(res.status).toBe(202);
		expect(account.calls).toHaveLength(0);
		finish();
		await settle();
		expect(account.calls.map((c) => c.action)).toContain("undock");
	});

	test("an async goal aborted during its first state read never starts", async () => {
		const { account, finish } = accountWithSlowRead();
		const ctx = makeContext({ accounts: [account] });
		const res = await handleExecuteGoalAsync(
			post({ type: "ensure-undocked" }),
			{ playerId: "p1" },
			ctx,
		);
		const { job_id } = (await res.json()) as { job_id: string };
		await handleAbortAccount(post({ force: true }), { playerId: "p1" }, ctx);
		finish();
		await settle();
		expect(account.calls).toHaveLength(0);
		expect(ctx.jobManager.get(job_id)?.outcome).toBe("aborted");
	});

	test("a sync goal aborted during its first state read never starts", async () => {
		const restore = quiet();
		const { account, finish } = accountWithSlowRead();
		const ctx = makeContext({ accounts: [account] });
		const pending = handleExecuteGoal(post({ type: "ensure-undocked" }), { playerId: "p1" }, ctx);
		await settle();
		await handleAbortAccount(post({ force: true }), { playerId: "p1" }, ctx);
		finish();
		expect((await pending).status).toBe(409);
		expect(account.calls).toHaveLength(0);
		expect(ctx.executingGoals.has("p1")).toBe(false);
		restore();
	});

	test("an aborted sync goal that settles late leaves its replacement recorded as busy", async () => {
		let releaseUndock = (): void => {};
		const account = new FakeLibManagedAccount({
			playerId: "p1",
			state: { location: { system_id: "sol", docked_at: "base" } } as GameState,
			handlers: {
				undock: () =>
					new Promise((resolve) => {
						releaseUndock = () => resolve({ command: "undock", tick: 0, delta: {} });
					}),
			},
		});
		const ctx = makeContext({ accounts: [account] });
		const res = await handleExecuteGoal(post({ type: "ensure-undocked" }), { playerId: "p1" }, ctx);
		await handleAbortAccount(post({ force: true }), { playerId: "p1" }, ctx);
		const replacement = {
			goalType: "hazard-retreat",
			startedAt: "",
			controller: new AbortController(),
			progress: { goalType: "hazard-retreat", completedSteps: [], remainingSteps: [] },
			promise: Promise.resolve(),
		};
		ctx.executingGoals.set("p1", replacement);
		releaseUndock();
		await res.text();
		expect(ctx.executingGoals.get("p1")).toBe(replacement);
	});

	test("goals and loops are refused while setpoint is fleeing, but not for an external driver", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		ctx.isInCombat = () => true;
		const params = { playerId: "p1" };
		const loop = { type: "mining", options: MINING_OPTIONS };
		const goal = { type: "ensure-undocked" };

		for (const res of [
			await handleExecuteGoal(post(goal), params, ctx),
			await handleExecuteGoalAsync(post(goal), params, ctx),
			await handleStartLoop(post(loop), params, ctx),
			await handleEnsureFleetAsync(post({ members: ["p1"] }), params, ctx),
		]) {
			expect(res.status).toBe(409);
			expect(((await res.json()) as { error: string }).error).toContain("fleeing");
		}

		await ctx.combatModeStore.set("p1", "external");
		expect((await handleExecuteGoalAsync(post(goal), params, ctx)).status).toBe(202);
	});

	test("invalid options for a replacement loop leave the running loop alone", async () => {
		const ctx = makeContext({ accounts: [makeAccount("p1")], loopRunning: true });
		const res = await handleStartLoop(
			post({ type: "mining", options: { miningSystemId: "sol" } }),
			{ playerId: "p1" },
			ctx,
		);
		expect(res.status).toBe(400);
		expect(ctx.loopManager.abortLoop).not.toHaveBeenCalled();
	});

	test("a replacement loop does not start if something took the ship while the old one stopped", async () => {
		const ctx = makeContext({ accounts: [makeAccount("p1")], loopRunning: true });
		ctx.loopManager.getPromise = (() =>
			Promise.resolve().then(() => {
				ctx.executingGoals.set("p1", {
					goalType: "hazard-retreat",
					startedAt: "",
					controller: new AbortController(),
					progress: { goalType: "hazard-retreat", completedSteps: [], remainingSteps: [] },
					promise: Promise.resolve(),
				});
			})) as unknown as LoopManager["getPromise"];
		const res = await handleStartLoop(
			post({ type: "mining", options: MINING_OPTIONS }),
			{ playerId: "p1" },
			ctx,
		);
		expect(res.status).toBe(409);
		expect(ctx.loopManager.startMiningLoop).not.toHaveBeenCalled();
		expect(ctx.claimedAccounts.has("p1")).toBe(false);
	});

	test("a failed raw call says whether it was refused or may have run", async () => {
		const restore = quiet();
		const failWith = async (err: Error): Promise<Record<string, unknown>> => {
			const account = new FakeLibManagedAccount({
				playerId: "p1",
				handlers: { sell: () => Promise.reject(err) },
			});
			const res = await handleRawAction(
				post({ toolGroup: "spacemolt", action: "sell" }),
				{ playerId: "p1" },
				makeContext({ accounts: [account] }),
			);
			expect(res.status).toBe(500);
			return (await res.json()) as Record<string, unknown>;
		};
		expect(await failWith(new SpacemoltError("not_docked", "Dock first"))).toMatchObject({
			code: "not_docked",
			outcome: "refused",
		});
		const dropped = await failWith(new ConnectionClosedError());
		expect(dropped["outcome"]).toBe("unknown");
		expect(dropped).not.toHaveProperty("code");
		restore();
	});
});

// ── Health ───────────────────────────────────────────────────────────

describe("handleHealth", () => {
	test("returns ok with uptime and account count", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = handleHealth(new Request("http://localhost/health"), {}, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		expect(res.status).toBe(200);
		expect(body["status"]).toBe("ok");
		expect(body["accounts"]).toBe(1);
		expect(typeof body["uptime"]).toBe("number");
		expect(body["startedAt"]).toBe("2026-01-01T00:00:00.000Z");
	});
});

// ── List Accounts ────────────────────────────────────────────────────

describe("handleListAccounts", () => {
	test("reports an account whose socket is down as reconnecting", async () => {
		const up = makeAccount("p1", "Player1");
		const down = makeAccount("p2", "Player2");
		Object.defineProperty(down, "authenticated", { value: false });
		const ctx = makeContext({ accounts: [up, down] });

		const res = await handleListAccounts(new Request("http://localhost/accounts"), {}, ctx);
		const body = (await res.json()) as { accounts: Array<{ player_id: string; status: string }> };
		const status = Object.fromEntries(body.accounts.map((a) => [a.player_id, a.status]));
		expect(status).toEqual({ p1: "connected", p2: "reconnecting" });
	});

	test("returns array of accounts with state and loop status", async () => {
		const account = makeAccount("p1", "Player1");
		const state = makeState({
			player: { id: "p1", username: "Player1", credits: 5000 },
			ship: {
				id: "s1",
				hull: 90,
				max_hull: 100,
				fuel: 45,
				max_fuel: 50,
				cargo_capacity: 100,
				cargo_used: 25,
			},
			location: {
				system_id: "sol",
				system_name: "Sol",
				poi_id: "sol_station",
				poi_name: "Sol Central",
				docked_at: "sol_base",
			},
		});
		const ctx = makeContext({ accounts: [account], state });

		const res = await handleListAccounts(new Request("http://localhost/accounts"), {}, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		const accounts = body["accounts"] as Array<Record<string, unknown>>;
		expect(accounts).toHaveLength(1);
		const first = accounts[0];
		expect(first).toBeDefined();
		expect(first?.["player_id"]).toBe("p1");
		expect(first?.["username"]).toBe("Player1");
		expect(first?.["credits"]).toBe(5000);
		const ship = first?.["ship"] as Record<string, unknown>;
		expect(ship["fuel"]).toBe(45);
		expect(ship["cargo_used"]).toBe(25);
		const location = first?.["location"] as Record<string, unknown>;
		expect(location["system"]).toBe("Sol");
		expect(location["docked"]).toBe("sol_base");
	});

	test("connected accounts have status connected", async () => {
		const account = makeAccount("p1", "Player1");
		const state = makeState({
			player: { id: "p1", username: "Player1", credits: 5000 },
		});
		const ctx = makeContext({ accounts: [account], state });

		const res = await handleListAccounts(new Request("http://localhost/accounts"), {}, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		const accounts = body["accounts"] as Array<Record<string, unknown>>;
		expect(accounts[0]?.["status"]).toBe("connected");
	});

	test("includes owned-but-not-connected accounts as disconnected", async () => {
		const owned: ClerkPlayer[] = [
			{ id: "cp1", username: "OwnedPlayer", empire: "solarian", hidden: false },
		];
		const ctx = makeContext({ owned });

		const res = await handleListAccounts(new Request("http://localhost/accounts"), {}, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		const accounts = body["accounts"] as Array<Record<string, unknown>>;
		expect(accounts).toHaveLength(1);
		expect(accounts[0]?.["username"]).toBe("OwnedPlayer");
		expect(accounts[0]?.["empire"]).toBe("solarian");
		expect(accounts[0]?.["status"]).toBe("disconnected");
		expect(accounts[0]?.["credits"]).toBeNull();
		expect(accounts[0]?.["ship"]).toBeNull();
		expect(accounts[0]?.["location"]).toBeNull();
		expect(accounts[0]?.["loop"]).toBeNull();
	});

	test("marks owned accounts with an in-flight connect as connecting", async () => {
		const owned: ClerkPlayer[] = [
			{ id: "cp1", username: "Booting", empire: "nebula", hidden: false },
		];
		const ctx = makeContext({ owned, connecting: ["Booting"] });

		const res = await handleListAccounts(new Request("http://localhost/accounts"), {}, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		const accounts = body["accounts"] as Array<Record<string, unknown>>;
		expect(accounts[0]?.["status"]).toBe("connecting");
	});

	test("excludes already-connected accounts from the owned list", async () => {
		const account = makeAccount("p1", "Player1");
		const owned: ClerkPlayer[] = [
			{ id: "cp1", username: "Player1", empire: "solarian", hidden: false },
		];
		const ctx = makeContext({ accounts: [account], owned });

		const res = await handleListAccounts(new Request("http://localhost/accounts"), {}, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		const accounts = body["accounts"] as Array<Record<string, unknown>>;
		expect(accounts).toHaveLength(1);
		expect(accounts[0]?.["status"]).toBe("connected");
	});

	test("degrades to connected-only when listOwned fails", async () => {
		const account = makeAccount("p1", "Player1");
		const ctx = makeContext({
			accounts: [account],
			listOwned: () => Promise.reject(new Error("Clerk unavailable")),
		});

		const res = await handleListAccounts(new Request("http://localhost/accounts"), {}, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		const accounts = body["accounts"] as Array<Record<string, unknown>>;
		expect(accounts).toHaveLength(1);
		expect(accounts[0]?.["status"]).toBe("connected");
	});

	test("returns empty array when no accounts", async () => {
		const ctx = makeContext();

		const res = await handleListAccounts(new Request("http://localhost/accounts"), {}, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		const accounts = body["accounts"] as unknown[];
		expect(accounts).toHaveLength(0);
	});
});

// ── Get Account ──────────────────────────────────────────────────────

describe("handleGetAccount", () => {
	test("reports the live connection state, reconnecting while the socket is down", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const get = async (): Promise<unknown> =>
			(
				(await handleGetAccount(
					new Request("http://localhost/accounts/p1"),
					{ playerId: "p1" },
					ctx,
				).json()) as Record<string, unknown>
			)["status"];

		expect(await get()).toBe("connected");
		Object.defineProperty(account, "authenticated", { value: false });
		expect(await get()).toBe("reconnecting");
	});

	test("returns account details with state summary", async () => {
		const account = makeAccount("p1");
		const state = makeState({
			player: { credits: 500 } as StoredGameState["player"],
			ship: { hull: 80, max_hull: 100, fuel: 50, max_fuel: 100 } as StoredGameState["ship"],
			location: { system_name: "Sol", poi_name: "Station Alpha" } as StoredGameState["location"],
		});
		const ctx = makeContext({ accounts: [account], state });

		const res = handleGetAccount(
			new Request("http://localhost/accounts/p1"),
			{ playerId: "p1" },
			ctx,
		);
		const body = (await res.json()) as Record<string, unknown>;
		expect(res.status).toBe(200);
		expect(body["player_id"]).toBe("p1");

		const stateBody = body["state"] as Record<string, unknown>;
		expect(stateBody["credits"]).toBe(500);

		// Verify dispatcher status fields are present
		expect(body["hasRunningJob"]).toBe(false);
		expect(body["runningJob"]).toBeNull();
		expect(body["hasExecutingGoal"]).toBe(false);
		expect(body["executingGoal"]).toBeNull();
		expect(body["recentJobs"]).toEqual([]);
	});

	test("returns 404 for unknown account", async () => {
		const ctx = makeContext();

		const res = handleGetAccount(
			new Request("http://localhost/accounts/nope"),
			{ playerId: "nope" },
			ctx,
		);
		expect(res.status).toBe(404);
	});

	test("returns 400 when playerId missing", async () => {
		const ctx = makeContext();

		const res = handleGetAccount(new Request("http://localhost/accounts/"), {}, ctx);
		expect(res.status).toBe(400);
	});
});

// ── Add Account ──────────────────────────────────────────────────────

describe("handleAddAccount", () => {
	let configDir: string;
	beforeEach(async () => {
		configDir = await mkdtemp(join(tmpdir(), "add-account-"));
	});
	afterEach(async () => {
		await rm(configDir, { recursive: true, force: true });
	});

	const writeAllowlist = (usernames: string[]): Promise<void> =>
		writeFile(
			join(configDir, "dispatcher.json"),
			JSON.stringify({ clerkApiKey: "ak_test", accountsFilter: { usernames } }),
		);
	const readAllowlist = async (): Promise<unknown> =>
		(
			JSON.parse(await readFile(join(configDir, "dispatcher.json"), "utf-8")) as {
				accountsFilter: { usernames: string[] };
			}
		).accountsFilter.usernames;

	test("adds a connected account to the startup allowlist so a restart reconnects it", async () => {
		await writeAllowlist(["Alpha"]);
		let connected!: () => void;
		const done = new Promise<void>((resolve) => {
			connected = resolve;
		});
		const ctx = makeContext({
			connectOne: () => {
				connected();
				return Promise.resolve(makeAccount("p-new", "OwnedPlayer"));
			},
		});
		ctx.configDir = configDir;

		const res = await handleAddAccount(
			new Request("http://localhost/accounts", {
				method: "POST",
				body: JSON.stringify({ username: "ownedplayer" }),
				headers: { "Content-Type": "application/json" },
			}),
			{},
			ctx,
		);
		expect(res.status).toBe(202);
		await done;
		await Bun.sleep(20);
		expect(await readAllowlist()).toEqual(["Alpha", "OwnedPlayer"]);
	});

	test("leaves the allowlist alone when the connect fails", async () => {
		await writeAllowlist(["Alpha"]);
		const ctx = makeContext({
			connectOne: () => Promise.reject(new Error("not owned")),
		});
		ctx.configDir = configDir;

		await handleAddAccount(
			new Request("http://localhost/accounts", {
				method: "POST",
				body: JSON.stringify({ username: "Stranger" }),
				headers: { "Content-Type": "application/json" },
			}),
			{},
			ctx,
		);
		await Bun.sleep(20);
		expect(await readAllowlist()).toEqual(["Alpha"]);
	});

	test("starts a background connect for an owned account and returns 202", async () => {
		const ctx = makeContext({
			connectOne: () => Promise.resolve(makeAccount("p-new", "OwnedPlayer")),
		});
		ctx.configDir = configDir;

		const req = new Request("http://localhost/accounts", {
			method: "POST",
			body: JSON.stringify({ username: "OwnedPlayer" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleAddAccount(req, {}, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		expect(res.status).toBe(202);
		expect(body["username"]).toBe("OwnedPlayer");
		expect(body["status"]).toBe("connecting");
	});

	test("returns 400 for invalid JSON body", async () => {
		const ctx = makeContext();

		const req = new Request("http://localhost/accounts", {
			method: "POST",
			body: "not json",
		});

		const res = await handleAddAccount(req, {}, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 400 when username is missing", async () => {
		const ctx = makeContext();

		const req = new Request("http://localhost/accounts", {
			method: "POST",
			body: JSON.stringify({ password: "secret" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleAddAccount(req, {}, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 409 when the account is already connected", async () => {
		const account = makeAccount("p1", "Existing");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts", {
			method: "POST",
			body: JSON.stringify({ username: "Existing" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleAddAccount(req, {}, ctx);
		expect(res.status).toBe(409);
	});
});

// ── Delete Account ───────────────────────────────────────────────────

describe("handleDeleteAccount", () => {
	test("disconnects account and returns success", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = await handleDeleteAccount(
			new Request("http://localhost/accounts/p1", { method: "DELETE" }),
			{ playerId: "p1" },
			ctx,
		);
		const body = (await res.json()) as Record<string, unknown>;
		expect(res.status).toBe(200);
		expect(body["message"]).toBe("Account disconnected");
		expect(body["player_id"]).toBe("p1");
	});

	test("stops running loop before disconnecting", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account], loopRunning: true });

		const res = await handleDeleteAccount(
			new Request("http://localhost/accounts/p1", { method: "DELETE" }),
			{ playerId: "p1" },
			ctx,
		);
		expect(res.status).toBe(200);
		expect(ctx.loopManager.abortLoop).toHaveBeenCalledWith("p1");
	});

	test("returns 404 for unknown account", async () => {
		const ctx = makeContext();

		const res = await handleDeleteAccount(
			new Request("http://localhost/accounts/nope", { method: "DELETE" }),
			{ playerId: "nope" },
			ctx,
		);
		expect(res.status).toBe(404);
	});
});

// ── Get State ────────────────────────────────────────────────────────

describe("handleGetState", () => {
	test("returns full state for account", async () => {
		const account = makeAccount("p1");
		const state = makeState({ player: { credits: 100 } as StoredGameState["player"] });
		const ctx = makeContext({ accounts: [account], state });

		const res = handleGetState(
			new Request("http://localhost/accounts/p1/state"),
			{ playerId: "p1" },
			ctx,
		);
		const body = (await res.json()) as Record<string, unknown>;
		expect(res.status).toBe(200);
		expect((body["player"] as Record<string, unknown>)["credits"]).toBe(100);
	});

	test("returns 404 when no state available", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account], state: null });

		const res = handleGetState(
			new Request("http://localhost/accounts/p1/state"),
			{ playerId: "p1" },
			ctx,
		);
		expect(res.status).toBe(404);
	});

	test("returns 404 for unknown account", async () => {
		const ctx = makeContext();

		const res = handleGetState(
			new Request("http://localhost/accounts/unknown/state"),
			{ playerId: "unknown" },
			ctx,
		);
		expect(res.status).toBe(404);
	});
});

// ── Get State Section ────────────────────────────────────────────────

describe("handleGetStateSection", () => {
	test("returns individual section", async () => {
		const account = makeAccount("p1");
		const state = makeState({
			ship: { hull: 80, max_hull: 100 } as StoredGameState["ship"],
		});
		const ctx = makeContext({ accounts: [account], state });

		const res = handleGetStateSection(
			new Request("http://localhost/accounts/p1/state/ship"),
			{ playerId: "p1", section: "ship" },
			ctx,
		);
		const body = (await res.json()) as Record<string, unknown>;
		expect(res.status).toBe(200);
		expect(body["hull"]).toBe(80);
	});

	test("returns 400 for invalid section", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = handleGetStateSection(
			new Request("http://localhost/accounts/p1/state/invalid"),
			{ playerId: "p1", section: "invalid" },
			ctx,
		);
		expect(res.status).toBe(400);
	});

	test("returns 404 for unknown account", async () => {
		const ctx = makeContext();

		const res = handleGetStateSection(
			new Request("http://localhost/accounts/unknown/state/ship"),
			{ playerId: "unknown", section: "ship" },
			ctx,
		);
		expect(res.status).toBe(404);
	});

	test("returns 404 when section data is undefined", async () => {
		const account = makeAccount("p1");
		const state = makeState(); // all sections undefined
		const ctx = makeContext({ accounts: [account], state });

		const res = handleGetStateSection(
			new Request("http://localhost/accounts/p1/state/ship"),
			{ playerId: "p1", section: "ship" },
			ctx,
		);
		expect(res.status).toBe(404);
	});
});

// ── Get Loop ─────────────────────────────────────────────────────────

describe("handleGetLoop", () => {
	test("returns loop status when running", async () => {
		const account = makeAccount("p1");
		const loopStatus: LoopStatus = {
			type: "mining",
			startedAt: "2026-01-01T00:00:00.000Z",
			running: true,
		};
		const ctx = makeContext({ accounts: [account], loopStatus });

		const res = handleGetLoop(
			new Request("http://localhost/accounts/p1/loop"),
			{ playerId: "p1" },
			ctx,
		);
		const body = (await res.json()) as Record<string, unknown>;
		expect(res.status).toBe(200);
		expect(body["type"]).toBe("mining");
		expect(body["running"]).toBe(true);
	});

	test("returns running: false when no loop", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = handleGetLoop(
			new Request("http://localhost/accounts/p1/loop"),
			{ playerId: "p1" },
			ctx,
		);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body["running"]).toBe(false);
	});

	test("returns 404 for unknown account", async () => {
		const ctx = makeContext();

		const res = handleGetLoop(
			new Request("http://localhost/accounts/unknown/loop"),
			{ playerId: "unknown" },
			ctx,
		);
		expect(res.status).toBe(404);
	});
});

// ── Patch Loop ───────────────────────────────────────────────────────

describe("handlePatchLoop", () => {
	test("patches loop options on running loop and returns 200 with updated status", async () => {
		const account = makeAccount("p1");
		const loopStatus: LoopStatus = {
			type: "enhanced-mining",
			startedAt: "2026-01-01T00:00:00.000Z",
			running: true,
			options: { junkItemIds: ["rock_dust"] },
		};
		const ctx = makeContext({ accounts: [account], loopStatus });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ junkItemIds: ["rock_dust", "metal_fragment"] }),
		});
		const res = await handlePatchLoop(req, { playerId: "p1" }, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		expect(res.status).toBe(200);
		expect(body["running"]).toBe(true);
	});

	test("accepts a routes patch, wormhole hops included", async () => {
		const account = makeAccount("p1");
		const loopStatus: LoopStatus = {
			type: "mining",
			startedAt: "2026-01-01T00:00:00.000Z",
			running: true,
			options: {},
		};
		const ctx = makeContext({ accounts: [account], loopStatus });

		const res = await handlePatchLoop(
			new Request("http://localhost/accounts/p1/loop", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					routes: { lhs_1140: ["sol", { systemId: "fang", viaWormhole: "wh_1" }, "lhs_1140"] },
				}),
			}),
			{ playerId: "p1" },
			ctx,
		);

		expect(res.status).toBe(200);
		expect(ctx.loopManager.patchLoopOptions).toHaveBeenCalled();
	});

	test("rejects a malformed route rather than storing it", async () => {
		const account = makeAccount("p1");
		const loopStatus: LoopStatus = {
			type: "mining",
			startedAt: "2026-01-01T00:00:00.000Z",
			running: true,
			options: {},
		};
		const ctx = makeContext({ accounts: [account], loopStatus });

		const res = await handlePatchLoop(
			new Request("http://localhost/accounts/p1/loop", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ routes: { fang: [{ systemId: "fang" }] } }),
			}),
			{ playerId: "p1" },
			ctx,
		);

		expect(res.status).toBe(400);
		expect(ctx.loopManager.patchLoopOptions).not.toHaveBeenCalled();
	});

	test("returns 409 when no loop is running", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ junkItemIds: [] }),
		});
		const res = await handlePatchLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(409);
	});

	test("returns 404 for unknown account", async () => {
		const ctx = makeContext();

		const req = new Request("http://localhost/accounts/unknown/loop", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ junkItemIds: [] }),
		});
		const res = await handlePatchLoop(req, { playerId: "unknown" }, ctx);
		expect(res.status).toBe(404);
	});

	test("returns 400 for empty patch", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});
		const res = await handlePatchLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 400 when patch is nested under an options wrapper", async () => {
		const account = makeAccount("p1");
		const loopStatus: LoopStatus = {
			type: "enhanced-mining",
			startedAt: "2026-01-01T00:00:00.000Z",
			running: true,
			options: { junkItemIds: ["rock_dust"] },
		};
		const ctx = makeContext({ accounts: [account], loopStatus });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ options: { junkItemIds: ["rock_dust"] } }),
		});
		const res = await handlePatchLoop(req, { playerId: "p1" }, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		expect(res.status).toBe(400);
		expect(body["error"]).toContain('"options"');
		expect(body["error"]).toContain("top level");
	});

	test("returns 400 listing valid keys for an unknown option key", async () => {
		const account = makeAccount("p1");
		const loopStatus: LoopStatus = {
			type: "enhanced-mining",
			startedAt: "2026-01-01T00:00:00.000Z",
			running: true,
			options: { junkItemIds: ["rock_dust"] },
		};
		const ctx = makeContext({ accounts: [account], loopStatus });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ junkItmIds: ["rock_dust"] }),
		});
		const res = await handlePatchLoop(req, { playerId: "p1" }, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		expect(res.status).toBe(400);
		expect(body["error"]).toContain("junkItmIds");
		expect(body["error"]).toContain("junkItemIds");
	});

	test("allows patching a loop type with no schema entry", async () => {
		const account = makeAccount("p1");
		const loopStatus: LoopStatus = {
			type: "experimental-loop",
			startedAt: "2026-01-01T00:00:00.000Z",
			running: true,
			options: {},
		};
		const ctx = makeContext({ accounts: [account], loopStatus });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ anything: true }),
		});
		const res = await handlePatchLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(200);
	});

	test("returns 400 for a wrong-typed patch field value", async () => {
		const account = makeAccount("p1");
		const loopStatus: LoopStatus = {
			type: "enhanced-mining",
			startedAt: "2026-01-01T00:00:00.000Z",
			running: true,
			options: { junkItemIds: ["rock_dust"] },
		};
		const ctx = makeContext({ accounts: [account], loopStatus });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ junkItemIds: "not-an-array" }),
		});
		const res = await handlePatchLoop(req, { playerId: "p1" }, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		expect(res.status).toBe(400);
		expect(body["error"]).toContain("junkItemIds");
	});
});

// ── Start Loop ───────────────────────────────────────────────────────

describe("handleStartLoop", () => {
	test("starts mining loop and returns 201", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "mining",
				options: {
					miningSystemId: "sys-1",
					beltPoiId: "belt-1",
					sellSystemId: "sys-2",
					sellStationPoiId: "station-1",
					sellBaseId: "base-1",
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(201);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body["type"]).toBe("mining");
		expect(body["running"]).toBe(true);
	});

	test("returns 400 for invalid JSON", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: "not json",
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 400 for unknown loop type", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({ type: "combat", options: {} }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 400 for missing required mining options", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "mining",
				options: { miningSystemId: "sys-1" },
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 404 for unknown account", async () => {
		const ctx = makeContext();

		const req = new Request("http://localhost/accounts/unknown/loop", {
			method: "POST",
			body: JSON.stringify({ type: "mining", options: {} }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "unknown" }, ctx);
		expect(res.status).toBe(404);
	});

	test("returns 400 for non-object body", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify([1, 2, 3]),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 400 for non-object options", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({ type: "mining", options: "not an object" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("passes optional mining options when provided", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "mining",
				options: {
					miningSystemId: "sys-1",
					beltPoiId: "belt-1",
					sellSystemId: "sys-2",
					sellStationPoiId: "station-1",
					sellBaseId: "base-1",
					fullThreshold: 0.8,
					maxAttempts: 50,
					maxIterations: 10,
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(201);
	});

	test("passes depositTarget to startMiningLoop", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "mining",
				options: {
					miningSystemId: "sys-1",
					beltPoiId: "belt-1",
					sellSystemId: "sys-2",
					sellStationPoiId: "station-1",
					sellBaseId: "base-1",
					depositTarget: "faction",
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(201);

		const calls = (ctx.loopManager.startMiningLoop as ReturnType<typeof mock>).mock.calls;
		const opts = calls[0]?.[1] as Record<string, unknown>;
		expect(opts["depositTarget"]).toBe("faction");
	});

	test("passes cashSource faction and minCredits to startMiningLoop", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "mining",
				options: {
					miningSystemId: "sys-1",
					beltPoiId: "belt-1",
					sellSystemId: "sys-2",
					sellStationPoiId: "station-1",
					sellBaseId: "base-1",
					cashSource: "faction",
					minCredits: 2000,
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(201);

		const calls = (ctx.loopManager.startMiningLoop as ReturnType<typeof mock>).mock.calls;
		const opts = calls[0]?.[1] as Record<string, unknown>;
		expect(opts["cashSource"]).toBe("faction");
		expect(opts["minCredits"]).toBe(2000);
	});

	test("rejects cashSource personal (only faction is valid)", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "mining",
				options: {
					miningSystemId: "sys-1",
					beltPoiId: "belt-1",
					sellSystemId: "sys-2",
					sellStationPoiId: "station-1",
					sellBaseId: "base-1",
					cashSource: "personal",
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body["error"]).toContain("cashSource");
	});

	test("returns 400 with a zod-formatted message for a missing required mining option", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "mining",
				options: {
					beltPoiId: "belt-1",
					sellSystemId: "sys-2",
					sellStationPoiId: "station-1",
					sellBaseId: "base-1",
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body["error"]).toBe("options.miningSystemId: Required");
	});

	test("starts salvage loop with required options", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "salvage",
				options: {
					salvageSystemId: "sol",
					salvagePoiId: "belt-1",
					sellSystemId: "sol",
					sellStationPoiId: "sol-station",
					sellBaseId: "sol-base",
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(201);

		const calls = (ctx.loopManager.startSalvageLoop as ReturnType<typeof mock>).mock.calls;
		const opts = calls[0]?.[1] as Record<string, unknown>;
		expect(opts["salvageSystemId"]).toBe("sol");
		expect(opts["salvagePoiId"]).toBe("belt-1");
		expect(opts["sellBaseId"]).toBe("sol-base");
	});

	test("returns 400 for missing required salvage options", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "salvage",
				options: { salvageSystemId: "sol" },
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("starts tow-salvage loop and returns 201", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				type: "tow-salvage",
				options: {
					mode: "fixed",
					disposition: "scrap",
					yardSystemId: "sol",
					yardPoiId: "yard",
					yardBaseId: "yard-base",
					wreckSystemId: "sol",
					wreckPoiId: "belt",
				},
			}),
		});
		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(201);
		const opts = (ctx.loopManager.startTowSalvageLoop as ReturnType<typeof mock>).mock
			.calls[0]?.[1] as Record<string, unknown>;
		expect(opts["wreckPoiId"]).toBe("belt");
		expect(opts["yardBaseId"]).toBe("yard-base");
	});

	test("returns 400 for tow-salvage fixed mode missing wreckPoiId", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				type: "tow-salvage",
				options: {
					mode: "fixed",
					yardSystemId: "sol",
					yardPoiId: "yard",
					yardBaseId: "yard-base",
					wreckSystemId: "sol",
				},
			}),
		});
		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("starts enhanced-mining loop with required options", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "enhanced-mining",
				options: {
					miningSystemId: "sol",
					beltPoiId: "belt-1",
					sellSystemId: "sol",
					sellStationPoiId: "sol-station",
					sellBaseId: "sol-base",
					junkItemIds: ["debris", "rock"],
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(201);

		const calls = (ctx.loopManager.startEnhancedMiningLoop as ReturnType<typeof mock>).mock.calls;
		const opts = calls[0]?.[1] as Record<string, unknown>;
		expect(opts["junkItemIds"]).toEqual(["debris", "rock"]);
	});

	test("returns 400 for enhanced-mining missing junkItemIds", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "enhanced-mining",
				options: {
					miningSystemId: "sol",
					beltPoiId: "belt-1",
					sellSystemId: "sol",
					sellStationPoiId: "sol-station",
					sellBaseId: "sol-base",
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("starts trading loop with required options", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "trading",
				options: {
					buyStation: { systemId: "sol", poiId: "buy-station", baseId: "buy-base" },
					sellStation: { systemId: "sol", stationPoiId: "sell-station", baseId: "sell-base" },
					items: [{ itemId: "iron_ore", maxBuyPrice: 10, minSellPrice: 20 }],
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(201);

		const calls = (ctx.loopManager.startTradingLoop as ReturnType<typeof mock>).mock.calls;
		const opts = calls[0]?.[1] as Record<string, unknown>;
		const buyStation = opts["buyStation"] as Record<string, unknown>;
		expect(buyStation["baseId"]).toBe("buy-base");
	});

	test("returns 400 for trading with missing items array", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "trading",
				options: {
					buyStation: { systemId: "sol", poiId: "buy-station", baseId: "buy-base" },
					sellStation: { systemId: "sol", stationPoiId: "sell-station", baseId: "sell-base" },
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("starts hauling loop with required options", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "hauling",
				options: {
					source: {
						systemId: "sol",
						poiId: "src-station",
						baseId: "src-base",
						type: "personal-storage",
						items: [{ itemId: "iron_ore" }],
					},
					destination: {
						systemId: "sol",
						poiId: "dst-station",
						baseId: "dst-base",
						type: "faction-storage",
					},
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(201);

		const calls = (ctx.loopManager.startHaulingLoop as ReturnType<typeof mock>).mock.calls;
		const opts = calls[0]?.[1] as Record<string, unknown>;
		const source = opts["source"] as Record<string, unknown>;
		expect(source["type"]).toBe("personal-storage");
	});

	test("returns 400 for hauling with invalid source type", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "hauling",
				options: {
					source: {
						systemId: "sol",
						poiId: "src-station",
						baseId: "src-base",
						type: "invalid-type",
						items: [{ itemId: "iron_ore" }],
					},
					destination: {
						systemId: "sol",
						poiId: "dst-station",
						baseId: "dst-base",
						type: "faction-storage",
					},
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 400 for hauling gift type without targetPlayer", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "hauling",
				options: {
					source: {
						systemId: "sol",
						poiId: "src-station",
						baseId: "src-base",
						type: "personal-storage",
						items: [{ itemId: "iron_ore" }],
					},
					destination: {
						systemId: "sol",
						poiId: "dst-station",
						baseId: "dst-base",
						type: "gift",
					},
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("starts storage-transfer loop with required options", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "storage-transfer",
				options: {
					systemId: "sol",
					stationPoiId: "sol-station",
					baseId: "sol-base",
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(201);

		const calls = (ctx.loopManager.startStorageTransferLoop as ReturnType<typeof mock>).mock.calls;
		const opts = calls[0]?.[1] as Record<string, unknown>;
		expect(opts["systemId"]).toBe("sol");
	});

	test("returns 400 for storage-transfer with missing systemId", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "storage-transfer",
				options: { stationPoiId: "sol-station", baseId: "sol-base" },
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("starts exploration loop with required options", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "exploration",
				options: {
					systemId: "sol",
					stationPoiId: "sol-station",
					baseId: "sol-base",
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(201);

		const calls = (ctx.loopManager.startExplorationLoop as ReturnType<typeof mock>).mock.calls;
		const opts = calls[0]?.[1] as Record<string, unknown>;
		expect(opts["baseId"]).toBe("sol-base");
	});

	test("returns 400 for exploration with missing baseId", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "exploration",
				options: { systemId: "sol", stationPoiId: "sol-station" },
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("starts guard loop with required options", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "guard",
				options: {
					homeSystemId: "sol",
					homeStationPoiId: "sol-station",
					homeBaseId: "sol-base",
					guardSystemId: "frontier",
					guardPoiId: "belt-1",
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(201);

		const calls = (ctx.loopManager.startGuardLoop as ReturnType<typeof mock>).mock.calls;
		const opts = calls[0]?.[1] as Record<string, unknown>;
		expect(opts["guardPoiId"]).toBe("belt-1");
	});

	test("returns 400 for guard with missing guardPoiId", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "guard",
				options: {
					homeSystemId: "sol",
					homeStationPoiId: "sol-station",
					homeBaseId: "sol-base",
					guardSystemId: "frontier",
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 410 deprecated for the removed crafting loop", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "crafting",
				options: {
					systemId: "sol",
					stationPoiId: "sol-station",
					baseId: "sol-base",
					recipeId: "iron_bar",
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleStartLoop(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(410);
		const body = (await res.json()) as { error: string };
		expect(body.error).toContain("DEPRECATED");
		expect(body.error).toContain("raw");
	});

	test("stops existing loop and waits for it to settle before starting new one", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account], loopRunning: true });

		// A deferred promise proves the handler actually awaits the old loop's
		// settlement rather than racing ahead — forceRemove() used to evict the
		// map entry without waiting, letting the old loop keep issuing commands
		// concurrently with the new one on the same account.
		let resolveOld: () => void = () => {};
		const oldLoopSettled = new Promise<void>((resolve) => {
			resolveOld = resolve;
		});
		ctx.loopManager.getPromise = mock(() => oldLoopSettled as Promise<never>);

		const req = new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "mining",
				options: {
					miningSystemId: "sol",
					beltPoiId: "belt-1",
					sellSystemId: "sol",
					sellStationPoiId: "sol-station",
					sellBaseId: "sol-base",
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

		const resPromise = handleStartLoop(req, { playerId: "p1" }, ctx);

		// Give the handler a turn to run up to the await — the new loop must not
		// have started yet, since the old loop's promise hasn't settled.
		await Promise.resolve();
		await Promise.resolve();
		expect(ctx.loopManager.startMiningLoop).not.toHaveBeenCalled();
		expect(ctx.loopManager.abortLoop).toHaveBeenCalledWith("p1");
		expect(ctx.loopManager.forceRemove).not.toHaveBeenCalled();

		resolveOld();
		const res = await resPromise;
		expect(res.status).toBe(201);
		expect(ctx.loopManager.startMiningLoop).toHaveBeenCalled();
	});
});

// ── Stop Loop ────────────────────────────────────────────────────────

describe("handleStopLoop", () => {
	test("stops running loop and returns success", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account], loopRunning: true });

		const res = await handleStopLoop(
			new Request("http://localhost/accounts/p1/loop", { method: "DELETE" }),
			{ playerId: "p1" },
			ctx,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body["message"]).toBe("Loop stop signal sent");
		expect(ctx.loopManager.abortLoop).toHaveBeenCalledWith("p1");
		expect(ctx.loopManager.deleteLoopConfig).toHaveBeenCalledWith("p1", "config");
	});

	test("returns 404 when no loop running", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account], loopRunning: false });

		const res = await handleStopLoop(
			new Request("http://localhost/accounts/p1/loop", { method: "DELETE" }),
			{ playerId: "p1" },
			ctx,
		);
		expect(res.status).toBe(404);
	});

	test("returns 404 for unknown account", async () => {
		const ctx = makeContext();

		const res = await handleStopLoop(
			new Request("http://localhost/accounts/unknown/loop", { method: "DELETE" }),
			{ playerId: "unknown" },
			ctx,
		);
		expect(res.status).toBe(404);
	});

	test("resolves account by username", async () => {
		const account = makeAccount("p1", "TestPlayer");
		const ctx = makeContext({ accounts: [account], loopRunning: true });

		const res = await handleStopLoop(
			new Request("http://localhost/accounts/TestPlayer/loop", { method: "DELETE" }),
			{ playerId: "TestPlayer" },
			ctx,
		);
		expect(res.status).toBe(200);
		expect(ctx.loopManager.abortLoop).toHaveBeenCalledWith("p1");
	});
});

// ── Combat Mode ──────────────────────────────────────────────────────

describe("handleGetCombatMode", () => {
	test("defaults to flee for an account with no override", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = await handleGetCombatMode(
			new Request("http://localhost/accounts/p1/combat-mode"),
			{ playerId: "p1" },
			ctx,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body).toEqual({ playerId: "p1", mode: "flee" });
	});

	test("returns 404 for unknown account", async () => {
		const ctx = makeContext();

		const res = await handleGetCombatMode(
			new Request("http://localhost/accounts/unknown/combat-mode"),
			{ playerId: "unknown" },
			ctx,
		);
		expect(res.status).toBe(404);
	});
});

describe("handleSetCombatMode", () => {
	test("sets external mode and it is reflected by a subsequent get", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const setRes = await handleSetCombatMode(
			new Request("http://localhost/accounts/p1/combat-mode", {
				method: "PATCH",
				body: JSON.stringify({ mode: "external" }),
			}),
			{ playerId: "p1" },
			ctx,
		);
		expect(setRes.status).toBe(200);
		expect((await setRes.json()) as Record<string, unknown>).toEqual({
			playerId: "p1",
			mode: "external",
		});

		const getRes = await handleGetCombatMode(
			new Request("http://localhost/accounts/p1/combat-mode"),
			{ playerId: "p1" },
			ctx,
		);
		expect((await getRes.json()) as Record<string, unknown>).toEqual({
			playerId: "p1",
			mode: "external",
		});
	});

	test("rejects an invalid mode", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = await handleSetCombatMode(
			new Request("http://localhost/accounts/p1/combat-mode", {
				method: "PATCH",
				body: JSON.stringify({ mode: "flee-forever" }),
			}),
			{ playerId: "p1" },
			ctx,
		);
		expect(res.status).toBe(400);
	});

	test("returns 400 for invalid JSON body", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = await handleSetCombatMode(
			new Request("http://localhost/accounts/p1/combat-mode", {
				method: "PATCH",
				body: "not json",
			}),
			{ playerId: "p1" },
			ctx,
		);
		expect(res.status).toBe(400);
	});

	test("returns 404 for unknown account", async () => {
		const ctx = makeContext();

		const res = await handleSetCombatMode(
			new Request("http://localhost/accounts/unknown/combat-mode", {
				method: "PATCH",
				body: JSON.stringify({ mode: "external" }),
			}),
			{ playerId: "unknown" },
			ctx,
		);
		expect(res.status).toBe(404);
	});
});

// ── Register Account ─────────────────────────────────────────────────

describe("handleRegisterAccount", () => {
	test("returns 400 for invalid JSON body", async () => {
		const ctx = makeContext();

		const req = new Request("http://localhost/accounts/register", {
			method: "POST",
			body: "not json",
		});

		const res = await handleRegisterAccount(req, {}, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 400 for non-object body", async () => {
		const ctx = makeContext();

		const req = new Request("http://localhost/accounts/register", {
			method: "POST",
			body: JSON.stringify("string-body"),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRegisterAccount(req, {}, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 400 for missing username", async () => {
		const ctx = makeContext();

		const req = new Request("http://localhost/accounts/register", {
			method: "POST",
			body: JSON.stringify({ empire: "solarian" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRegisterAccount(req, {}, ctx);
		expect(res.status).toBe(400);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body["error"] as string).toContain("username");
	});

	test("returns 400 for username too short", async () => {
		const ctx = makeContext();

		const req = new Request("http://localhost/accounts/register", {
			method: "POST",
			body: JSON.stringify({ username: "ab", empire: "solarian" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRegisterAccount(req, {}, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 400 for invalid empire", async () => {
		const ctx = makeContext();

		const req = new Request("http://localhost/accounts/register", {
			method: "POST",
			body: JSON.stringify({ username: "NewPlayer", empire: "invalid_faction" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRegisterAccount(req, {}, ctx);
		expect(res.status).toBe(400);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body["error"] as string).toContain("empire");
	});

	test("returns 409 for duplicate username", async () => {
		const account = makeAccount("p1", "ExistingPlayer");
		const ctx = makeContext({ accounts: [account] });

		const req = new Request("http://localhost/accounts/register", {
			method: "POST",
			body: JSON.stringify({ username: "ExistingPlayer", empire: "solarian" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRegisterAccount(req, {}, ctx);
		expect(res.status).toBe(409);
	});

	test("returns 500 when registration config cannot be loaded", async () => {
		const ctx = makeContext();
		// configDir points to a nonexistent directory
		ctx.configDir = "/nonexistent/path/that/does/not/exist";

		const req = new Request("http://localhost/accounts/register", {
			method: "POST",
			body: JSON.stringify({ username: "NewPlayer", empire: "solarian" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRegisterAccount(req, {}, ctx);
		expect(res.status).toBe(500);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body["error"] as string).toContain("Failed to load registration config");
	});
});

// ── Abort ─────────────────────────────────────────────────────────────

describe("handleAbortAccount", () => {
	test("force mode aborts loop, clears running job, clears sync goal", async () => {
		const account = makeAccount("p1");
		const loopStatus: LoopStatus = {
			type: "mining",
			startedAt: "2026-01-01T00:00:00.000Z",
			running: true,
		};
		const ctx = makeContext({ accounts: [account], loopRunning: true, loopStatus });

		// Plant a running job and a sync goal
		ctx.jobManager.create("p1", "navigate-to-system", {});
		ctx.executingGoals.set("p1", {
			goalType: "test-goal",
			startedAt: new Date().toISOString(),
			controller: new AbortController(),
			progress: { goalType: "test-goal", completedSteps: [], remainingSteps: [] },
			promise: Promise.resolve(),
		});

		const req = new Request("http://localhost/accounts/p1/abort", {
			method: "DELETE",
			body: JSON.stringify({ force: true }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleAbortAccount(req, { playerId: "p1" }, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		expect(res.status).toBe(200);
		expect(body["message"]).toContain("aborted");
		expect(ctx.loopManager.forceRemove).toHaveBeenCalledWith("p1");
		expect(ctx.executingGoals.has("p1")).toBe(false);
	});

	test("default mode returns status when account has in-progress work", async () => {
		const account = makeAccount("p1");
		const loopStatus: LoopStatus = {
			type: "mining",
			startedAt: "2026-01-01T00:00:00.000Z",
			running: true,
		};
		const ctx = makeContext({ accounts: [account], loopRunning: true, loopStatus });

		const req = new Request("http://localhost/accounts/p1/abort", {
			method: "DELETE",
			body: JSON.stringify({}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleAbortAccount(req, { playerId: "p1" }, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		expect(res.status).toBe(200);
		// Default mode reports status, does not abort
		expect(body["message"]).toBeDefined();
	});

	test("returns idle message when account has no in-progress work", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account], loopRunning: false });

		const req = new Request("http://localhost/accounts/p1/abort", {
			method: "DELETE",
			body: JSON.stringify({}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleAbortAccount(req, { playerId: "p1" }, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		expect(res.status).toBe(200);
		expect(body["message"]).toContain("idle");
	});

	test("returns 404 for unknown account", async () => {
		const ctx = makeContext();

		const req = new Request("http://localhost/accounts/unknown/abort", {
			method: "DELETE",
			body: JSON.stringify({}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleAbortAccount(req, { playerId: "unknown" }, ctx);
		expect(res.status).toBe(404);
	});
});

// ── Log Level ────────────────────────────────────────────────────────

describe("handleGetLogLevel", () => {
	test("returns current log level", async () => {
		const ctx = makeContext();

		const res = handleGetLogLevel(new Request("http://localhost/log-level"), {}, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		expect(res.status).toBe(200);
		expect(typeof body["level"]).toBe("string");
	});
});

describe("handleSetLogLevel", () => {
	test("sets log level and returns previous", async () => {
		const ctx = makeContext();

		const req = new Request("http://localhost/log-level", {
			method: "POST",
			body: JSON.stringify({ level: "debug" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleSetLogLevel(req, {}, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		expect(res.status).toBe(200);
		expect(body["level"]).toBe("debug");
		expect(typeof body["previous"]).toBe("string");
	});

	test("returns 400 for invalid level", async () => {
		const ctx = makeContext();

		const req = new Request("http://localhost/log-level", {
			method: "POST",
			body: JSON.stringify({ level: "verbose" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleSetLogLevel(req, {}, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 400 for invalid JSON", async () => {
		const ctx = makeContext();

		const req = new Request("http://localhost/log-level", {
			method: "POST",
			body: "not json",
		});

		const res = await handleSetLogLevel(req, {}, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 400 for non-object body", async () => {
		const ctx = makeContext();

		const req = new Request("http://localhost/log-level", {
			method: "POST",
			body: JSON.stringify("debug"),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleSetLogLevel(req, {}, ctx);
		expect(res.status).toBe(400);
	});
});

// ── Execute Goal ────────────────────────────────────────────────────

describe("handleExecuteGoal", () => {
	test("returns 404 for unknown account", async () => {
		const ctx = makeContext();
		const req = new Request("http://localhost/accounts/unknown/goal", {
			method: "POST",
			body: JSON.stringify({ type: "ensure-undocked" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoal(req, { playerId: "unknown" }, ctx);
		expect(res.status).toBe(404);
	});

	test("returns 409 when loop is running", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account], loopRunning: true });
		const req = new Request("http://localhost/accounts/p1/goal", {
			method: "POST",
			body: JSON.stringify({ type: "ensure-undocked" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoal(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(409);
	});

	test("a failed state read before the goal starts answers 503 and releases the account", async () => {
		// Seen live: the account's socket dropped as the goal arrived, the
		// pre-goal re-read failed, and the claim was never released, so every
		// later goal on the account got 409 until a restart.
		const account = makeAccount("p1");
		markStateFresh(account, 0); // stale, so the handler re-reads it
		let reads = 0;
		account.refresh = () => {
			reads++;
			return Promise.reject(new Error("account is reconnecting"));
		};
		const ctx = makeContext({ accounts: [account] });
		const submit = (): Promise<Response> =>
			handleExecuteGoal(
				new Request("http://localhost/accounts/p1/goal", {
					method: "POST",
					body: JSON.stringify({ type: "ensure-undocked" }),
					headers: { "Content-Type": "application/json" },
				}),
				{ playerId: "p1" },
				ctx,
			);

		const res = await submit();
		expect(res.status).toBe(503);
		expect(((await res.json()) as { error: string }).error).toContain("account is reconnecting");
		expect(ctx.claimedAccounts.has("p1")).toBe(false);
		expect(ctx.executingGoals.has("p1")).toBe(false);

		// The next submission is not refused as "already being processed".
		const again = await submit();
		expect(again.status).toBe(503);
		expect(reads).toBe(2);
	});

	test("a goal's warnings name the account and ship it ran on", async () => {
		// The low-fuel warning comes from deep inside ensure-fueled, a module that
		// knows nothing of accounts. A log monitor filtering on ship or account
		// needs it tagged anyway.
		const account = new FakeLibManagedAccount({
			playerId: "p1",
			username: "Carol Jordan",
			state: {
				ship: { name: "Wayfarer", fuel: 10, max_fuel: 100 },
				location: { docked_at: "sol_base" },
			} as unknown as GameState,
			handlers: {
				refuel: () => {
					throw new SpacemoltError(
						"no_fuel_source",
						"No fuel cells in cargo and insufficient credits",
					);
				},
			},
		});
		const ctx = makeContext({ accounts: [account] });

		const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
		await handleExecuteGoal(
			new Request("http://localhost/accounts/p1/goal", {
				method: "POST",
				body: JSON.stringify({ type: "ensure-fueled" }),
				headers: { "Content-Type": "application/json" },
			}),
			{ playerId: "p1" },
			ctx,
		);
		const warnLines = warnSpy.mock.calls.map((c) => String(c[0]));
		warnSpy.mockRestore();

		const refuelLine = warnLines.find((l) => l.includes("[goal:ensure-fueled]"));
		expect(refuelLine).toContain("[goal:ensure-fueled] [Carol Jordan / Wayfarer] Refuel skipped");
	});

	test("returns 400 for unknown goal type", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/goal", {
			method: "POST",
			body: JSON.stringify({ type: "nonexistent-goal" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoal(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body["error"] as string).toContain("Unknown goal type");
	});

	test("returns 410 deprecated for the removed craft goal", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/goal", {
			method: "POST",
			body: JSON.stringify({ type: "craft", options: { recipeId: "iron_bar" } }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoal(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(410);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body["error"] as string).toContain("DEPRECATED");
		expect(body["error"] as string).toContain("raw");
	});

	test("returns 400 for missing goal type", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/goal", {
			method: "POST",
			body: JSON.stringify({}),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoal(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("rejects one of two concurrent sync submissions for the same account", async () => {
		// Regression: see the equivalent handleExecuteGoalAsync test — the same
		// race existed here, since executingGoals.set() also happened only
		// after several awaits past the initial "is anything running" checks.
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const makeReq = () =>
			new Request("http://localhost/accounts/p1/goal", {
				method: "POST",
				body: JSON.stringify({ type: "ensure-undocked" }),
				headers: { "Content-Type": "application/json" },
			});

		const [resA, resB] = await Promise.all([
			handleExecuteGoal(makeReq(), { playerId: "p1" }, ctx),
			handleExecuteGoal(makeReq(), { playerId: "p1" }, ctx),
		]);

		const statuses = [resA.status, resB.status].sort();
		expect(statuses).toEqual([200, 409]);
	});

	test("returns 400 for invalid JSON body", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/goal", {
			method: "POST",
			body: "not json",
		});

		const res = await handleExecuteGoal(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 400 for missing required options", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/goal", {
			method: "POST",
			body: JSON.stringify({ type: "navigate-to-system", options: {} }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoal(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
		const body = (await res.json()) as Record<string, unknown>;
		// Validated via the @setpoint/protocol zod schema — the goal-registry
		// formats the ZodError into a readable "options.<field>: <message>" string.
		expect(body["error"] as string).toBe("options.targetSystemId: Required");
	});

	test("returns 409 immediately when a sync goal is already executing for this account", async () => {
		// The dispatcher's original behavior was to reject outright when a goal
		// or loop was already in progress, not queue behind it. A queuing
		// window here is exactly what let two overlapping goal executions run
		// concurrently against the same ship.
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		ctx.executingGoals.set("p1", {
			goalType: "test-goal",
			startedAt: new Date().toISOString(),
			controller: new AbortController(),
			progress: { goalType: "test-goal", completedSteps: [], remainingSteps: [] },
			promise: Promise.resolve(),
		});

		const req = new Request("http://localhost/accounts/p1/goal", {
			method: "POST",
			body: JSON.stringify({ type: "ensure-undocked" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoal(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(409);
	});

	test("client disconnect signals the goal to abort but keeps the executingGoals lock until it actually settles", async () => {
		let releaseFindRoute: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			releaseFindRoute = resolve;
		});
		const account = new FakeLibManagedAccount({
			playerId: "p1",
			username: "TestPlayer",
			state: { location: { system_id: "sol", poi_id: "p" } },
			handlers: {
				find_route: async () => {
					await gate;
					return {
						result: "",
						structuredContent: {
							cargo_used: 0,
							estimated_fuel: 0,
							found: true,
							fuel_available: 1000,
							fuel_per_jump: 0,
							message: "",
							route: [],
							target_system: "alpha",
							total_jumps: 0,
						},
					};
				},
			},
		});
		const ctx = makeContext({ accounts: [account] });

		const abortController = new AbortController();
		const req = new Request("http://localhost/accounts/p1/goal", {
			method: "POST",
			body: JSON.stringify({ type: "navigate-to-system", options: { targetSystemId: "alpha" } }),
			headers: { "Content-Type": "application/json" },
			signal: abortController.signal,
		});

		const res = await handleExecuteGoal(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(200);

		const executing = ctx.executingGoals.get("p1");
		expect(executing).toBeDefined();
		const goalPromise = executing?.promise;

		// Simulate the client disconnecting while find_route is still pending.
		abortController.abort();
		await Promise.resolve();
		await Promise.resolve();

		// The goal's own controller must be signaled...
		expect(executing?.controller.signal.aborted).toBe(true);
		// ...but the lock must NOT be cleared just because the client left —
		// a fresh submission racing this still-running goal is the bug this fixes.
		expect(ctx.executingGoals.has("p1")).toBe(true);

		// Let find_route resolve; navigate-to-system's own signal check then
		// stops it at the top of the hop loop.
		releaseFindRoute?.();
		await goalPromise;
		await Promise.resolve();

		expect(ctx.executingGoals.has("p1")).toBe(false);
	});

	test("returns 409 when an async job is running for this account", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		ctx.jobManager.create("p1");

		const req = new Request("http://localhost/accounts/p1/goal", {
			method: "POST",
			body: JSON.stringify({ type: "ensure-undocked" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoal(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(409);
	});

	test("clears executingGoals lock after goal completes (even on error)", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		expect(ctx.executingGoals.has("p1")).toBe(false);

		// Use a goal that gets past validation but throws during execute (endpoint not mocked)
		const req = new Request("http://localhost/accounts/p1/goal", {
			method: "POST",
			body: JSON.stringify({ type: "ensure-undocked" }),
			headers: { "Content-Type": "application/json" },
		});

		// Streaming response: handler returns immediately; drain body to wait for the
		// async .catch() callback that clears the lock after goal throws.
		const res = await handleExecuteGoal(req, { playerId: "p1" }, ctx);
		await res.text(); // wait for goal to throw and lock to be cleared

		// Lock must be cleared regardless of outcome
		expect(ctx.executingGoals.has("p1")).toBe(false);
	});

	test("refreshes state before executing when the cache is stale", async () => {
		const account = makeAccount("p1");
		markStateFresh(account, Date.now() - 1_000_000); // long past the freshness TTL
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/goal", {
			method: "POST",
			body: JSON.stringify({ type: "ensure-undocked" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoal(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(200);
		await res.text(); // drain to let the goal (and its own post-completion refresh) finish
		// 2 = 1 pre-execute refresh (stale cache) + 1 unconditional post-completion refresh.
		expect(account.refreshCalls).toBe(2);
	});

	test("does not refresh state before executing when the cache is fresh", async () => {
		const account = makeAccount("p1");
		markStateFresh(account); // just marked — well within the TTL
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/goal", {
			method: "POST",
			body: JSON.stringify({ type: "ensure-undocked" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoal(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(200);
		await res.text(); // drain to let the goal (and its own post-completion refresh) finish
		// 1 = 0 pre-execute refresh (fresh cache, skipped) + 1 unconditional post-completion refresh.
		expect(account.refreshCalls).toBe(1);
	});
});

// ── Execute Goal Async ───────────────────────────────────────────────

describe("handleExecuteGoalAsync", () => {
	test("releases the account's claim when the job record cannot be written", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		ctx.jobManager.create = () => {
			throw new Error("database is locked");
		};
		const req = new Request("http://localhost/accounts/p1/goal/async", {
			method: "POST",
			body: JSON.stringify({ type: "ensure-undocked" }),
			headers: { "Content-Type": "application/json" },
		});

		await expect(handleExecuteGoalAsync(req, { playerId: "p1" }, ctx)).rejects.toThrow(
			"database is locked",
		);
		expect(ctx.claimedAccounts.has("p1")).toBe(false);
	});

	test("a failed state read while setting up an async goal fails the job and leaves the account free", async () => {
		const account = makeAccount("p1");
		markStateFresh(account, 0); // stale, so the goal re-reads it
		account.refresh = () => Promise.reject(new Error("account is reconnecting"));
		const ctx = makeContext({ accounts: [account] });
		const submit = (): Promise<Response> =>
			handleExecuteGoalAsync(
				new Request("http://localhost/accounts/p1/goal/async", {
					method: "POST",
					body: JSON.stringify({ type: "ensure-undocked" }),
					headers: { "Content-Type": "application/json" },
				}),
				{ playerId: "p1" },
				ctx,
			);

		// The id is answered either way; the caller learns of the failure by polling.
		const res = await submit();
		expect(res.status).toBe(202);
		const { job_id } = (await res.json()) as { job_id: string };
		await settle();
		const job = ctx.jobManager.get(job_id);
		expect(job?.status).toBe("failed");
		expect(job?.error).toContain("account is reconnecting");
		expect(ctx.jobManager.isRunning("p1")).toBe(false);
		expect(ctx.claimedAccounts.has("p1")).toBe(false);
		expect((await submit()).status).toBe(202);
	});

	test("returns 202 with job_id for valid goal", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/goal/async", {
			method: "POST",
			body: JSON.stringify({ type: "ensure-undocked" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoalAsync(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(202);
		const body = (await res.json()) as Record<string, unknown>;
		expect(typeof body["job_id"]).toBe("string");
		expect((body["job_id"] as string).length).toBeGreaterThan(0);
	});

	test("stores goal options in the job record for resumption", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/goal/async", {
			method: "POST",
			body: JSON.stringify({ type: "ensure-undocked", options: { someFlag: true } }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoalAsync(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(202);
		const body = (await res.json()) as Record<string, unknown>;
		const jobId = body["job_id"] as string;

		const job = ctx.jobManager.get(jobId);
		expect(job?.goalType).toBe("ensure-undocked");
		expect(job?.goalOptions).toEqual({ someFlag: true });
	});

	test("returns 404 for unknown account", async () => {
		const ctx = makeContext();
		const req = new Request("http://localhost/accounts/unknown/goal/async", {
			method: "POST",
			body: JSON.stringify({ type: "ensure-undocked" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoalAsync(req, { playerId: "unknown" }, ctx);
		expect(res.status).toBe(404);
	});

	test("returns 409 when loop is running", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account], loopRunning: true });
		const req = new Request("http://localhost/accounts/p1/goal/async", {
			method: "POST",
			body: JSON.stringify({ type: "ensure-undocked" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoalAsync(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(409);
	});

	test("returns 409 when async job already running for account", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		// Manually create a running job for p1
		ctx.jobManager.create("p1");

		const req = new Request("http://localhost/accounts/p1/goal/async", {
			method: "POST",
			body: JSON.stringify({ type: "ensure-undocked" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoalAsync(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(409);
	});

	test("returns 400 for unknown goal type", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/goal/async", {
			method: "POST",
			body: JSON.stringify({ type: "nonexistent-goal" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoalAsync(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 400 with a validation message for missing required options", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/goal/async", {
			method: "POST",
			body: JSON.stringify({ type: "navigate-to-system", options: {} }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoalAsync(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body["error"] as string).toBe("options.targetSystemId: Required");
	});

	test("returns 410 deprecated for the removed craft goal", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/goal/async", {
			method: "POST",
			body: JSON.stringify({ type: "craft", options: { recipeId: "iron_bar" } }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoalAsync(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(410);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body["error"] as string).toContain("DEPRECATED");
	});

	test("returns 409 when a sync goal is already executing for this account", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		ctx.executingGoals.set("p1", {
			goalType: "test-goal",
			startedAt: new Date().toISOString(),
			controller: new AbortController(),
			progress: { goalType: "test-goal", completedSteps: [], remainingSteps: [] },
			promise: Promise.resolve(),
		});

		const req = new Request("http://localhost/accounts/p1/goal/async", {
			method: "POST",
			body: JSON.stringify({ type: "ensure-undocked" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoalAsync(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(409);
	});

	test("refreshes state before executing when the cache is stale", async () => {
		const account = makeAccount("p1");
		markStateFresh(account, Date.now() - 1_000_000); // long past the freshness TTL
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/goal/async", {
			method: "POST",
			body: JSON.stringify({ type: "ensure-undocked" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoalAsync(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(202);
		await settle();
		// 2 = 1 pre-execute refresh (stale cache) + 1 unconditional post-completion refresh.
		expect(account.refreshCalls).toBe(2);
	});

	test("rejects one of two concurrent submissions for the same account", async () => {
		// Regression: the "is anything running" checks used to happen well
		// before the account was actually recorded as running (several awaits
		// later), so two concurrent submissions for the same account could
		// both pass every check and both end up executing against the same
		// ship at once. Guarded now by a synchronous claim taken before the
		// first await.
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const makeReq = () =>
			new Request("http://localhost/accounts/p1/goal/async", {
				method: "POST",
				body: JSON.stringify({ type: "ensure-undocked" }),
				headers: { "Content-Type": "application/json" },
			});

		const [resA, resB] = await Promise.all([
			handleExecuteGoalAsync(makeReq(), { playerId: "p1" }, ctx),
			handleExecuteGoalAsync(makeReq(), { playerId: "p1" }, ctx),
		]);

		const statuses = [resA.status, resB.status].sort();
		expect(statuses).toEqual([202, 409]);
	});

	test("does not refresh state before executing when the cache is fresh", async () => {
		const account = makeAccount("p1");
		markStateFresh(account); // just marked — well within the TTL
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/goal/async", {
			method: "POST",
			body: JSON.stringify({ type: "ensure-undocked" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleExecuteGoalAsync(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(202);
		await settle();
		// 1 = 0 pre-execute refresh (fresh cache, skipped) + 1 unconditional post-completion refresh.
		expect(account.refreshCalls).toBe(1);
	});
});

// ── Get Job ──────────────────────────────────────────────────────────

describe("handleGetJob", () => {
	test("returns 404 for unknown job", async () => {
		const ctx = makeContext();
		const res = handleGetJob(
			new Request("http://localhost/jobs/nonexistent"),
			{ jobId: "nonexistent" },
			ctx,
		);
		expect(res.status).toBe(404);
	});

	test("returns running status while job is in flight", async () => {
		const ctx = makeContext();
		const job = ctx.jobManager.create("p1");

		const res = handleGetJob(
			new Request(`http://localhost/jobs/${job.jobId}`),
			{ jobId: job.jobId },
			ctx,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body["status"]).toBe("running");
		expect(body["jobId"]).toBe(job.jobId);
		expect(body["accountId"]).toBe("p1");
	});

	test("returns completed result after job finishes", async () => {
		const ctx = makeContext();
		const job = ctx.jobManager.create("p1");
		ctx.jobManager.complete(job.jobId, {
			success: true,
			message: "Done",
			ticksUsed: 1,
			alreadySatisfied: false,
		});

		const res = handleGetJob(
			new Request(`http://localhost/jobs/${job.jobId}`),
			{ jobId: job.jobId },
			ctx,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body["status"]).toBe("completed");
		expect(typeof body["completedAt"]).toBe("string");
		const result = body["result"] as Record<string, unknown>;
		expect(result["success"]).toBe(true);
		expect(result["message"]).toBe("Done");
	});

	test("returns failed result after goal throws", async () => {
		const ctx = makeContext();
		const job = ctx.jobManager.create("p1");
		ctx.jobManager.fail(job.jobId, "something went wrong");

		const res = handleGetJob(
			new Request(`http://localhost/jobs/${job.jobId}`),
			{ jobId: job.jobId },
			ctx,
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body["status"]).toBe("failed");
		expect(body["error"]).toBe("something went wrong");
		expect(typeof body["completedAt"]).toBe("string");
	});
});

// ── Raw Action ──────────────────────────────────────────────────────

describe("handleRawAction", () => {
	test("refuses at once with 503 while the account is reconnecting, sending nothing", async () => {
		// A raw caller has its own timeout; a call it gave up on that executes
		// after the reconnect is a mutation that runs twice.
		let sent = 0;
		const account = new FakeLibManagedAccount({
			playerId: "p1",
			username: "TestPlayer",
			handlers: {
				jump: () => {
					sent++;
					return { result: {} };
				},
			},
		});
		Object.defineProperty(account, "authenticated", { value: false });
		const ctx = makeContext({ accounts: [account] });

		const res = await handleRawAction(
			new Request("http://localhost/accounts/p1/raw", {
				method: "POST",
				body: JSON.stringify({ toolGroup: "spacemolt", action: "jump", params: { id: "sol" } }),
				headers: { "Content-Type": "application/json" },
			}),
			{ playerId: "p1" },
			ctx,
		);

		expect(res.status).toBe(503);
		expect(((await res.json()) as { code: string }).code).toBe("reconnecting");
		expect(sent).toBe(0);
	});

	test("answers a storage view repeated in one tick from the first, and reads again after a raw mutation", async () => {
		let views = 0;
		const account = new FakeLibManagedAccount({
			playerId: "p1",
			username: "TestPlayer",
			handlers: {
				view: () => {
					views++;
					return { result: { items: views }, structuredContent: { items: views } };
				},
			},
		});
		const ctx = makeContext({ accounts: [account] });
		const raw = (action: string, params: Record<string, unknown>): Promise<Response> =>
			handleRawAction(
				new Request("http://localhost/accounts/p1/raw", {
					method: "POST",
					body: JSON.stringify({ toolGroup: "spacemolt_storage", action, params }),
					headers: { "Content-Type": "application/json" },
				}),
				{ playerId: "p1" },
				ctx,
			);
		const faction = { target: "faction", station_id: "sol_station" };

		const first = (await (await raw("view", faction)).json()) as Record<string, unknown>;
		const repeat = (await (await raw("view", faction)).json()) as Record<string, unknown>;
		expect(views).toBe(1);
		expect(first["shared"]).toBeUndefined();
		expect(repeat).toEqual({ ...first, shared: true });

		await raw("deposit", { target: "faction", item_id: "iron_ore", quantity: 1 });
		const after = (await (await raw("view", faction)).json()) as Record<string, unknown>;
		expect(views).toBe(2);
		expect(after["shared"]).toBeUndefined();
	});

	test("keeps answering a repeated storage view while a raw mutation is queued, and reads again once it has run", async () => {
		let views = 0;
		let runCraft: () => void = () => {};
		const account = new FakeLibManagedAccount({
			playerId: "p1",
			username: "TestPlayer",
			handlers: {
				view: () => {
					views++;
					return { result: { items: views }, structuredContent: { items: views } };
				},
			},
		});
		// The craft stays queued until the test lets it run, as the game holds a
		// mutation for the next tick.
		const send = account.send.bind(account);
		account.send = (tool, action, params) =>
			action === "craft"
				? new Promise((resolve) => {
						runCraft = () => resolve(send(tool, action, params));
					})
				: send(tool, action, params);
		const ctx = makeContext({ accounts: [account] });
		const raw = (
			toolGroup: string,
			action: string,
			params: Record<string, unknown>,
		): Promise<Response> =>
			handleRawAction(
				new Request("http://localhost/accounts/p1/raw", {
					method: "POST",
					body: JSON.stringify({ toolGroup, action, params }),
					headers: { "Content-Type": "application/json" },
				}),
				{ playerId: "p1" },
				ctx,
			);
		const faction = { target: "faction" };

		await raw("spacemolt_storage", "view", faction);
		const crafted = raw("spacemolt", "craft", { recipe_id: "refine_steel" });
		const whileQueued = (await (await raw("spacemolt_storage", "view", faction)).json()) as Record<
			string,
			unknown
		>;
		expect(views).toBe(1);
		expect(whileQueued["shared"]).toBe(true);

		runCraft();
		await crafted;
		const afterRun = (await (await raw("spacemolt_storage", "view", faction)).json()) as Record<
			string,
			unknown
		>;
		expect(views).toBe(2);
		expect(afterRun["shared"]).toBeUndefined();
	});

	test("refuses a raw mutation with 503 while the account is held after a handover, but serves queries", async () => {
		let jumps = 0;
		let statuses = 0;
		const account = new FakeLibManagedAccount({
			playerId: "p1",
			username: "TestPlayer",
			handlers: {
				jump: () => {
					jumps++;
					return { result: {} };
				},
				get_status: () => {
					statuses++;
					return { result: {} };
				},
			},
		});
		const ctx = makeContext({ accounts: [account] });
		// The handover re-read of this account has not come in yet.
		ctx.gameCallGate.holdAfterHandover("p1", account, new Promise<void>(() => {}));
		const raw = (action: string, params?: Record<string, unknown>): Promise<Response> =>
			handleRawAction(
				new Request("http://localhost/accounts/p1/raw", {
					method: "POST",
					body: JSON.stringify({ toolGroup: "spacemolt", action, params }),
					headers: { "Content-Type": "application/json" },
				}),
				{ playerId: "p1" },
				ctx,
			);

		const refused = await raw("jump", { id: "sol" });
		expect(refused.status).toBe(503);
		expect(refused.headers.get("Retry-After")).toBe("5");
		expect(((await refused.json()) as { code: string }).code).toBe("handover");
		expect(jumps).toBe(0);

		const served = await raw("get_status");
		expect(served.status).toBe(200);
		expect(statuses).toBe(1);
	});

	test("refuses at once with 503 and Retry-After while the game has the IP blocked", async () => {
		let sent = 0;
		const account = new FakeLibManagedAccount({
			playerId: "p1",
			username: "TestPlayer",
			handlers: {
				view: () => {
					sent++;
					return { result: {} };
				},
			},
		});
		const ctx = makeContext({ accounts: [account] });
		const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
		ctx.gameCallGate.noteFailure(
			new Error(
				"Your IP has been temporarily blocked due to excessive rate limit violations. Try again in 120 seconds.",
			),
		);
		warnSpy.mockRestore();

		const res = await handleRawAction(
			new Request("http://localhost/accounts/p1/raw", {
				method: "POST",
				body: JSON.stringify({ toolGroup: "storage", action: "view" }),
				headers: { "Content-Type": "application/json" },
			}),
			{ playerId: "p1" },
			ctx,
		);

		expect(res.status).toBe(503);
		expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(100);
		expect(((await res.json()) as { code: string }).code).toBe("ip_blocked");
		expect(sent).toBe(0);
	});

	test("logs a failed call as well as returning it, so the daemon keeps a record", async () => {
		const account = new FakeLibManagedAccount({
			playerId: "p1",
			username: "TestPlayer",
			handlers: {
				view: () => {
					throw new Error("No response to spacemolt_storage/view within 15000ms");
				},
			},
		});
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/raw", {
			method: "POST",
			body: JSON.stringify({ toolGroup: "storage", action: "view" }),
			headers: { "Content-Type": "application/json" },
		});

		const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
		const res = await handleRawAction(req, { playerId: "p1" }, ctx);
		const warnLines = warnSpy.mock.calls.map((c) => String(c[0])).join("\n");
		warnSpy.mockRestore();

		expect(res.status).toBe(500);
		expect(warnLines).toContain(
			"[p1] Raw spacemolt_storage/view failed: No response to spacemolt_storage/view within 15000ms",
		);
	});

	test("returns 404 for unknown account", async () => {
		const ctx = makeContext();
		const req = new Request("http://localhost/accounts/unknown/raw", {
			method: "POST",
			body: JSON.stringify({ toolGroup: "spacemolt", action: "get_state" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRawAction(req, { playerId: "unknown" }, ctx);
		expect(res.status).toBe(404);
	});

	test("returns 400 for missing toolGroup", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/raw", {
			method: "POST",
			body: JSON.stringify({ action: "get_state" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRawAction(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 400 for missing action", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/raw", {
			method: "POST",
			body: JSON.stringify({ toolGroup: "spacemolt" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRawAction(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 400 for path-traversal characters in toolGroup", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/raw", {
			method: "POST",
			body: JSON.stringify({ toolGroup: "../admin", action: "get_state" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRawAction(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 400 for path-traversal characters in action", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/raw", {
			method: "POST",
			body: JSON.stringify({ toolGroup: "spacemolt", action: "../../secret" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRawAction(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("returns 400 for invalid JSON body", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/raw", {
			method: "POST",
			body: "not json",
		});

		const res = await handleRawAction(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
	});

	test("normalizes short tool group name by prepending spacemolt_", async () => {
		let capturedToolGroup = "";
		const account = makeAccount("p1");
		account.send = mock(async (toolGroup: string) => {
			capturedToolGroup = toolGroup;
			return { command: "list", tick: 3, delta: { ship: { fuel: 9 } } };
		}) as unknown as typeof account.send;
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/raw", {
			method: "POST",
			body: JSON.stringify({ toolGroup: "facility", action: "list" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRawAction(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(200);
		expect(capturedToolGroup).toBe("spacemolt_facility");
	});

	test("does not modify tool group that already starts with spacemolt", async () => {
		let capturedToolGroup = "";
		const account = makeAccount("p1");
		account.send = mock(async (toolGroup: string) => {
			capturedToolGroup = toolGroup;
			return { result: "ok", structuredContent: {} };
		}) as unknown as typeof account.send;
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/raw", {
			method: "POST",
			body: JSON.stringify({ toolGroup: "spacemolt_market", action: "view_market" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRawAction(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(200);
		expect(capturedToolGroup).toBe("spacemolt_market");
	});

	test("normalizes a mutation result to the delta envelope (no notifications)", async () => {
		const account = makeAccount("p1");
		account.send = mock(async () => ({
			command: "dock",
			tick: 7,
			delta: { location: { docked_at: "base-1" } },
			autoDocked: true,
		})) as unknown as typeof account.send;
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/raw", {
			method: "POST",
			body: JSON.stringify({ toolGroup: "spacemolt", action: "dock" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRawAction(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body["command"]).toBe("dock");
		expect(body["tick"]).toBe(7);
		expect(body["result"]).toEqual({ location: { docked_at: "base-1" } });
		expect(body["structuredContent"]).toEqual({ location: { docked_at: "base-1" } });
		expect("notifications" in body).toBe(false);
	});

	test("normalizes a query result and omits notifications", async () => {
		const account = makeAccount("p1");
		account.send = mock(async () => ({
			result: "rendered",
			structuredContent: { orders: [{ id: "o1" }] },
		})) as typeof account.send;
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/raw", {
			method: "POST",
			body: JSON.stringify({ toolGroup: "spacemolt_market", action: "view_market" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRawAction(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body["result"]).toBe("rendered");
		expect(body["structuredContent"]).toEqual({ orders: [{ id: "o1" }] });
		expect("notifications" in body).toBe(false);
	});

	// subscribe_market/unsubscribe_market and subscribe_observation/
	// unsubscribe_observation route through the lib's typed wrapper methods,
	// which seed and drop the caches GET /accounts/:playerId/market|observation
	// serves and answer with the snapshot as both result and structuredContent.

	test("subscribe_market routes through the typed wrapper so the market cache is actually seeded", async () => {
		const account = new FakeLibManagedAccount({
			playerId: "p1",
			username: "TestPlayer",
			handlers: {
				subscribe_market: () => ({
					result: "ok",
					structuredContent: {
						base_id: "gold_run_extraction_hub",
						items: [
							{
								item_id: "cargo_container",
								sell_orders: [{ price_each: 32, quantity: 5 }],
								buy_orders: [],
							},
						],
					},
				}),
			},
		});
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/raw", {
			method: "POST",
			body: JSON.stringify({ toolGroup: "spacemolt_market", action: "subscribe_market" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRawAction(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(200);
		const book = account.market("gold_run_extraction_hub");
		expect(book?.items.get("cargo_container")?.sell_orders[0]?.price_each).toBe(32);
	});

	test("unsubscribe_market routes through the typed wrapper so the market cache is actually dropped", async () => {
		const account = new FakeLibManagedAccount({
			playerId: "p1",
			username: "TestPlayer",
			state: { location: { docked_at: "gold_run_extraction_hub" } },
		});
		account.setMarketBook("gold_run_extraction_hub", {
			base_id: "gold_run_extraction_hub",
			tick: 0,
			items: new Map([
				[
					"cargo_container",
					{
						item_id: "cargo_container",
						sell_orders: [{ price_each: 32, quantity: 5 }],
						buy_orders: [],
					},
				],
			]),
		});
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/raw", {
			method: "POST",
			body: JSON.stringify({ toolGroup: "spacemolt_market", action: "unsubscribe_market" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRawAction(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(200);
		expect(account.market("gold_run_extraction_hub")).toBeUndefined();
	});

	test("subscribe_market and unsubscribe_market pass base_id through to watch another station", async () => {
		const account = new FakeLibManagedAccount({
			playerId: "p1",
			username: "TestPlayer",
			state: { location: { docked_at: "sol_base" } },
			handlers: {
				subscribe_market: (params) => ({
					result: "ok",
					structuredContent: {
						base_id: (params as { base_id?: string } | undefined)?.base_id,
						items: [],
					},
				}),
			},
		});
		const ctx = makeContext({ accounts: [account] });
		const raw = (action: string): Request =>
			new Request("http://localhost/accounts/p1/raw", {
				method: "POST",
				body: JSON.stringify({
					toolGroup: "spacemolt_market",
					action,
					params: { base_id: "vega_base" },
				}),
				headers: { "Content-Type": "application/json" },
			});

		const subscribed = await handleRawAction(raw("subscribe_market"), { playerId: "p1" }, ctx);
		expect(subscribed.status).toBe(200);
		expect(account.calls).toContainEqual({
			action: "subscribe_market",
			params: { base_id: "vega_base" },
		});
		expect(account.market("vega_base")).toBeDefined();

		const unsubscribed = await handleRawAction(raw("unsubscribe_market"), { playerId: "p1" }, ctx);
		expect(unsubscribed.status).toBe(200);
		expect(account.calls).toContainEqual({
			action: "unsubscribe_market",
			params: { base_id: "vega_base" },
		});
		expect(account.market("vega_base")).toBeUndefined();
	});

	test("subscribe_observation routes through the typed wrapper so the observation cache is actually seeded", async () => {
		const account = new FakeLibManagedAccount({
			playerId: "p1",
			username: "TestPlayer",
			handlers: {
				subscribe_observation: () => ({
					result: "ok",
					structuredContent: {
						action: "subscribe_observation",
						poi_id: "sol_station",
						system_id: "sol",
						active_scan: false,
						unknown_signature: false,
						nearby: [{ player_id: "p2", username: "Nova", in_combat: false }],
						system_agents: [],
						cloaked_contacts: [],
					},
				}),
			},
		});
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/raw", {
			method: "POST",
			body: JSON.stringify({ toolGroup: "spacemolt", action: "subscribe_observation" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRawAction(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(200);
		expect(account.observation()?.nearby.get("p2")?.username).toBe("Nova");
	});

	test("unsubscribe_observation routes through the typed wrapper so the observation cache is actually cleared", async () => {
		const account = makeAccount("p1");
		account.setObservation({
			poi_id: "sol_station",
			tick: 0,
			nearby: new Map(),
			pirates: new Map(),
			empireNpcs: new Map(),
			creatures: new Map(),
			prizes: new Map(),
			arenaNpcs: new Map(),
			repeaters: new Map(),
			offlineCollapsed: 0,
			shipCounts: new Map(),
			cloaked: new Map(),
			unknownSignature: false,
			activeScan: false,
		});
		const ctx = makeContext({ accounts: [account] });
		const req = new Request("http://localhost/accounts/p1/raw", {
			method: "POST",
			body: JSON.stringify({ toolGroup: "spacemolt", action: "unsubscribe_observation" }),
			headers: { "Content-Type": "application/json" },
		});

		const res = await handleRawAction(req, { playerId: "p1" }, ctx);
		expect(res.status).toBe(200);
		expect(account.observation()).toBeNull();
	});
});

// ── Dashboard ────────────────────────────────────────────────────────

describe("handleDashboardData", () => {
	test("carries each account's live connection state", async () => {
		const up = makeAccount("p1", "Player1");
		const down = makeAccount("p2", "Player2");
		Object.defineProperty(down, "authenticated", { value: false });
		const ctx = makeContext({ accounts: [up, down] });

		const res = handleDashboardData(new Request("http://localhost/dashboard/data"), {}, ctx);
		const body = (await res.json()) as { accounts: Array<{ player_id: string; status: string }> };
		const status = Object.fromEntries(body.accounts.map((a) => [a.player_id, a.status]));
		expect(status).toEqual({ p1: "connected", p2: "reconnecting" });
	});

	test("returns 200 JSON with accounts array", async () => {
		const account = makeAccount("p1", "Player1");
		const state = makeState({
			player: { id: "p1", username: "Player1", credits: 9500 },
			ship: {
				id: "s1",
				hull: 80,
				max_hull: 100,
				fuel: 40,
				max_fuel: 50,
				cargo_capacity: 100,
				cargo_used: 10,
			},
			location: {
				system_id: "sol",
				system_name: "Sol",
				poi_id: "belt",
				poi_name: "Asteroid Belt",
			},
		});
		const ctx = makeContext({ accounts: [account], state });

		const res = handleDashboardData(new Request("http://localhost/dashboard/data"), {}, ctx);
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(Array.isArray(body["accounts"])).toBe(true);
		const accounts = body["accounts"] as Array<Record<string, unknown>>;
		expect(accounts).toHaveLength(1);
		expect(accounts[0]?.["username"]).toBe("Player1");
		expect(accounts[0]?.["player_id"]).toBe("p1");
	});

	test("includes uptimeMs and startedAt", async () => {
		const ctx = makeContext();
		const res = handleDashboardData(new Request("http://localhost/dashboard/data"), {}, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		expect(typeof body["uptimeMs"]).toBe("number");
		expect(body["startedAt"]).toBe("2026-01-01T00:00:00.000Z");
	});

	test("account entries include state, loop, and recentJobs", async () => {
		const account = makeAccount("p1", "Pilot");
		const ctx = makeContext({ accounts: [account] });
		// Create a job for this account
		ctx.jobManager.create("p1");

		const res = handleDashboardData(new Request("http://localhost/dashboard/data"), {}, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		const accounts = body["accounts"] as Array<Record<string, unknown>>;
		const entry = accounts[0] as Record<string, unknown>;
		expect("state" in entry).toBe(true);
		expect("loop" in entry).toBe(true);
		expect(Array.isArray(entry["recentJobs"])).toBe(true);
		const jobs = entry["recentJobs"] as Array<Record<string, unknown>>;
		expect(jobs).toHaveLength(1);
		expect(jobs[0]?.["status"]).toBe("running");
	});

	test("returns empty accounts array when no accounts connected", async () => {
		const ctx = makeContext();
		const res = handleDashboardData(new Request("http://localhost/dashboard/data"), {}, ctx);
		const body = (await res.json()) as Record<string, unknown>;
		const accounts = body["accounts"] as Array<Record<string, unknown>>;
		expect(accounts).toHaveLength(0);
	});
});

// ── Get System ──────────────────────────────────────────────────────

describe("handleGetSystem", () => {
	test("returns current system when no systemId param", async () => {
		const account = makeAccount("p1");
		const mockGetSystem = mock(() =>
			Promise.resolve({
				structuredContent: { system: { id: "sys-current", name: "Current System" } },
			}),
		);
		account.query = mockGetSystem as unknown as typeof account.query;
		const ctx = makeContext({ accounts: [account] });

		const res = await handleGetSystem(
			new Request("http://localhost/accounts/p1/system"),
			{ playerId: "p1" },
			ctx,
		);
		const body = (await res.json()) as Record<string, unknown>;

		expect(res.status).toBe(200);
		expect(mockGetSystem).toHaveBeenCalled();
		const sys = body["system"] as Record<string, unknown>;
		expect(sys["id"]).toBe("sys-current");
	});

	test("uses get_system when account is in the requested system", async () => {
		const account = makeAccount("p1");
		const mockGetSystem = mock(() =>
			Promise.resolve({
				structuredContent: { system: { id: "sol", name: "Sol" } },
			}),
		);
		account.query = mockGetSystem as unknown as typeof account.query;
		// Account is in sol — state has matching system_id
		const ctx = makeContext({
			accounts: [account],
			state: makeState({
				location: { system_id: "sol", system_name: "Sol" } as StoredGameState["location"],
			}),
		});

		const res = await handleGetSystem(
			new Request("http://localhost/accounts/p1/system/sol"),
			{ playerId: "p1", systemId: "sol" },
			ctx,
		);
		const body = (await res.json()) as Record<string, unknown>;

		expect(res.status).toBe(200);
		expect(mockGetSystem).toHaveBeenCalled();
		const sys = body["system"] as Record<string, unknown>;
		expect(sys["id"]).toBe("sol");
	});

	test("returns 404 for unknown account", async () => {
		const ctx = makeContext();

		const res = await handleGetSystem(
			new Request("http://localhost/accounts/unknown/system"),
			{ playerId: "unknown" },
			ctx,
		);

		expect(res.status).toBe(404);
	});
});

describe("handleGetMarket", () => {
	test("returns the serialized book when subscribed", () => {
		const account = makeAccount("p1");
		account.setMarketBook("base-1", {
			base_id: "base-1",
			base_name: "Test Station",
			tick: 5,
			items: new Map([
				[
					"iron_ore",
					{
						item_id: "iron_ore",
						item_name: "Iron Ore",
						buy_orders: [],
						sell_orders: [{ price_each: 10, quantity: 5 }],
					},
				],
			]),
		});
		const ctx = makeContext({ accounts: [account] });

		const res = handleGetMarket(
			new Request("http://localhost/accounts/p1/market/base-1"),
			{ playerId: "p1", baseId: "base-1" },
			ctx,
		);

		expect(res.status).toBe(200);
	});

	test("body flattens items Map to an array", async () => {
		const account = makeAccount("p1");
		account.setMarketBook("base-1", {
			base_id: "base-1",
			tick: 5,
			items: new Map([["iron_ore", { item_id: "iron_ore", buy_orders: [], sell_orders: [] }]]),
		});
		const ctx = makeContext({ accounts: [account] });

		const res = handleGetMarket(
			new Request("http://localhost/accounts/p1/market/base-1"),
			{ playerId: "p1", baseId: "base-1" },
			ctx,
		);
		const body = (await res.json()) as { base_id: string; tick: number; items: unknown[] };

		expect(body.base_id).toBe("base-1");
		expect(body.tick).toBe(5);
		expect(body.items).toEqual([{ item_id: "iron_ore", buy_orders: [], sell_orders: [] }]);
	});

	test("returns 404 when not subscribed", () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = handleGetMarket(
			new Request("http://localhost/accounts/p1/market/base-1"),
			{ playerId: "p1", baseId: "base-1" },
			ctx,
		);

		expect(res.status).toBe(404);
	});

	test("returns 404 for unknown account", () => {
		const ctx = makeContext();

		const res = handleGetMarket(
			new Request("http://localhost/accounts/unknown/market/base-1"),
			{ playerId: "unknown", baseId: "base-1" },
			ctx,
		);

		expect(res.status).toBe(404);
	});

	test("returns 400 when baseId missing", () => {
		const ctx = makeContext();

		const res = handleGetMarket(
			new Request("http://localhost/accounts/p1/market/"),
			{ playerId: "p1" },
			ctx,
		);

		expect(res.status).toBe(400);
	});
});

describe("handleGetObservation", () => {
	test("returns the serialized view when subscribed", async () => {
		const account = makeAccount("p1");
		account.setObservation({
			poi_id: "sol_station",
			system_id: "sol",
			tick: 3,
			nearby: new Map([["p2", { player_id: "p2", username: "Other", in_combat: false }]]),
			pirates: new Map(),
			empireNpcs: new Map(),
			creatures: new Map(),
			prizes: new Map(),
			arenaNpcs: new Map(),
			repeaters: new Map(),
			offlineCollapsed: 0,
			shipCounts: new Map(),
			cloaked: new Map(),
			unknownSignature: false,
			activeScan: true,
		});
		const ctx = makeContext({ accounts: [account] });

		const res = handleGetObservation(
			new Request("http://localhost/accounts/p1/observation"),
			{ playerId: "p1" },
			ctx,
		);
		const body = (await res.json()) as {
			poi_id: string;
			nearby: unknown[];
			activeScan: boolean;
		};

		expect(res.status).toBe(200);
		expect(body.poi_id).toBe("sol_station");
		expect(body.activeScan).toBe(true);
		expect(body.nearby).toEqual([{ player_id: "p2", username: "Other", in_combat: false }]);
	});

	test("serializes every presence class the watch tracks, not just players", async () => {
		// Before @spacemolt/lib 14.2.0 the cache merged only the player arrays, so
		// a pirate arriving at a watched POI was invisible to this route. These
		// four assertions are the whole point of the bump.
		const account = makeAccount("p1");
		account.setObservation({
			poi_id: "sol_asteroid_belt",
			system_id: "sol",
			tick: 9,
			nearby: new Map(),
			pirates: new Map([
				[
					"pirate_1",
					{
						pirate_id: "pirate_1",
						name: "Raider",
						is_boss: false,
						status: "hostile",
						tier: "raider",
						hull: 100,
						max_hull: 100,
						shield: 50,
						max_shield: 50,
					},
				],
			]),
			empireNpcs: new Map([["npc_1", { npc_id: "npc_1", name: "Customs Patrol" }]]),
			creatures: new Map([["cr_1", { creature_id: "cr_1", name: "Void Drifter" }]]),
			prizes: new Map([["pz_1", { prize_id: "pz_1", name: "Derelict Hauler" }]]),
			arenaNpcs: new Map([["an_1", { npc_id: "an_1", name: "Arena Champion" }]]),
			repeaters: new Map([["rp_1", { repeater_id: "rp_1", name: "Lantern Repeater" }]]),
			offlineCollapsed: 4,
			shipCounts: new Map([
				["sol_belt", 3],
				["sol_station", 12],
			]),
			cloaked: new Map(),
			unknownSignature: false,
			activeScan: false,
		} as unknown as Parameters<typeof account.setObservation>[0]);
		const ctx = makeContext({ accounts: [account] });

		const res = handleGetObservation(
			new Request("http://localhost/accounts/p1/observation"),
			{ playerId: "p1" },
			ctx,
		);
		const body = (await res.json()) as {
			pirates: Array<{ pirate_id: string }>;
			empireNpcs: Array<{ npc_id: string }>;
			creatures: Array<{ creature_id: string }>;
			prizes: Array<{ prize_id: string }>;
			arenaNpcs: Array<{ npc_id: string }>;
			repeaters: Array<{ repeater_id: string }>;
			offlineCollapsed: number;
			shipCounts: Record<string, number>;
		};

		expect(body.pirates.map((p) => p.pirate_id)).toEqual(["pirate_1"]);
		expect(body.empireNpcs.map((n) => n.npc_id)).toEqual(["npc_1"]);
		expect(body.creatures.map((c) => c.creature_id)).toEqual(["cr_1"]);
		expect(body.prizes.map((p) => p.prize_id)).toEqual(["pz_1"]);
		expect(body.arenaNpcs.map((n) => n.npc_id)).toEqual(["an_1"]);
		expect(body.repeaters.map((r) => r.repeater_id)).toEqual(["rp_1"]);
		expect(body.offlineCollapsed).toBe(4);
		// A Map does not survive JSON.stringify, so it has to arrive as an object.
		expect(body.shipCounts).toEqual({ sol_belt: 3, sol_station: 12 });
		expect("system" in body).toBe(false);
	});

	test("returns 404 when not subscribed", () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = handleGetObservation(
			new Request("http://localhost/accounts/p1/observation"),
			{ playerId: "p1" },
			ctx,
		);

		expect(res.status).toBe(404);
	});

	test("returns 404 for unknown account", () => {
		const ctx = makeContext();

		const res = handleGetObservation(
			new Request("http://localhost/accounts/unknown/observation"),
			{ playerId: "unknown" },
			ctx,
		);

		expect(res.status).toBe(404);
	});
});

describe("handleCraftingEvents", () => {
	function craftingUpdate(runsDone: number): CraftingUpdateEvent {
		return {
			tick: 100 + runsDone,
			jobs: [
				{
					job_id: "job-1",
					completed: runsDone === 5,
					deposited: [],
					escrowed_credits: 0,
					mode: "craft",
					recipe: "widget",
					runs_done: runsDone,
					runs_remaining: 5 - runsDone,
					storage: "personal",
					venue: "workshop",
				},
			],
		};
	}

	async function readSseEvents(res: Response, count: number): Promise<CraftingUpdateEnvelope[]> {
		const reader = res.body?.getReader();
		if (!reader) throw new Error("Response has no body");
		const decoder = new TextDecoder();
		let buffered = "";
		const events: CraftingUpdateEnvelope[] = [];
		while (events.length < count) {
			const { value, done } = await reader.read();
			if (done) break;
			buffered += decoder.decode(value, { stream: true });
			let boundary = buffered.indexOf("\n\n");
			while (boundary !== -1) {
				const frame = buffered.slice(0, boundary);
				buffered = buffered.slice(boundary + 2);
				if (frame.startsWith("data: ")) {
					events.push(JSON.parse(frame.slice("data: ".length)));
				}
				boundary = buffered.indexOf("\n\n");
			}
		}
		await reader.cancel();
		return events;
	}

	test("returns 400 when playerId missing", () => {
		const ctx = makeContext();
		const res = handleCraftingEvents(
			new Request("http://localhost/accounts//crafting/events"),
			{},
			ctx,
		);
		expect(res.status).toBe(400);
	});

	test("returns 404 for unknown account", () => {
		const ctx = makeContext();
		const res = handleCraftingEvents(
			new Request("http://localhost/accounts/unknown/crafting/events"),
			{ playerId: "unknown" },
			ctx,
		);
		expect(res.status).toBe(404);
	});

	test("sets SSE headers", () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const res = handleCraftingEvents(
			new Request("http://localhost/accounts/p1/crafting/events"),
			{ playerId: "p1" },
			ctx,
		);
		expect(res.headers.get("Content-Type")).toBe("text/event-stream");
		expect(res.headers.get("Cache-Control")).toBe("no-cache");
		expect(res.headers.get("Connection")).toBe("keep-alive");
	});

	test("streams the buffered backlog immediately on connect", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		ctx.craftingEventsStore.record("p1", craftingUpdate(1));
		ctx.craftingEventsStore.record("p1", craftingUpdate(2));

		const res = handleCraftingEvents(
			new Request("http://localhost/accounts/p1/crafting/events"),
			{ playerId: "p1" },
			ctx,
		);

		const events = await readSseEvents(res, 2);
		expect(events).toHaveLength(2);
		expect(events[0]?.event.jobs[0]?.runs_done).toBe(1);
		expect(events[1]?.event.jobs[0]?.runs_done).toBe(2);
	});

	test("streams live events recorded after connecting", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = handleCraftingEvents(
			new Request("http://localhost/accounts/p1/crafting/events"),
			{ playerId: "p1" },
			ctx,
		);

		ctx.craftingEventsStore.record("p1", craftingUpdate(3));
		const events = await readSseEvents(res, 1);
		expect(events[0]?.event.jobs[0]?.runs_done).toBe(3);
	});

	test("resolves the account by username, keying the store by player_id", async () => {
		const account = makeAccount("p1", "Alice");
		const ctx = makeContext({ accounts: [account] });
		ctx.craftingEventsStore.record("p1", craftingUpdate(1));

		const res = handleCraftingEvents(
			new Request("http://localhost/accounts/Alice/crafting/events"),
			{ playerId: "Alice" },
			ctx,
		);

		const events = await readSseEvents(res, 1);
		expect(events[0]?.event.jobs[0]?.runs_done).toBe(1);
	});

	test("does not deliver another account's events", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = handleCraftingEvents(
			new Request("http://localhost/accounts/p1/crafting/events"),
			{ playerId: "p1" },
			ctx,
		);
		ctx.craftingEventsStore.record("p2", craftingUpdate(1));
		ctx.craftingEventsStore.record("p1", craftingUpdate(9));

		const events = await readSseEvents(res, 1);
		expect(events).toHaveLength(1);
		expect(events[0]?.event.jobs[0]?.runs_done).toBe(9);
	});
});

describe("handleCombatEvents", () => {
	function combatEvent(battleId: string): CombatEnvelope {
		return {
			receivedAt: new Date().toISOString(),
			type: "combat_interrupted",
			payload: { battleId, previousLoopType: "mining" },
		};
	}

	async function readSseEvents(res: Response, count: number): Promise<CombatEnvelope[]> {
		const reader = res.body?.getReader();
		if (!reader) throw new Error("Response has no body");
		const decoder = new TextDecoder();
		let buffered = "";
		const events: CombatEnvelope[] = [];
		while (events.length < count) {
			const { value, done } = await reader.read();
			if (done) break;
			buffered += decoder.decode(value, { stream: true });
			let boundary = buffered.indexOf("\n\n");
			while (boundary !== -1) {
				const frame = buffered.slice(0, boundary);
				buffered = buffered.slice(boundary + 2);
				if (frame.startsWith("data: ")) {
					events.push(JSON.parse(frame.slice("data: ".length)));
				}
				boundary = buffered.indexOf("\n\n");
			}
		}
		reader.cancel();
		return events;
	}

	test("returns 400 for missing playerId", () => {
		const ctx = makeContext();
		const res = handleCombatEvents(
			new Request("http://localhost/accounts//combat/events"),
			{},
			ctx,
		);
		expect(res.status).toBe(400);
	});

	test("returns 404 for unknown account", () => {
		const ctx = makeContext();
		const res = handleCombatEvents(
			new Request("http://localhost/accounts/unknown/combat/events"),
			{ playerId: "unknown" },
			ctx,
		);
		expect(res.status).toBe(404);
	});

	test("sets SSE headers", () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const res = handleCombatEvents(
			new Request("http://localhost/accounts/p1/combat/events"),
			{ playerId: "p1" },
			ctx,
		);
		expect(res.headers.get("Content-Type")).toBe("text/event-stream");
		expect(res.headers.get("Cache-Control")).toBe("no-cache");
		expect(res.headers.get("Connection")).toBe("keep-alive");
	});

	test("streams the buffered backlog immediately on connect", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		ctx.combatEventsStore.record("p1", combatEvent("b1"));
		ctx.combatEventsStore.record("p1", combatEvent("b2"));

		const res = handleCombatEvents(
			new Request("http://localhost/accounts/p1/combat/events"),
			{ playerId: "p1" },
			ctx,
		);

		const events = await readSseEvents(res, 2);
		expect(events).toHaveLength(2);
		expect((events[0]?.payload as { battleId: string }).battleId).toBe("b1");
		expect((events[1]?.payload as { battleId: string }).battleId).toBe("b2");
	});

	test("streams live events recorded after connecting", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = handleCombatEvents(
			new Request("http://localhost/accounts/p1/combat/events"),
			{ playerId: "p1" },
			ctx,
		);

		ctx.combatEventsStore.record("p1", combatEvent("b3"));
		const events = await readSseEvents(res, 1);
		expect((events[0]?.payload as { battleId: string }).battleId).toBe("b3");
	});

	test("does not deliver another account's events", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = handleCombatEvents(
			new Request("http://localhost/accounts/p1/combat/events"),
			{ playerId: "p1" },
			ctx,
		);
		ctx.combatEventsStore.record("p2", combatEvent("other"));
		ctx.combatEventsStore.record("p1", combatEvent("mine"));

		const events = await readSseEvents(res, 1);
		expect(events).toHaveLength(1);
		expect((events[0]?.payload as { battleId: string }).battleId).toBe("mine");
	});
});

// ── Pirate Radio Events ──────────────────────────────────────────────

describe("handlePirateRadioEvents", () => {
	function radioEvent(message: string): PirateRadioEnvelope {
		return {
			receivedAt: new Date().toISOString(),
			event: makePirateRadioEvent({ message }),
		};
	}

	async function readSseEvents(res: Response, count: number): Promise<PirateRadioEnvelope[]> {
		const reader = res.body?.getReader();
		if (!reader) throw new Error("Response has no body");
		const decoder = new TextDecoder();
		let buffered = "";
		const events: PirateRadioEnvelope[] = [];
		while (events.length < count) {
			const { value, done } = await reader.read();
			if (done) break;
			buffered += decoder.decode(value, { stream: true });
			let boundary = buffered.indexOf("\n\n");
			while (boundary !== -1) {
				const frame = buffered.slice(0, boundary);
				buffered = buffered.slice(boundary + 2);
				if (frame.startsWith("data: ")) {
					events.push(JSON.parse(frame.slice("data: ".length)));
				}
				boundary = buffered.indexOf("\n\n");
			}
		}
		await reader.cancel();
		return events;
	}

	test("returns 404 for an unknown account", () => {
		const ctx = makeContext({ accounts: [] });
		const res = handlePirateRadioEvents(
			new Request("http://localhost/accounts/nope/pirate-radio/events"),
			{ playerId: "nope" },
			ctx,
		);
		expect(res.status).toBe(404);
	});

	test("sets SSE headers", () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const res = handlePirateRadioEvents(
			new Request("http://localhost/accounts/p1/pirate-radio/events"),
			{ playerId: "p1" },
			ctx,
		);
		expect(res.headers.get("Content-Type")).toBe("text/event-stream");
		expect(res.headers.get("Cache-Control")).toBe("no-cache");
		expect(res.headers.get("Connection")).toBe("keep-alive");
	});

	test("streams the buffered backlog immediately on connect", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		ctx.pirateRadioStore.record("p1", radioEvent("first"));
		ctx.pirateRadioStore.record("p1", radioEvent("second"));

		const res = handlePirateRadioEvents(
			new Request("http://localhost/accounts/p1/pirate-radio/events"),
			{ playerId: "p1" },
			ctx,
		);

		const events = await readSseEvents(res, 2);
		expect(events.map((e) => e.event.message)).toEqual(["first", "second"]);
	});

	test("streams live events recorded after connecting", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = handlePirateRadioEvents(
			new Request("http://localhost/accounts/p1/pirate-radio/events"),
			{ playerId: "p1" },
			ctx,
		);

		ctx.pirateRadioStore.record("p1", radioEvent("live"));
		const events = await readSseEvents(res, 1);
		expect(events[0]?.event.message).toBe("live");
	});

	test("does not deliver another account's transmissions", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = handlePirateRadioEvents(
			new Request("http://localhost/accounts/p1/pirate-radio/events"),
			{ playerId: "p1" },
			ctx,
		);
		ctx.pirateRadioStore.record("p2", radioEvent("theirs"));
		ctx.pirateRadioStore.record("p1", radioEvent("mine"));

		const events = await readSseEvents(res, 1);
		expect(events).toHaveLength(1);
		expect(events[0]?.event.message).toBe("mine");
	});
});

describe("handleObservationEvents", () => {
	function observationEvent(tick: number): ObservationUpdateEnvelope {
		return {
			receivedAt: new Date().toISOString(),
			event: makeObservationUpdateEvent({ tick }),
		};
	}

	async function readSseEvents(res: Response, count: number): Promise<ObservationUpdateEnvelope[]> {
		const reader = res.body?.getReader();
		if (!reader) throw new Error("Response has no body");
		const decoder = new TextDecoder();
		let buffered = "";
		const events: ObservationUpdateEnvelope[] = [];
		while (events.length < count) {
			const { value, done } = await reader.read();
			if (done) break;
			buffered += decoder.decode(value, { stream: true });
			let boundary = buffered.indexOf("\n\n");
			while (boundary !== -1) {
				const frame = buffered.slice(0, boundary);
				buffered = buffered.slice(boundary + 2);
				if (frame.startsWith("data: ")) {
					events.push(JSON.parse(frame.slice("data: ".length)));
				}
				boundary = buffered.indexOf("\n\n");
			}
		}
		await reader.cancel();
		return events;
	}

	test("returns 404 for an unknown account", async () => {
		const ctx = makeContext({ accounts: [] });
		const res = await handleObservationEvents(
			new Request("http://localhost/accounts/nope/observation/events"),
			{ playerId: "nope" },
			ctx,
		);
		expect(res.status).toBe(404);
	});

	test("subscribes the observation watch when opening the stream", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = await handleObservationEvents(
			new Request("http://localhost/accounts/p1/observation/events"),
			{ playerId: "p1" },
			ctx,
		);

		expect(res.status).toBe(200);
		expect(account.observationSubscribed).toBe(true);
		await res.body?.cancel();
	});

	test("passes activeScan=true through to the subscribe call", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = await handleObservationEvents(
			new Request("http://localhost/accounts/p1/observation/events?activeScan=true"),
			{ playerId: "p1" },
			ctx,
		);

		expect(res.status).toBe(200);
		expect(account.observationActiveScan).toBe(true);
		await res.body?.cancel();
	});

	test("returns 409 rather than a stream that can never emit when the subscribe fails", async () => {
		const account = makeAccount("p1", "TestPlayer", {} as GameState);
		account.subscribeObservation = (): Promise<never> => Promise.reject(new Error("not at a POI"));
		const ctx = makeContext({ accounts: [account] });

		const res = await handleObservationEvents(
			new Request("http://localhost/accounts/p1/observation/events"),
			{ playerId: "p1" },
			ctx,
		);

		expect(res.status).toBe(409);
		const body = (await res.json()) as { error: string };
		expect(body.error).toContain("not at a POI");
		expect(ctx.observationSubscriptions.hasSubscribers("p1")).toBe(false);
	});

	test("sets SSE headers", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		const res = await handleObservationEvents(
			new Request("http://localhost/accounts/p1/observation/events"),
			{ playerId: "p1" },
			ctx,
		);
		expect(res.headers.get("Content-Type")).toBe("text/event-stream");
		expect(res.headers.get("Cache-Control")).toBe("no-cache");
		expect(res.headers.get("Connection")).toBe("keep-alive");
		await res.body?.cancel();
	});

	test("streams the buffered backlog immediately on connect", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		ctx.observationEventsStore.record("p1", observationEvent(1));
		ctx.observationEventsStore.record("p1", observationEvent(2));

		const res = await handleObservationEvents(
			new Request("http://localhost/accounts/p1/observation/events"),
			{ playerId: "p1" },
			ctx,
		);

		const events = await readSseEvents(res, 2);
		expect(events.map((e) => e.event.tick)).toEqual([1, 2]);
	});

	test("relays the pirate arrays the merged snapshot drops", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		ctx.observationEventsStore.record("p1", observationEvent(7));

		const res = await handleObservationEvents(
			new Request("http://localhost/accounts/p1/observation/events"),
			{ playerId: "p1" },
			ctx,
		);

		const events = await readSseEvents(res, 1);
		expect(events[0]?.event.pirates_changed).toEqual([
			{
				pirate_id: "pirate_1",
				name: "Raider",
				is_boss: false,
				status: "hostile",
				tier: "raider",
				hull: 100,
				max_hull: 100,
				shield: 50,
				max_shield: 50,
			},
		]);
	});

	test("streams live events recorded after connecting", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = await handleObservationEvents(
			new Request("http://localhost/accounts/p1/observation/events"),
			{ playerId: "p1" },
			ctx,
		);

		ctx.observationEventsStore.record("p1", observationEvent(42));
		const events = await readSseEvents(res, 1);
		expect(events[0]?.event.tick).toBe(42);
	});

	test("does not deliver another account's observations", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = await handleObservationEvents(
			new Request("http://localhost/accounts/p1/observation/events"),
			{ playerId: "p1" },
			ctx,
		);
		ctx.observationEventsStore.record("p2", observationEvent(1));
		ctx.observationEventsStore.record("p1", observationEvent(2));

		const events = await readSseEvents(res, 1);
		expect(events).toHaveLength(1);
		expect(events[0]?.event.tick).toBe(2);
	});

	test("releases the subscriber reference when the stream closes", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = await handleObservationEvents(
			new Request("http://localhost/accounts/p1/observation/events"),
			{ playerId: "p1" },
			ctx,
		);
		expect(ctx.observationSubscriptions.hasSubscribers("p1")).toBe(true);

		await res.body?.cancel();
		expect(ctx.observationSubscriptions.hasSubscribers("p1")).toBe(false);
	});
});

describe("handleMarketEvents", () => {
	function marketEvent(tick: number): MarketUpdateEnvelope {
		return {
			receivedAt: new Date().toISOString(),
			event: {
				base_id: "sol_base",
				tick,
				items: [
					{
						item_id: "iron_ore",
						buy_orders: [{ price_each: 10, quantity: 50 }],
						sell_orders: [],
					},
				],
			} as MarketUpdateEnvelope["event"],
		};
	}

	async function readSseEvents(res: Response, count: number): Promise<MarketUpdateEnvelope[]> {
		const reader = res.body?.getReader();
		if (!reader) throw new Error("Response has no body");
		const decoder = new TextDecoder();
		let buffered = "";
		const events: MarketUpdateEnvelope[] = [];
		while (events.length < count) {
			const { value, done } = await reader.read();
			if (done) break;
			buffered += decoder.decode(value, { stream: true });
			let boundary = buffered.indexOf("\n\n");
			while (boundary !== -1) {
				const frame = buffered.slice(0, boundary);
				buffered = buffered.slice(boundary + 2);
				if (frame.startsWith("data: ")) events.push(JSON.parse(frame.slice("data: ".length)));
				boundary = buffered.indexOf("\n\n");
			}
		}
		await reader.cancel();
		return events;
	}

	const docked = (baseId: string) => ({ location: { docked_at: baseId } }) as unknown as GameState;

	test("returns 404 for an unknown account", async () => {
		const ctx = makeContext({ accounts: [] });
		const res = await handleMarketEvents(
			new Request("http://localhost/accounts/nope/market/events"),
			{ playerId: "nope" },
			ctx,
		);
		expect(res.status).toBe(404);
	});

	test("subscribes to the station market when the account is docked", async () => {
		const account = makeAccount("p1", "TestPlayer", docked("sol_base"));
		const ctx = makeContext({ accounts: [account] });

		const res = await handleMarketEvents(
			new Request("http://localhost/accounts/p1/market/events"),
			{ playerId: "p1" },
			ctx,
		);

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("text/event-stream");
		expect(account.marketSubscribed).toBe(true);
		await res.body?.cancel();
	});

	test("opens the stream for an undocked account without subscribing yet", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });

		const res = await handleMarketEvents(
			new Request("http://localhost/accounts/p1/market/events"),
			{ playerId: "p1" },
			ctx,
		);

		expect(res.status).toBe(200);
		expect(account.marketSubscribed).toBe(false);
		expect(ctx.marketSubscriptions.hasSubscribers("p1")).toBe(true);
		await res.body?.cancel();
	});

	test("returns 409 when the subscribe fails while docked", async () => {
		const account = makeAccount("p1", "TestPlayer", docked("sol_base"));
		account.subscribeMarket = (): Promise<never> => Promise.reject(new Error("no market here"));
		const ctx = makeContext({ accounts: [account] });

		const res = await handleMarketEvents(
			new Request("http://localhost/accounts/p1/market/events"),
			{ playerId: "p1" },
			ctx,
		);

		expect(res.status).toBe(409);
		expect(((await res.json()) as { error: string }).error).toContain("no market here");
		expect(ctx.marketSubscriptions.hasSubscribers("p1")).toBe(false);
	});

	test("streams the backlog, then live events, for this account only", async () => {
		const account = makeAccount("p1", "TestPlayer", docked("sol_base"));
		const ctx = makeContext({ accounts: [account] });
		ctx.marketEventsStore.record("p1", JSON.stringify(marketEvent(1)));

		const res = await handleMarketEvents(
			new Request("http://localhost/accounts/p1/market/events"),
			{ playerId: "p1" },
			ctx,
		);
		ctx.marketEventsStore.record("p2", JSON.stringify(marketEvent(99)));
		ctx.marketEventsStore.record("p1", JSON.stringify(marketEvent(2)));

		const events = await readSseEvents(res, 2);
		expect(events.map((e) => e.event.tick)).toEqual([1, 2]);
		expect(events[0]?.event.items[0]?.buy_orders[0]).toEqual({ price_each: 10, quantity: 50 });
	});

	test("releases the subscriber when the stream closes", async () => {
		const account = makeAccount("p1", "TestPlayer", docked("sol_base"));
		const ctx = makeContext({ accounts: [account] });

		const res = await handleMarketEvents(
			new Request("http://localhost/accounts/p1/market/events"),
			{ playerId: "p1" },
			ctx,
		);
		await res.body?.cancel();

		expect(ctx.marketSubscriptions.hasSubscribers("p1")).toBe(false);
	});
});

describe("handleBattleFeedEvents", () => {
	test("answers 409 when no account can subscribe", async () => {
		const res = await handleBattleFeedEvents(
			new Request("http://localhost/battles/events"),
			{},
			makeContext({ accounts: [] }),
		);
		expect(res.status).toBe(409);
		expect(((await res.json()) as { error: string }).error).toContain("no account is connected");
	});
});

describe("hazard mode", () => {
	async function contextWithStore() {
		const dir = await mkdtemp(join(tmpdir(), "hazard-"));
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		ctx.hazardModeStore = await HazardModeStore.load(dir);
		return { ctx, dir };
	}

	const patch = (body: unknown) =>
		new Request("http://localhost/accounts/p1/hazard-mode", {
			method: "PATCH",
			body: JSON.stringify(body),
			headers: { "Content-Type": "application/json" },
		});

	test("GET reports the default, retreat", async () => {
		const { ctx, dir } = await contextWithStore();
		const res = await handleGetHazardMode(
			new Request("http://localhost/accounts/p1/hazard-mode"),
			{ playerId: "p1" },
			ctx,
		);
		expect(await res.json()).toEqual({ playerId: "p1", mode: "retreat" });
		await rm(dir, { recursive: true, force: true });
	});

	test("PATCH sets tolerate with a hull floor, and GET reads it back", async () => {
		const { ctx, dir } = await contextWithStore();
		const info = spyOn(console, "info").mockImplementation(() => {});
		const set = await handleSetHazardMode(
			patch({ mode: "tolerate", minHullPct: 40 }),
			{ playerId: "p1" },
			ctx,
		);
		info.mockRestore();
		expect(set.status).toBe(200);

		const res = await handleGetHazardMode(
			new Request("http://localhost/accounts/p1/hazard-mode"),
			{ playerId: "p1" },
			ctx,
		);
		expect(await res.json()).toEqual({ playerId: "p1", mode: "tolerate", minHullPct: 40 });
		await rm(dir, { recursive: true, force: true });
	});

	test("PATCH rejects tolerate without a threshold", async () => {
		const { ctx, dir } = await contextWithStore();
		const res = await handleSetHazardMode(patch({ mode: "tolerate" }), { playerId: "p1" }, ctx);
		expect(res.status).toBe(400);
		await rm(dir, { recursive: true, force: true });
	});

	test("404 for an unknown account", async () => {
		const ctx = makeContext({ accounts: [] });
		const res = await handleGetHazardMode(
			new Request("http://localhost/accounts/x/hazard-mode"),
			{ playerId: "x" },
			ctx,
		);
		expect(res.status).toBe(404);
	});
});

describe("handleStartLoop refuses while something else owns the ship", () => {
	const startMining = () =>
		new Request("http://localhost/accounts/p1/loop", {
			method: "POST",
			body: JSON.stringify({
				type: "mining",
				options: {
					miningSystemId: "sol",
					beltPoiId: "sol_belt",
					sellSystemId: "sol",
					sellStationPoiId: "sol_station",
					sellBaseId: "sol_base",
				},
			}),
			headers: { "Content-Type": "application/json" },
		});

	test("a hazard retreat in progress blocks a loop restart with 409", async () => {
		// The retreat registers as the account's executing goal. A caller
		// relaunching the loop straight after would send the ship back in.
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		ctx.executingGoals.set("p1", {
			goalType: "hazard-retreat",
			startedAt: "",
			controller: new AbortController(),
			progress: { goalType: "hazard-retreat", completedSteps: [], remainingSteps: [] },
			promise: new Promise(() => {}),
		});

		const res = await handleStartLoop(startMining(), { playerId: "p1" }, ctx);

		expect(res.status).toBe(409);
		expect(((await res.json()) as { error: string }).error).toContain("hazard-retreat");
	});

	test("a fleet claim blocks a loop start with 409", async () => {
		const account = makeAccount("p1");
		const ctx = makeContext({ accounts: [account] });
		ctx.claimedAccounts.add("p1");

		const res = await handleStartLoop(startMining(), { playerId: "p1" }, ctx);

		expect(res.status).toBe(409);
	});
});

describe("lifecycle endpoints", () => {
	test("health reports the lifecycle phase and pid", async () => {
		const ctx = makeContext({ accounts: [] });
		const res = handleHealth(new Request("http://localhost/health"), {}, ctx);
		const body = (await res.json()) as { lifecycle: { phase: string; pid: number } };
		expect(body.lifecycle.phase).toBe("starting");
		expect(body.lifecycle.pid).toBe(process.pid);
	});

	test("a restart notice is recorded and returned", async () => {
		const ctx = makeContext({ accounts: [] });
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		const res = await handleRestartNotice(
			new Request("http://localhost/lifecycle/restart-notice", {
				method: "POST",
				body: JSON.stringify({ inSeconds: 90, reason: "deploying routes" }),
			}),
			{},
			ctx,
		);
		warn.mockRestore();
		expect(res.status).toBe(200);
		expect(ctx.lifecycle.status().restartPending?.reason).toBe("deploying routes");
	});

	test("a restart notice needs a reason", async () => {
		const ctx = makeContext({ accounts: [] });
		const res = await handleRestartNotice(
			new Request("http://localhost/lifecycle/restart-notice", {
				method: "POST",
				body: JSON.stringify({ inSeconds: 90 }),
			}),
			{},
			ctx,
		);
		expect(res.status).toBe(400);
	});

	test("a handover request is refused unless this setpoint is active", async () => {
		const ctx = makeContext({ accounts: [] });
		const res = handleHandoverRequest(
			new Request("http://localhost/lifecycle/handover", { method: "POST" }),
			{},
			ctx,
		);
		expect(res.status).toBe(409);
	});

	test("an active setpoint accepts a handover and reports its pid", async () => {
		const ctx = makeContext({ accounts: [] });
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		ctx.lifecycle.enterActive(0);
		ctx.lifecycle.onHandoverRequested(() => {});
		const res = handleHandoverRequest(
			new Request("http://localhost/lifecycle/handover", { method: "POST" }),
			{},
			ctx,
		);
		warn.mockRestore();
		expect(res.status).toBe(202);
		expect(((await res.json()) as { pid: number }).pid).toBe(process.pid);
		expect(ctx.lifecycle.phase).toBe("draining");
	});
});

describe("async fleet submissions claim their leader", () => {
	/** A Request whose body arrives late, the way a real socket delivers one. */
	function slowBodyRequest(url: string, payload: unknown): Request {
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				setTimeout(() => {
					controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
					controller.close();
				}, 20);
			},
		});
		return new Request(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: stream,
			// @ts-expect-error duplex is required for a streaming body and is not in the DOM types
			duplex: "half",
		});
	}

	test("two concurrent fleet-move submissions do not both start a job", async () => {
		// Without a synchronous claim, the body read is a window in which both
		// requests pass leaderBusyResponse() and two navigate chains interleave
		// on one ship. The integration harness cannot show this — Bun serialises
		// handlers on one keep-alive connection — so it is asserted here.
		const account = new FakeLibManagedAccount({ playerId: "p1", username: "Leader" });
		const ctx = makeContext({ accounts: [account] });

		const body = { systemId: "sol", poiId: "sol_station", maxWaitMs: 1 };
		const [a, b] = await Promise.all([
			handleFleetMoveAsync(
				slowBodyRequest("http://x/accounts/p1/fleet/move/async", body),
				{ playerId: "p1" },
				ctx,
			),
			handleFleetMoveAsync(
				slowBodyRequest("http://x/accounts/p1/fleet/move/async", body),
				{ playerId: "p1" },
				ctx,
			),
		]);

		const statuses = [a.status, b.status].sort();
		expect(statuses).toEqual([202, 409]);
	});

	test("the claim is released so a later submission still works", async () => {
		const account = new FakeLibManagedAccount({ playerId: "p1", username: "Leader" });
		const ctx = makeContext({ accounts: [account] });

		const res = await handleEnsureFleetAsync(
			slowBodyRequest("http://x/accounts/p1/fleet/async", { members: [] }),
			{ playerId: "p1" },
			ctx,
		);
		expect(res.status).toBe(202);
		// The durable record is the job, not the transient claim.
		expect(ctx.claimedAccounts.has("p1")).toBe(false);
	});
});

// ── Request bodies, batches and the battle log ───────────────────────

describe("options in the wrong shape", () => {
	test("goal options sent as a string are refused, not dropped", async () => {
		for (const handler of [handleExecuteGoal, handleExecuteGoalAsync]) {
			const account = makeAccount("p1", "Al");
			const ctx = makeContext({ accounts: [account] });
			const res = await handler(
				post({ type: "sell-or-deposit-cargo", options: '{"depositTarget":"faction"}' }),
				{ playerId: "p1" },
				ctx,
			);
			expect(res.status).toBe(400);
			expect(ctx.claimedAccounts.size).toBe(0);
			expect(account.calls).toEqual([]);
		}
	});

	test("raw params sent as a string are refused, not dropped", async () => {
		const account = makeAccount("p1", "Al");
		const res = await handleRawAction(
			post({ toolGroup: "spacemolt", action: "travel", params: "belt" }),
			{ playerId: "p1" },
			makeContext({ accounts: [account] }),
		);
		expect(res.status).toBe(400);
		expect(account.calls).toEqual([]);
	});

	test("listPrices given as a JSON string is saved and patched as an object", async () => {
		const account = makeAccount("p1", "Al");
		const ctx = makeContext({ accounts: [account] });
		await handleStartLoop(
			post({ type: "mining", options: { ...MINING_OPTIONS, listPrices: '{"iron":50}' } }),
			{ playerId: "p1" },
			ctx,
		);
		expect((ctx.loopManager.saveLoopConfig as ReturnType<typeof mock>).mock.calls[0]?.[2]).toEqual({
			...MINING_OPTIONS,
			listPrices: { iron: 50 },
		});

		const running = makeContext({
			accounts: [account],
			loopStatus: { type: "mining", startedAt: "", running: true, options: {} },
		});
		await handlePatchLoop(post({ listPrices: '{"iron":60}' }), { playerId: "p1" }, running);
		expect(running.loopManager.patchLoopOptions).toHaveBeenCalledWith("p1", {
			listPrices: { iron: 60 },
		});
	});
});

describe("runBatchGoal", () => {
	const docked = (id: string, name: string): FakeLibManagedAccount =>
		makeAccount(id, name, {
			location: { system_id: "sol", poi_id: "s", docked_at: "base" },
		} as GameState);

	test("frees each ship as it finishes, not when the slowest one does", async () => {
		const quick = docked("p1", "Al");
		const slow = docked("p2", "Bo");
		let finish = (): void => {};
		const blocked = new Promise<void>((resolve) => {
			finish = resolve;
		});
		markStateFresh(slow, 0);
		slow.refresh = async () => {
			await blocked;
			return slow.state;
		};
		const ctx = makeContext({ accounts: [quick, slow] });
		const batch = runBatchGoal(ctx, ["p1", "p2"], "ensure-undocked", {});
		await settle();
		expect([...ctx.claimedAccounts]).toEqual(["p2"]);
		finish();
		const result = await batch;
		expect(result.summary.total).toBe(2);
		expect(ctx.claimedAccounts.size).toBe(0);
	});

	test("one ship named twice reports its one run", async () => {
		const account = docked("p1", "Al");
		const ctx = makeContext({ accounts: [account] });
		const result = await runBatchGoal(ctx, ["p1", "al"], "ensure-undocked", {});
		expect(Object.keys(result.accounts)).toEqual(["p1"]);
		expect(result.accounts["p1"]?.success).toBe(true);
	});
});

describe("battle log stream", () => {
	test("sends every page of a finished battle before ending", async () => {
		const account = new FakeLibManagedAccount({
			playerId: "p1",
			username: "Al",
			handlers: {
				log: (p) => {
					const { tick_start, limit } = p as { tick_start: number; limit: number };
					const from = Math.max(1, tick_start);
					const ticks = Array.from({ length: 450 }, (_, i) => i + 1).filter(
						(t) => t >= from && t < from + limit,
					);
					return {
						result: "",
						structuredContent: {
							entries: ticks.map((tick) => ({ tick })),
							status: "completed",
							has_more: from + limit <= 450,
						},
					};
				},
			},
		});
		const res = handleBattleLogEvents(
			new Request("http://localhost/?battleId=b1"),
			{ playerId: "p1" },
			makeContext({ accounts: [account] }),
		);
		const text = await res.text();
		expect(text.match(/"type":"tick"/g)).toHaveLength(450);
		expect(text).toContain("battle_completed");
	});
});
