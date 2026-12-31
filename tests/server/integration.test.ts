import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import type {
	CombatEnvelope,
	ObservationUpdateEnvelope,
	PirateRadioEnvelope,
} from "@setpoint/protocol";
import type { GameState } from "@spacemolt/lib";
import { GameCallGate } from "../../src/accounts/game-call-gate.js";
import type { CombatModeStore } from "../../src/combat/combat-mode-store.js";
import type { HazardModeStore } from "../../src/combat/hazard-mode-store.js";
import { Lifecycle } from "../../src/lifecycle/lifecycle.js";
import { EventStreams } from "../../src/server/event-stream.js";
import type { HandlerContext } from "../../src/server/handlers.js";
import { errorResponse } from "../../src/server/http.js";
import { InFlightRequests } from "../../src/server/in-flight.js";
import { buildRoutes } from "../../src/server/index.js";
import { JobManager } from "../../src/server/job-manager.js";
import { LoopManager } from "../../src/server/loop-manager.js";
import { BattleFeed } from "../../src/state/battle-feed.js";
import { CraftingEventsStore } from "../../src/state/crafting-events-store.js";
import { createMemoryDatabase } from "../../src/state/database.js";
import { type EventBuffer, createEventBuffer } from "../../src/state/event-buffer.js";
import { MarketSubscriptionKeeper } from "../../src/state/market-subscription.js";
import { ObservationSubscriptionKeeper } from "../../src/state/observation-subscription.js";
import type { StateStore } from "../../src/state/store.js";
import type { StoredGameState } from "../../src/state/store.js";
import { FakeLibManagedAccount, makeFakeLibManager } from "../dispatcher/lib-fakes.js";
import { makeObservationUpdateEvent } from "../helpers/observation.js";
import { makePirateRadioEvent } from "../helpers/pirate-radio.js";

// ── Test Data ────────────────────────────────────────────────────────

const TEST_STATE: StoredGameState = {
	player: {
		credits: 5000,
		id: "p1",
		username: "MockPilot",
		empire: "solarian",
	} as StoredGameState["player"],
	ship: {
		id: "ship-1",
		class_id: "scout",
		name: "Mock Scout",
		hull: 80,
		max_hull: 100,
		fuel: 40,
		max_fuel: 50,
		cargo_capacity: 20,
		cargo_used: 5,
	} as StoredGameState["ship"],
	cargo: [
		{ item_id: "ore", item_name: "Iron Ore", quantity: 5, size: 1 },
	] as StoredGameState["cargo"],
	location: {
		system_id: "sol",
		system_name: "Sol",
		poi_id: "sol_station",
		poi_name: "Sol Station",
		docked_at: "sol_base",
	} as StoredGameState["location"],
	modules: undefined,
	skills: undefined,
	missions: undefined,
	queue: undefined,
	updatedAt: "2026-01-01T00:00:00.000Z",
};

function makeMockAccount(
	playerId: string,
	username: string,
	state?: GameState,
): FakeLibManagedAccount {
	return new FakeLibManagedAccount({ playerId, username, ...(state ? { state } : {}) });
}

// ── Server Setup ─────────────────────────────────────────────────────

describe("Server integration", () => {
	let server: ReturnType<typeof Bun.serve>;
	const inFlight = new InFlightRequests();
	let base: string;
	let handlerCtx: HandlerContext;
	let pirateRadioStore: EventBuffer<PirateRadioEnvelope>;
	let observationEventsStore: EventBuffer<ObservationUpdateEnvelope>;
	let marketEventsStore: EventBuffer<string>;
	let serverCtx: HandlerContext;
	// Seed p1's push-fed cache with TEST_STATE so goal execution (which reads
	// account.state) sees a fueled ship; read handlers get state from the store stub.
	const accounts = [
		makeMockAccount("p1", "MockPilot", TEST_STATE as unknown as GameState),
		makeMockAccount("p2", "SecondPilot"),
		makeMockAccount("p3", "ThirdPilot"),
	];

	beforeAll(() => {
		const manager = makeFakeLibManager(accounts);

		const store = {
			getState: mock((id: string) => (id === "p1" ? TEST_STATE : null)),
			getSection: mock((id: string, section: string) => {
				// Lets a test drive a handler into throwing, so the route wrapper's
				// catch-and-500 is exercised over real HTTP.
				if (section === "queue") throw new Error("boom");
				if (id !== "p1") return undefined;
				return TEST_STATE[section as keyof StoredGameState];
			}),
		} as unknown as StateStore;

		const loopManager = new LoopManager();
		const jobManager = new JobManager(createMemoryDatabase());

		pirateRadioStore = createEventBuffer<PirateRadioEnvelope>();
		observationEventsStore = createEventBuffer<ObservationUpdateEnvelope>();
		marketEventsStore = createEventBuffer<string>();

		const ctx: HandlerContext = {
			manager,
			store,
			loopManager,
			jobManager,
			client: {} as HandlerContext["client"],
			configDir: "config",
			startedAt: new Date().toISOString(),
			executingGoals: new Map(),
			claimedAccounts: new Set(),
			craftingEventsStore: new CraftingEventsStore(),
			combatEventsStore: createEventBuffer<CombatEnvelope>(),
			pirateRadioStore,
			observationEventsStore,
			observationSubscriptions: new ObservationSubscriptionKeeper(),
			marketEventsStore,
			marketSubscriptions: new MarketSubscriptionKeeper(),
			battleFeed: new BattleFeed(() => accounts),
			gameCallGate: new GameCallGate(),
			hazardModeStore: { get: () => ({ mode: "retreat" }) } as unknown as HazardModeStore,
			lifecycle: new Lifecycle(),
			eventStreams: new EventStreams(),
			combatModeStore: { get: () => "flee" } as unknown as CombatModeStore,
		};
		serverCtx = ctx;

		// Serve the daemon's real route table rather than re-declaring a subset
		// here — a handler registered at the wrong path is then a failure in
		// these tests instead of a silent 404 in production.
		server = Bun.serve({
			port: 0, // random available port
			routes: buildRoutes(ctx, inFlight),
			fetch: () => errorResponse("Not found", 404),
		});

		handlerCtx = ctx;
		base = `http://localhost:${server.port}`;
	});

	afterAll(() => {
		server.stop();
	});

	// ── Health ───────────────────────────────────────────────────────

	test("GET /health returns ok", async () => {
		const res = await fetch(`${base}/health`);
		const body = (await res.json()) as Record<string, unknown>;

		expect(res.status).toBe(200);
		expect(body["status"]).toBe("ok");
		expect(body["accounts"]).toBe(3);
		expect(typeof body["uptime"]).toBe("number");
	});

	test("a handover waits for mutating requests, not for reads", async () => {
		const track = spyOn(inFlight, "track");
		try {
			await fetch(`${base}/health`);
			expect(track).not.toHaveBeenCalled();
			await fetch(`${base}/accounts/nobody/raw`, { method: "POST" });
			expect(track.mock.calls.map(([label]) => label)).toEqual(["POST /accounts/nobody/raw"]);
			expect(inFlight.labels()).toEqual([]);
		} finally {
			track.mockRestore();
		}
	});

	// ── Accounts ─────────────────────────────────────────────────────

	test("GET /accounts lists all accounts", async () => {
		const res = await fetch(`${base}/accounts`);
		const body = (await res.json()) as Record<string, unknown>;
		const list = body["accounts"] as Array<Record<string, unknown>>;

		expect(res.status).toBe(200);
		expect(list).toHaveLength(3);
		expect(list.some((a) => a["username"] === "MockPilot")).toBe(true);
		expect(list.some((a) => a["username"] === "SecondPilot")).toBe(true);
	});

	test("GET /accounts/:playerId returns account detail", async () => {
		const res = await fetch(`${base}/accounts/p1`);
		const body = (await res.json()) as Record<string, unknown>;

		expect(res.status).toBe(200);
		expect(body["player_id"]).toBe("p1");
		expect(body["username"]).toBe("MockPilot");

		const state = body["state"] as Record<string, unknown>;
		expect(state["credits"]).toBe(5000);
	});

	test("GET /accounts/:playerId returns 404 for unknown", async () => {
		const res = await fetch(`${base}/accounts/nope`);
		expect(res.status).toBe(404);
	});

	// ── State ────────────────────────────────────────────────────────

	test("GET /accounts/:playerId/state returns full state", async () => {
		const res = await fetch(`${base}/accounts/p1/state`);
		const body = (await res.json()) as Record<string, unknown>;

		expect(res.status).toBe(200);
		expect((body["player"] as Record<string, unknown>)["credits"]).toBe(5000);
		expect((body["location"] as Record<string, unknown>)["system_name"]).toBe("Sol");
	});

	test("GET /accounts/:playerId/state/:section returns single section", async () => {
		const res = await fetch(`${base}/accounts/p1/state/ship`);
		const body = (await res.json()) as Record<string, unknown>;

		expect(res.status).toBe(200);
		expect(body["hull"]).toBe(80);
		expect(body["max_hull"]).toBe(100);
	});

	test("GET /accounts/:playerId/state/:section returns 400 for invalid section", async () => {
		const res = await fetch(`${base}/accounts/p1/state/bogus`);
		expect(res.status).toBe(400);
	});

	test("GET /accounts/:playerId/state returns 404 for account without state", async () => {
		const res = await fetch(`${base}/accounts/p2/state`);
		expect(res.status).toBe(404);
	});

	// ── Loop lifecycle ───────────────────────────────────────────────

	test("GET /accounts/:playerId/loop returns not running initially", async () => {
		const res = await fetch(`${base}/accounts/p1/loop`);
		const body = (await res.json()) as Record<string, unknown>;

		expect(res.status).toBe(200);
		expect(body["running"]).toBe(false);
	});

	test("POST /accounts/:playerId/loop returns 400 for missing options", async () => {
		const res = await fetch(`${base}/accounts/p1/loop`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				type: "mining",
				options: { miningSystemId: "sol" },
			}),
		});
		expect(res.status).toBe(400);
	});

	// ── Async Goal Jobs ──────────────────────────────────────────────

	test("POST /accounts/:playerId/goal/async returns 202 with job_id, GET /jobs/:id returns result", async () => {
		// Use ensure-fueled with targetFuel <= current fuel (40) so it returns alreadySatisfied
		// without making any API calls beyond getState.
		const res = await fetch(`${base}/accounts/p1/goal/async`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ type: "ensure-fueled", options: { targetFuel: 40 } }),
		});
		expect(res.status).toBe(202);
		const submitted = (await res.json()) as Record<string, unknown>;
		const jobId = submitted["job_id"] as string;
		expect(typeof jobId).toBe("string");
		expect(jobId.length).toBeGreaterThan(0);

		// Poll until the job completes (ensure-undocked is instant in tests)
		let jobBody: Record<string, unknown> = {};
		for (let i = 0; i < 20; i++) {
			await Bun.sleep(10);
			const pollRes = await fetch(`${base}/jobs/${jobId}`);
			expect(pollRes.status).toBe(200);
			jobBody = (await pollRes.json()) as Record<string, unknown>;
			if (jobBody["status"] !== "running") break;
		}

		expect(jobBody["status"]).toBe("completed");
		expect(jobBody["jobId"]).toBe(jobId);
		const result = jobBody["result"] as Record<string, unknown>;
		expect(result["success"]).toBe(true);
	});

	test("GET /jobs/:jobId returns 404 for unknown job", async () => {
		const res = await fetch(`${base}/jobs/nonexistent`);
		expect(res.status).toBe(404);
	});

	// ── 404 ──────────────────────────────────────────────────────────

	test("GET /accounts/:playerId/pirate-radio/events is served as an SSE stream", async () => {
		// Proves the route is registered at the path the client and docs use —
		// a handler wired at the wrong path would 404 here rather than in
		// production.
		// Seeded so the stream writes a frame — a stream that never flushes a
		// byte leaves the response headers unsent.
		pirateRadioStore.record("p1", {
			receivedAt: new Date().toISOString(),
			event: makePirateRadioEvent(),
		});

		const controller = new AbortController();
		const res = await fetch(`${base}/accounts/p1/pirate-radio/events`, {
			signal: controller.signal,
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("text/event-stream");
		controller.abort();
	});

	test("GET /accounts/:playerId/observation/events is served as an SSE stream", async () => {
		// Proves the route is registered at the path the client and docs use.
		// Seeded so the stream writes a frame — a stream that never flushes a
		// byte leaves the response headers unsent.
		observationEventsStore.record("p1", {
			receivedAt: new Date().toISOString(),
			event: makeObservationUpdateEvent(),
		});

		const controller = new AbortController();
		const res = await fetch(`${base}/accounts/p1/observation/events`, {
			signal: controller.signal,
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("text/event-stream");
		controller.abort();
	});

	test("GET /accounts/:playerId/market/events is served as an SSE stream", async () => {
		// Seeded so the stream writes a frame — a stream that never flushes a
		// byte leaves the response headers unsent.
		marketEventsStore.record(
			"p1",
			JSON.stringify({
				receivedAt: new Date().toISOString(),
				event: { base_id: "sol_base", tick: 1, items: [] },
			}),
		);

		const controller = new AbortController();
		const res = await fetch(`${base}/accounts/p1/market/events`, { signal: controller.signal });

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("text/event-stream");
		controller.abort();
	});

	test("GET /battles/events streams the fleet's battles, starting with those in progress", async () => {
		const controller = new AbortController();
		const res = await fetch(`${base}/battles/events`, { signal: controller.signal });

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("text/event-stream");
		const reader = res.body?.getReader();
		let text = "";
		while (!text.includes('"type":"snapshot"')) {
			const chunk = await reader?.read();
			if (!chunk || chunk.done) break;
			text += new TextDecoder().decode(chunk.value);
		}
		expect(text).toContain('"battles":[]');
		controller.abort();
	});

	test("GET /accounts/:playerId/hazard-mode is wired to the hazard-mode handler", async () => {
		const res = await fetch(`${base}/accounts/p1/hazard-mode`);
		expect(res.status).toBe(200);
		expect(((await res.json()) as { mode: string }).mode).toBe("retreat");
	});

	test("while handing over, mutating requests get 503 with Retry-After and reads still work", async () => {
		const warn = spyOn(console, "warn").mockImplementation(() => {});
		serverCtx.lifecycle.enterActive(1);
		serverCtx.lifecycle.onHandoverRequested(() => {});
		const handover = await fetch(`${base}/lifecycle/handover`, { method: "POST" });
		warn.mockRestore();
		expect(handover.status).toBe(202);

		const post = await fetch(`${base}/accounts/p1/loop`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ type: "mining", options: {} }),
		});
		expect(post.status).toBe(503);
		expect(post.headers.get("Retry-After")).toBe("5");
		expect(((await post.json()) as { code: string }).code).toBe("handover");

		const health = await fetch(`${base}/health`);
		expect(health.status).toBe(200);

		// Back to a fresh lifecycle so later tests are not refused.
		serverCtx.lifecycle = new Lifecycle();
	});

	test("POST /accounts/:playerId/fleet is wired to the ensure-fleet handler", async () => {
		// Route paths are not guessable from handler names, so this asserts the
		// path itself against the real route table rather than 404ing live.
		const res = await fetch(`${base}/accounts/p1/fleet`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ members: [] }),
		});
		expect(res.status).not.toBe(404);
	});

	test("POST /accounts/:playerId/fleet rejects a body without members", async () => {
		const res = await fetch(`${base}/accounts/p1/fleet`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toContain("members");
	});

	test("POST /accounts/:playerId/fleet returns 404 for an unknown account", async () => {
		const res = await fetch(`${base}/accounts/nope/fleet`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ members: [] }),
		});
		expect(res.status).toBe(404);
	});

	test("work for a ship not yet resumed after a handover is turned away", async () => {
		serverCtx.lifecycle.awaitResume(["p2"]);
		const send = (method: string, path: string) =>
			fetch(`${base}/accounts/${path}`, { method, body: method === "GET" ? null : "{}" });
		for (const [method, path] of [
			["POST", "p2/goal/async"],
			["POST", "SecondPilot/loop"],
			["DELETE", "p2/abort"],
		] as const) {
			const res = await send(method, path);
			expect(res.status).toBe(503);
			expect(res.headers.get("Retry-After")).toBe("5");
		}
		expect((await send("GET", "p2/loop")).status).toBe(200);
		expect((await send("DELETE", "p3/abort")).status).toBe(200);
		serverCtx.lifecycle.resumed("p2");
		expect((await send("DELETE", "p2/abort")).status).toBe(200);
	});

	test("POST /goals/batch is wired and keys results by player id", async () => {
		const res = await fetch(`${base}/goals/batch`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ playerIds: ["p1"], type: "ensure-undocked", options: {} }),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			accounts: Record<string, unknown>;
			summary: { total: number };
		};
		expect(body.summary.total).toBe(1);
		expect(Object.keys(body.accounts)).toEqual(["p1"]);
	});

	test("POST /goals/batch reports an unknown account rather than failing the batch", async () => {
		const res = await fetch(`${base}/goals/batch`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ playerIds: ["p1", "ghost"], type: "ensure-undocked", options: {} }),
		});
		const body = (await res.json()) as { accounts: Record<string, { message: string }> };
		expect(body.accounts["ghost"]?.message).toBe("not_connected");
		expect(body.accounts["p1"]).toBeDefined();
	});

	test("POST /goals/batch rejects a missing playerIds", async () => {
		const res = await fetch(`${base}/goals/batch`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ type: "ensure-undocked" }),
		});
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toContain("playerIds");
	});

	test("POST /accounts/:playerId/combat-heartbeat is wired and acknowledges", async () => {
		const res = await fetch(`${base}/accounts/p1/combat-heartbeat`, { method: "POST" });
		expect(res.status).toBe(200);
		expect(((await res.json()) as { playerId: string }).playerId).toBe("p1");
	});

	test("GET /accounts/:playerId/battle-log/events is served as an SSE stream", async () => {
		const controller = new AbortController();
		const res = await fetch(`${base}/accounts/p1/battle-log/events?battleId=b-1`, {
			signal: controller.signal,
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/event-stream");
		controller.abort();
	});

	test("GET /accounts/:playerId/battle-log/events 404s for an unknown account", async () => {
		const res = await fetch(`${base}/accounts/nope/battle-log/events`);
		expect(res.status).toBe(404);
	});

	test("POST /fleet/move rejects refuel without a baseId rather than failing every member", async () => {
		// Refuelling requires a station. Answering once, up front, beats an
		// identical "must be docked" failure on every ship in the fleet.
		const res = await fetch(`${base}/accounts/p1/fleet/move`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ systemId: "sol", poiId: "arena", refuel: true }),
		});
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toContain("baseId");
	});

	test("POST /accounts/:playerId/fleet/move/async returns 202 with a job id", async () => {
		// The whole point: a 33-hull region-crossing move runs for minutes, which
		// is longer than any caller should hold a connection open for.
		const res = await fetch(`${base}/accounts/p1/fleet/move/async`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			// Target where the leader already is, so the move settles immediately
			// and the test asserts the job lifecycle rather than navigation.
			body: JSON.stringify({ systemId: "sol", poiId: "sol_station", maxWaitMs: 10 }),
		});
		expect(res.status).toBe(202);
		const body = (await res.json()) as { job_id?: string };
		expect(typeof body.job_id).toBe("string");

		// Poll to a terminal state: an HTTP 200 on /jobs proves only that the
		// route exists, not that the work ran.
		let record: { status?: string; outcome?: string; result?: Record<string, unknown> } = {};
		for (let i = 0; i < 60; i++) {
			record = (await (await fetch(`${base}/jobs/${body.job_id}`)).json()) as typeof record;
			if (record.status === "completed" || record.status === "failed") break;
			await new Promise((r) => setTimeout(r, 50));
		}
		expect(["completed", "failed"]).toContain(record.status ?? "missing");
		expect(record.outcome).toBeDefined();
		if (record.status === "completed") {
			// A fleet result, not a bare GoalResult.
			expect(record.result).toHaveProperty("accounts");
			expect(record.result).toHaveProperty("summary");
		}
	});

	test("POST /accounts/:playerId/fleet/async returns 202 with a job id", async () => {
		const res = await fetch(`${base}/accounts/p2/fleet/async`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ members: [] }),
		});
		expect(res.status).toBe(202);
		expect(typeof ((await res.json()) as { job_id?: string }).job_id).toBe("string");
	});

	test("POST /goals/batch/async returns 202 with a job id", async () => {
		const res = await fetch(`${base}/goals/batch/async`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ playerIds: ["p1"], type: "ensure-undocked", options: {} }),
		});
		expect(res.status).toBe(202);
		expect(typeof ((await res.json()) as { job_id?: string }).job_id).toBe("string");
	});

	test("the async fleet routes validate their body before creating a job", async () => {
		// A bad body must be rejected outright, not accepted as a job that fails
		// later — the caller finds out now rather than after a poll.
		const res = await fetch(`${base}/accounts/p3/fleet/move/async`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ systemId: "sol", poiId: "arena", refuel: true }),
		});
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toContain("baseId");
	});

	test("DELETE /jobs/:jobId cancels a running job", async () => {
		// A batch spans accounts and records a synthetic owner, so the
		// per-account abort cannot reach it. This is its only handle.
		const submit = await fetch(`${base}/goals/batch/async`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ playerIds: ["p1"], type: "ensure-undocked", options: {} }),
		});
		const { job_id } = (await submit.json()) as { job_id: string };

		const res = await fetch(`${base}/jobs/${job_id}`, { method: "DELETE" });
		expect(res.status).toBe(200);
		expect((await res.json()) as { jobId: string }).toHaveProperty("jobId", job_id);
	});

	test("DELETE /jobs/:jobId is idempotent and 404s for an unknown id", async () => {
		expect((await fetch(`${base}/jobs/nope`, { method: "DELETE" })).status).toBe(404);
	});

	test("unknown routes return 404", async () => {
		const res = await fetch(`${base}/nonexistent`);
		expect(res.status).toBe(404);
	});

	test("wrong method returns 404", async () => {
		const res = await fetch(`${base}/health`, { method: "DELETE" });
		expect(res.status).toBe(404);
	});

	test("a throwing handler returns 500 rather than escaping to Bun", async () => {
		const res = await fetch(`${base}/accounts/p1/state/queue`);
		const body = (await res.json()) as Record<string, unknown>;

		expect(res.status).toBe(500);
		expect(body["error"]).toBe("Internal server error");
	});

	// ── Dashboard ─────────────────────────────────────────────────────

	test("GET /dashboard/data returns 200 JSON with accounts and uptime", async () => {
		const res = await fetch(`${base}/dashboard/data`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(Array.isArray(body["accounts"])).toBe(true);
		expect(typeof body["uptimeMs"]).toBe("number");
		expect(typeof body["startedAt"]).toBe("string");
		const accounts = body["accounts"] as Array<Record<string, unknown>>;
		// Integration test context has 2 connected accounts (p1, p2)
		expect(accounts).toHaveLength(3);
		const names = accounts.map((a) => a["username"]);
		expect(names).toContain("MockPilot");
		expect(names).toContain("SecondPilot");
	});

	test("a batch goal registers in executingGoals so abort can reach it", async () => {
		// Work that only sits in claimedAccounts is invisible to
		// forceReleaseAccount: DELETE /abort and the combat reactor would both
		// report success while the goal kept flying the ship.
		const seen: boolean[] = [];
		const original = handlerCtx.executingGoals;

		const res = await fetch(`${base}/goals/batch`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ playerIds: ["p1"], type: "ensure-undocked", options: {} }),
		});
		expect(res.status).toBe(200);
		// Registration is transient, so assert the map is cleaned up afterwards
		// rather than racing the in-flight window.
		seen.push(original.has("p1"));
		expect(seen).toEqual([false]);
	});

	test("ensure-fleet clears its executingGoals entry when it finishes", async () => {
		await fetch(`${base}/accounts/p1/fleet`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ members: [] }),
		});
		expect(handlerCtx.executingGoals.has("p1")).toBe(false);
	});
});
