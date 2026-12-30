import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { connectAccounts, resumeConnectedAccounts, resumeLoopConfig } from "../../src/index.js";
import { JobManager } from "../../src/server/job-manager.js";
import { LoopManager } from "../../src/server/loop-manager.js";
import { createMemoryDatabase } from "../../src/state/database.js";
import type { StateStore } from "../../src/state/store.js";
import { FakeLibManagedAccount, makeFakeLibManager } from "../dispatcher/lib-fakes.js";

const tempDir = join(import.meta.dir, "..", "..", "test-config-temp");

describe("loop-persistence", () => {
	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	test("saveLoopConfig creates file with correct content", async () => {
		const manager = new LoopManager();
		const options = { miningSystemId: "sol", beltPoiId: "belt_1" };

		await manager.saveLoopConfig("player-abc", "mining", options, tempDir);

		const filePath = join(tempDir, "loops", "player-abc.json");
		const raw = await readFile(filePath, "utf-8");
		const parsed = JSON.parse(raw) as Record<string, unknown>;

		expect(parsed["type"]).toBe("mining");
		expect(parsed["options"]).toEqual(options);
	});

	test("deleteLoopConfig removes file", async () => {
		const manager = new LoopManager();
		await manager.saveLoopConfig("player-abc", "mining", {}, tempDir);

		const filePath = join(tempDir, "loops", "player-abc.json");
		// Confirm it exists first
		const raw = await readFile(filePath, "utf-8");
		expect(raw.length).toBeGreaterThan(0);

		await manager.deleteLoopConfig("player-abc", tempDir);

		let threw = false;
		try {
			await readFile(filePath, "utf-8");
		} catch {
			threw = true;
		}
		expect(threw).toBe(true);
	});

	test("deleteLoopConfig does not throw if file missing", async () => {
		const manager = new LoopManager();
		// No file saved — should not throw
		await expect(manager.deleteLoopConfig("no-such-player", tempDir)).resolves.toBeUndefined();
	});

	test("loadLoopConfigs reads all saved configs", async () => {
		const manager = new LoopManager();

		const options1 = { miningSystemId: "sol", beltPoiId: "belt_1" };
		const options2 = {
			systemId: "alpha",
			stationPoiId: "alpha_station",
			baseId: "alpha_base",
			recipeId: "iron_bar",
		};

		await manager.saveLoopConfig("player-1", "mining", options1, tempDir);
		await manager.saveLoopConfig("player-2", "crafting", options2, tempDir);

		const configs = await LoopManager.loadLoopConfigs(tempDir);

		expect(configs.length).toBe(2);

		const mining = configs.find((c) => c.playerId === "player-1");
		expect(mining).toBeDefined();
		expect(mining?.type).toBe("mining");
		expect(mining?.options).toEqual(options1);

		const crafting = configs.find((c) => c.playerId === "player-2");
		expect(crafting).toBeDefined();
		expect(crafting?.type).toBe("crafting");
		expect(crafting?.options).toEqual(options2);
	});

	test("loadLoopConfigs returns empty array when no loops directory", async () => {
		// tempDir doesn't exist yet — no loops subdir either
		const configs = await LoopManager.loadLoopConfigs(tempDir);
		expect(configs).toEqual([]);
	});

	test("loadLoopConfigs skips non-json files", async () => {
		const loopsDir = join(tempDir, "loops");
		await mkdir(loopsDir, { recursive: true });

		// Write a valid config and a non-json file
		await writeFile(
			join(loopsDir, "player-1.json"),
			JSON.stringify({ type: "mining", options: {} }),
			"utf-8",
		);
		await writeFile(join(loopsDir, "README.txt"), "not json", "utf-8");

		const configs = await LoopManager.loadLoopConfigs(tempDir);

		expect(configs.length).toBe(1);
		expect(configs[0]?.playerId).toBe("player-1");
	});

	test("loadLoopConfigs skips invalid json", async () => {
		const loopsDir = join(tempDir, "loops");
		await mkdir(loopsDir, { recursive: true });

		await writeFile(join(loopsDir, "bad-player.json"), "{ not valid json }", "utf-8");
		await writeFile(
			join(loopsDir, "good-player.json"),
			JSON.stringify({ type: "hauling", options: { source: "sol" } }),
			"utf-8",
		);

		const configs = await LoopManager.loadLoopConfigs(tempDir);

		expect(configs.length).toBe(1);
		expect(configs[0]?.playerId).toBe("good-player");
		expect(configs[0]?.type).toBe("hauling");
	});

	test("resumeLoopConfig resumes a persisted roaming-salvage config on restart", async () => {
		const options = {
			homeSystemId: "sol",
			homeStationPoiId: "sol_station",
			homeBaseId: "sol_base",
		};
		const loopManager = new LoopManager();
		await loopManager.saveLoopConfig("player-roamer", "roaming-salvage", options, tempDir);

		const account = new FakeLibManagedAccount({ playerId: "player-roamer", username: "Roamer" });
		const libManager = makeFakeLibManager([account]);
		const calls: Array<{ playerId: string; options: unknown }> = [];
		// Shadow the real start method so resume doesn't kick off an actual loop.
		loopManager.startRoamingSalvageLoop = ((playerId: string, opts: unknown) => {
			calls.push({ playerId, options: opts });
			return { running: true } as ReturnType<LoopManager["startRoamingSalvageLoop"]>;
		}) as LoopManager["startRoamingSalvageLoop"];

		const [config] = await LoopManager.loadLoopConfigs(tempDir);
		if (!config) throw new Error("expected a loaded config");
		resumeLoopConfig(loopManager, libManager, config);

		expect(calls.length).toBe(1);
		expect(calls[0]?.playerId).toBe("player-roamer");
		expect(calls[0]?.options).toEqual(options);
	});

	test("resumeLoopConfig logs and skips when the loop type is unknown", async () => {
		const loopManager = new LoopManager();
		const libManager = makeFakeLibManager([
			new FakeLibManagedAccount({ playerId: "player-x", username: "X" }),
		]);

		expect(() =>
			resumeLoopConfig(loopManager, libManager, {
				playerId: "player-x",
				type: "not-a-real-loop-type",
				options: {},
			}),
		).not.toThrow();
	});

	test("resumeLoopConfig logs and does not throw when the account is no longer connected", async () => {
		const loopManager = new LoopManager();
		const libManager = makeFakeLibManager([]);

		expect(() =>
			resumeLoopConfig(loopManager, libManager, {
				playerId: "player-gone",
				type: "roaming-salvage",
				options: {},
			}),
		).not.toThrow();
	});

	describe("connectAccounts", () => {
		test("resumes a persisted loop for its account as soon as it connects, without waiting for the rest of the fleet", async () => {
			const options = {
				homeSystemId: "sol",
				homeStationPoiId: "sol_station",
				homeBaseId: "sol_base",
			};
			const loopManager = new LoopManager();
			loopManager.setConfigDir(tempDir);
			await loopManager.saveLoopConfig("player-roamer", "roaming-salvage", options, tempDir);
			const calls: Array<{ playerId: string; options: unknown }> = [];
			loopManager.startRoamingSalvageLoop = ((playerId: string, opts: unknown) => {
				calls.push({ playerId, options: opts });
				return { running: true } as ReturnType<LoopManager["startRoamingSalvageLoop"]>;
			}) as LoopManager["startRoamingSalvageLoop"];

			const account = new FakeLibManagedAccount({ playerId: "player-roamer", username: "Roamer" });
			const manager = makeFakeLibManager([account]);
			const store = { getState: mock(() => null) } as unknown as StateStore;

			await connectAccounts(
				manager,
				store,
				{ loopManager, jobManager: new JobManager(createMemoryDatabase()) },
				tempDir,
			);

			expect(calls.length).toBe(1);
			expect(calls[0]?.playerId).toBe("player-roamer");
		});

		test("retries the fleet connect with backoff while the game is unavailable", async () => {
			const account = new FakeLibManagedAccount({ playerId: "player-a", username: "Alpha" });
			const manager = makeFakeLibManager([account]);
			const realConnect = manager.connect.bind(manager);
			let attempts = 0;
			manager.connect = (onAccountReady) => {
				attempts++;
				if (attempts < 4) {
					return Promise.reject(new Error("503 Service Unavailable: SpaceMolt is restarting"));
				}
				return realConnect(onAccountReady);
			};
			const sleeps: number[] = [];

			const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
			await connectAccounts(
				manager,
				{ getState: mock(() => null) } as unknown as StateStore,
				{ loopManager: new LoopManager(), jobManager: new JobManager(createMemoryDatabase()) },
				tempDir,
				{
					initialDelayMs: 1000,
					maxDelayMs: 3000,
					sleep: (ms) => {
						sleeps.push(ms);
						return Promise.resolve();
					},
				},
			);
			warnSpy.mockRestore();

			expect(attempts).toBe(4);
			// Doubles each time, held at the cap.
			expect(sleeps).toEqual([1000, 2000, 3000]);
		});

		test("does not retry a connect that failed after accounts had already connected", async () => {
			// Re-running the fleet connect over live sessions would fight them.
			const account = new FakeLibManagedAccount({ playerId: "player-a", username: "Alpha" });
			const manager = makeFakeLibManager([account]);
			let attempts = 0;
			manager.connect = (onAccountReady) => {
				attempts++;
				onAccountReady?.(account);
				return Promise.reject(new Error("partway failure"));
			};

			await expect(
				connectAccounts(
					manager,
					{ getState: mock(() => null) } as unknown as StateStore,
					{ loopManager: new LoopManager(), jobManager: new JobManager(createMemoryDatabase()) },
					tempDir,
					{ sleep: () => Promise.resolve() },
				),
			).rejects.toThrow("partway failure");
			expect(attempts).toBe(1);
		});

		test("standby connects without resuming; the cutover resumes every account at once", async () => {
			// The incumbent is still running these loops during standby; resuming
			// them early would put two drivers on every ship.
			const options = {
				homeSystemId: "sol",
				homeStationPoiId: "sol_station",
				homeBaseId: "sol_base",
			};
			const loopManager = new LoopManager();
			loopManager.setConfigDir(tempDir);
			await loopManager.saveLoopConfig("player-roamer", "roaming-salvage", options, tempDir);
			const started: string[] = [];
			loopManager.startRoamingSalvageLoop = ((playerId: string) => {
				started.push(playerId);
				return { running: true } as ReturnType<LoopManager["startRoamingSalvageLoop"]>;
			}) as LoopManager["startRoamingSalvageLoop"];

			const account = new FakeLibManagedAccount({ playerId: "player-roamer", username: "Roamer" });
			const manager = makeFakeLibManager([account]);
			const store = { getState: mock(() => null) } as unknown as StateStore;
			const server = { loopManager, jobManager: new JobManager(createMemoryDatabase()) };

			await connectAccounts(manager, store, undefined, tempDir);
			expect(started).toEqual([]);

			await resumeConnectedAccounts(manager, store, server, tempDir);
			expect(started).toEqual(["player-roamer"]);
		});

		test("a job resumed after a restart stops when it is aborted", async () => {
			let releaseUndock = (): void => {};
			const account = new FakeLibManagedAccount({
				playerId: "player-a",
				username: "Alpha",
				state: { location: { system_id: "sol", poi_id: "a", docked_at: "base" } } as never,
				handlers: {
					undock: () =>
						new Promise((resolve) => {
							releaseUndock = () => resolve({ command: "undock", tick: 0, delta: {} });
						}),
				},
			});
			const manager = makeFakeLibManager([account]);
			const store = { getState: mock(() => null) } as unknown as StateStore;
			const db = createMemoryDatabase();
			const { jobId } = new JobManager(db).create("player-a", "prepare-at-station", {
				systemId: "sol",
				poiId: "b",
				baseId: "base-b",
			});
			const jobManager = new JobManager(db); // the next daemon

			await resumeConnectedAccounts(
				manager,
				store,
				{ loopManager: new LoopManager(), jobManager },
				tempDir,
			);
			await new Promise((resolve) => setTimeout(resolve, 5));
			const sent = account.calls.length;
			expect(sent).toBeGreaterThan(0);

			expect(jobManager.abort(jobId)).toBe(true);
			releaseUndock();
			await new Promise((resolve) => setTimeout(resolve, 5));
			expect(account.calls).toHaveLength(sent);
			expect(jobManager.get(jobId)?.outcome).toBe("aborted");
		});

		test("goes on without an account the game keeps refusing", async () => {
			const account = new FakeLibManagedAccount({ playerId: "player-a", username: "Alpha" });
			const manager = makeFakeLibManager([account]);
			manager.connect = (onAccountReady) => {
				onAccountReady?.(account);
				return new Promise(() => {}); // one more account, retried for hours
			};
			const ready: string[] = [];
			const warnSpy = spyOn(console, "warn").mockImplementation(() => {});
			await new Promise<void>((resolve) => {
				void connectAccounts(
					manager,
					{ getState: mock(() => null) } as unknown as StateStore,
					undefined,
					tempDir,
					{ stallMs: 5, onStalled: resolve, onAccountReady: (a) => ready.push(a.id ?? "") },
				);
			});
			warnSpy.mockRestore();
			expect(ready).toEqual(["Alpha"]);
		});

		test("does not throw when a connected account has no player_id yet", async () => {
			const loopManager = new LoopManager();
			const ghost = new FakeLibManagedAccount({ username: "Ghost" }); // no playerId
			const manager = makeFakeLibManager([ghost]);
			const store = { getState: mock(() => null) } as unknown as StateStore;

			await expect(
				connectAccounts(
					manager,
					store,
					{ loopManager, jobManager: new JobManager(createMemoryDatabase()) },
					tempDir,
				),
			).resolves.toBeUndefined();
		});
	});
});
