import { afterEach, describe, expect, test } from "bun:test";
import type { BattleFeedEvent } from "@setpoint/protocol";
import { SetpointClient } from "../src/client.js";
import { SetpointHttpError } from "../src/errors.js";

describe("SetpointClient.battleEvents()", () => {
	const originalFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	test("GETs /battles/events and yields each event parsed", async () => {
		let requestedUrl: string | undefined;
		const sent: BattleFeedEvent[] = [
			{ type: "snapshot", receivedAt: "2026-12-31T00:00:00.000Z", battles: [] },
			{ type: "update", receivedAt: "2026-12-31T00:00:10.000Z", tick: 5, updates: [] },
		];
		globalThis.fetch = ((url: string | URL | Request) => {
			requestedUrl = url.toString();
			const body = `: open\n\n${sent.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("")}`;
			return Promise.resolve(new Response(body));
		}) as typeof fetch;

		const received: BattleFeedEvent[] = [];
		for await (const event of new SetpointClient().battleEvents()) received.push(event);

		expect(requestedUrl).toBe("http://127.0.0.1:7580/battles/events");
		expect(received).toEqual(sent);
	});

	test("throws SetpointHttpError when no account can subscribe", async () => {
		globalThis.fetch = (() =>
			Promise.resolve(
				new Response(JSON.stringify({ error: "no account is connected" }), { status: 409 }),
			)) as unknown as typeof fetch;

		await expect(new SetpointClient().battleEvents().next()).rejects.toThrow(SetpointHttpError);
	});
});
