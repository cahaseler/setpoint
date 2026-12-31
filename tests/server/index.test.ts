import { describe, expect, test } from "bun:test";
import { EventStreams } from "../../src/server/event-stream.js";
import { InFlightRequests } from "../../src/server/in-flight.js";
import {
	isUnboundedRequest,
	resolveBindHost,
	stopGracefully,
	stopServerWithGracePeriod,
} from "../../src/server/index.js";

describe("resolveBindHost", () => {
	test("defaults to loopback when SM_HOST is unset", () => {
		expect(resolveBindHost({})).toBe("127.0.0.1");
	});

	test("honors SM_HOST when set", () => {
		expect(resolveBindHost({ SM_HOST: "0.0.0.0" })).toBe("0.0.0.0");
	});
});

describe("isUnboundedRequest", () => {
	test("POST .../goal is unbounded", () => {
		expect(isUnboundedRequest(new Request("http://x/accounts/p1/goal", { method: "POST" }))).toBe(
			true,
		);
	});

	test("POST .../raw is unbounded (e.g. a multi-tick craft batch)", () => {
		expect(isUnboundedRequest(new Request("http://x/accounts/p1/raw", { method: "POST" }))).toBe(
			true,
		);
	});

	test("POST /accounts/register is unbounded", () => {
		expect(isUnboundedRequest(new Request("http://x/accounts/register", { method: "POST" }))).toBe(
			true,
		);
	});

	test("DELETE /accounts/:playerId (remove) is unbounded", () => {
		expect(isUnboundedRequest(new Request("http://x/accounts/p1", { method: "DELETE" }))).toBe(
			true,
		);
	});

	test("DELETE .../abort is unbounded", () => {
		expect(
			isUnboundedRequest(new Request("http://x/accounts/p1/abort", { method: "DELETE" })),
		).toBe(true);
	});

	test("POST .../goal/async is NOT unbounded (returns immediately, 202)", () => {
		expect(
			isUnboundedRequest(new Request("http://x/accounts/p1/goal/async", { method: "POST" })),
		).toBe(false);
	});

	test("GET .../crafting/events is unbounded (long-lived SSE stream)", () => {
		expect(
			isUnboundedRequest(new Request("http://x/accounts/p1/crafting/events", { method: "GET" })),
		).toBe(true);
	});

	test("GET /battles/events is unbounded (long-lived SSE stream)", () => {
		expect(isUnboundedRequest(new Request("http://x/battles/events"))).toBe(true);
	});

	test("GET .../combat/events is unbounded (long-lived SSE stream)", () => {
		expect(
			isUnboundedRequest(new Request("http://x/accounts/p1/combat/events", { method: "GET" })),
		).toBe(true);
	});

	test("other GET requests are not unbounded", () => {
		expect(isUnboundedRequest(new Request("http://x/accounts/p1/raw", { method: "GET" }))).toBe(
			false,
		);
	});

	test("POST /accounts (add) is not unbounded — connects in the background, returns 202 immediately", () => {
		expect(isUnboundedRequest(new Request("http://x/accounts", { method: "POST" }))).toBe(false);
	});

	test("POST .../loop (start) is unbounded — waits for a replaced loop to actually stop", () => {
		expect(isUnboundedRequest(new Request("http://x/accounts/p1/loop", { method: "POST" }))).toBe(
			true,
		);
	});
});

describe("stopServerWithGracePeriod", () => {
	test("resolves promptly when there are no in-flight connections", async () => {
		const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
		const start = performance.now();
		await stopServerWithGracePeriod(server, 5_000);
		expect(performance.now() - start).toBeLessThan(1_000);
	});

	test("stops waiting once the grace period elapses with a connection still open", async () => {
		// Simulates a long-lived SSE stream (GET .../crafting/events) that never
		// closes on its own — server.stop()'s default graceful drain would
		// otherwise hang forever waiting for it.
		const server = Bun.serve({
			port: 0,
			fetch: () =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode("data: hello\n\n"));
						},
					}),
				),
		});
		const base = `http://localhost:${server.port}`;
		const res = await fetch(base);
		void res.body?.getReader().read(); // keep the connection open without ever finishing it

		const start = performance.now();
		await stopServerWithGracePeriod(server, 200);
		const elapsed = performance.now() - start;
		expect(elapsed).toBeGreaterThanOrEqual(190);
		expect(elapsed).toBeLessThan(2_000);
	});
});

describe("stopGracefully", () => {
	test("does not hang forever if loopManager.stopAll() never resolves (e.g. a loop mid-transit)", async () => {
		// Regression: abortLoop() only flips the abort signal — a loop mid-mutation
		// (an awaited travel/jump doesn't resolve until arrival) won't actually
		// return until that mutation settles, which can take minutes. Both phases
		// must be independently bounded, or the HTTP grace period never even runs.
		const hangingLoopManager = { stopAll: () => new Promise<void>(() => {}) };
		const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });

		const start = performance.now();
		await stopGracefully(hangingLoopManager, server, 200);
		const elapsed = performance.now() - start;
		expect(elapsed).toBeGreaterThanOrEqual(190);
		expect(elapsed).toBeLessThan(2_000); // well under 2x the grace period
	});

	test("resolves promptly when loops and connections both settle quickly", async () => {
		const loopManager = { stopAll: () => Promise.resolve() };
		const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });

		const start = performance.now();
		await stopGracefully(loopManager, server, 5_000);
		expect(performance.now() - start).toBeLessThan(1_000);
	});

	/** A server with one mutating request in flight that lasts `ms`. */
	const serveBusy = async (ms: number) => {
		const inFlight = new InFlightRequests();
		const server = Bun.serve({
			port: 0,
			fetch: (req) =>
				req.method === "GET"
					? new Response("read")
					: inFlight.track("POST /raw", async () => {
							await Bun.sleep(ms);
							return new Response("done");
						}),
		});
		const url = `http://127.0.0.1:${server.port}`;
		const answer = fetch(url, { method: "POST" }).then(
			(res) => res.text(),
			() => "dropped",
		);
		while (inFlight.labels().length === 0) await Bun.sleep(1);
		return { inFlight, server, url, answer };
	};
	const noLoops = { stopAll: () => Promise.resolve() };

	test("a handover answers reads until the requests in flight are done", async () => {
		const { inFlight, server, url, answer } = await serveBusy(300);
		const stopped = stopGracefully(noLoops, server, 5_000, inFlight);
		await Bun.sleep(100);
		expect(await (await fetch(url)).text()).toBe("read");
		expect(await answer).toBe("done");
		await stopped;
		await expect(fetch(url)).rejects.toThrow();
	});

	test("a handover closes the port only briefly when a request outlasts the grace period", async () => {
		const { inFlight, server, url } = await serveBusy(3_000);
		const start = performance.now();
		const stopped = stopGracefully(noLoops, server, 400, inFlight);
		await Bun.sleep(300);
		expect(await (await fetch(url)).text()).toBe("read");
		await stopped;
		const elapsed = performance.now() - start;
		expect(elapsed).toBeGreaterThanOrEqual(390);
		expect(elapsed).toBeLessThan(1_500);
	});
});

describe("isUnboundedRequest — fleet and batch routes", () => {
	const post = (path: string) =>
		isUnboundedRequest(new Request(`http://x${path}`, { method: "POST" }));

	test("fleet reconcile, fleet move and batch goals are unbounded", () => {
		// Each blocks on real game work: fleet-move waits the full location
		// budget PER member, and a batch runs one goal across dozens of accounts.
		// Bun's 255s idle timeout would drop the caller mid-operation.
		expect(post("/accounts/p1/fleet")).toBe(true);
		expect(post("/accounts/p1/fleet/move")).toBe(true);
		expect(post("/goals/batch")).toBe(true);
	});

	test("the battle-log stream is unbounded", () => {
		expect(
			isUnboundedRequest(new Request("http://x/accounts/p1/battle-log/events", { method: "GET" })),
		).toBe(true);
	});

	test("ordinary reads stay bounded", () => {
		expect(isUnboundedRequest(new Request("http://x/accounts/p1", { method: "GET" }))).toBe(false);
		expect(post("/accounts/p1/combat-heartbeat")).toBe(false);
	});
});

describe("EventStreams", () => {
	test("opens at once, keeps a quiet stream alive, and cleans up once when closed", async () => {
		const streams = new EventStreams(5);
		let cleanups = 0;
		const res = streams.respond((sink) => {
			sink.send('{"n":1}');
			return () => {
				cleanups++;
			};
		});
		setTimeout(() => streams.closeAll(), 30);
		const text = await res.text();
		expect(text.startsWith(': open\n\ndata: {"n":1}\n\n')).toBe(true);
		expect(text).toContain(": keepalive\n\n");
		streams.closeAll();
		expect(cleanups).toBe(1);
	});

	test("open streams don't hold up a server that is stopping", async () => {
		const streams = new EventStreams();
		const server = Bun.serve({ port: 0, fetch: () => streams.respond(() => () => {}) });
		const res = await fetch(`http://localhost:${server.port}`);
		void res.text();
		streams.closeAll();
		const start = performance.now();
		await stopServerWithGracePeriod(server, 5_000);
		expect(performance.now() - start).toBeLessThan(1_000);
	});
});
