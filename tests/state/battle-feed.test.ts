import { type Mock, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { BattleFeedEvent, BattleFeedUpdateEvent } from "@setpoint/protocol";
import type { BattleFeedEntry } from "@spacemolt/lib";
import { BattleFeed } from "../../src/state/battle-feed.js";
import { FakeLibManagedAccount } from "../dispatcher/lib-fakes.js";

const CHECK_MS = 5;
const checks = (n: number): Promise<void> =>
	new Promise((resolve) => setTimeout(resolve, CHECK_MS * n + CHECK_MS / 2));

const battle = (id: string): BattleFeedEntry => ({ battle_id: id }) as BattleFeedEntry;
const update = (id: string): BattleFeedUpdateEvent => ({
	tick: 7,
	updates: [{ event: "started", battle: battle(id) }],
});

function pilot(name: string, inProgress: string[] = []): FakeLibManagedAccount {
	const account = new FakeLibManagedAccount({ playerId: name, username: name });
	account.battlesInProgress = inProgress.map(battle);
	return account;
}

/** A readable digest of what a stream received. */
const digest = (events: BattleFeedEvent[]): string[] =>
	events.map((e) =>
		e.type === "snapshot"
			? `snapshot:${e.battles.map((b) => b.battle_id).join(",")}`
			: `update:${e.updates.map((u) => u.battle.battle_id).join(",")}`,
	);

describe("BattleFeed", () => {
	let warn: Mock<typeof console.warn>;
	const detach: Array<() => void> = [];

	beforeEach(() => {
		warn = spyOn(console, "warn").mockImplementation(() => {});
	});
	afterEach(() => {
		for (const stop of detach.splice(0)) stop();
		warn.mockRestore();
	});

	async function open(feed: BattleFeed): Promise<BattleFeedEvent[]> {
		const events: BattleFeedEvent[] = [];
		await feed.ready();
		detach.push(feed.listen((event) => events.push(event)));
		return events;
	}

	test("subscribes one account for the whole fleet, however many streams open", async () => {
		const fleet = [pilot("a"), pilot("b")];
		const feed = new BattleFeed(() => fleet, CHECK_MS);

		await Promise.all([open(feed), open(feed)]);
		await open(feed);

		expect(fleet.map((a) => a.battleSubscribeCalls)).toEqual([1, 0]);
	});

	test("sends the battles in progress first, then each update from the carrier only", async () => {
		const [a, b] = [pilot("a", ["b1"]), pilot("b")];
		const feed = new BattleFeed(() => [a, b], CHECK_MS);
		const events = await open(feed);

		feed.handleUpdate(a, update("b2"));
		feed.handleUpdate(b, update("ignored"));

		expect(digest(events)).toEqual(["snapshot:b1", "update:b2"]);
		expect(events[1]).toMatchObject({ type: "update", tick: 7 });
	});

	test("one failing listener does not stop delivery to another", async () => {
		const a = pilot("a");
		const feed = new BattleFeed(() => [a], CHECK_MS);
		await feed.ready();
		let calls = 0;
		detach.push(
			feed.listen(() => {
				if (calls++ > 0) throw new Error("stream gone");
			}),
		);
		const events = await open(feed);

		feed.handleUpdate(a, update("b1"));

		expect(digest(events)).toEqual(["snapshot:", "update:b1"]);
	});

	test("tries another account when one is refused, and skips one that is offline", async () => {
		const [offline, refused, good] = [pilot("a"), pilot("b"), pilot("c")];
		offline.authenticated = false;
		refused.battleSubscribeError = new Error("no");
		const feed = new BattleFeed(() => [offline, refused, good], CHECK_MS);

		await feed.ready();

		expect(offline.battleSubscribeCalls).toBe(0);
		expect(good.battlesSubscribed).toBe(true);
	});

	test("ready() rejects when nothing can subscribe, and works on a later try", async () => {
		const fleet: FakeLibManagedAccount[] = [];
		const feed = new BattleFeed(() => fleet, CHECK_MS);
		await expect(feed.ready()).rejects.toThrow("no account is connected");

		const a = pilot("a");
		a.battleSubscribeError = new Error("refused by the game");
		fleet.push(a);
		await expect(feed.ready()).rejects.toThrow("refused by the game");

		a.battleSubscribeError = null;
		await feed.ready();
		expect(a.battlesSubscribed).toBe(true);
	});

	test("sends a new snapshot after the carrier reconnects", async () => {
		const [a, b] = [pilot("a", ["b1"]), pilot("b")];
		const feed = new BattleFeed(() => [a, b], CHECK_MS);
		const events = await open(feed);

		a.battlesInProgress = [];
		feed.handleReconnected(b);
		feed.handleReconnected(a);

		expect(digest(events)).toEqual(["snapshot:b1", "snapshot:"]);
	});

	test("subscribes again when the lib could not restore the feed on reconnect", async () => {
		const a = pilot("a", ["b1"]);
		const feed = new BattleFeed(() => [a], CHECK_MS);
		const events = await open(feed);

		a.battlesSubscribed = false;
		feed.handleReconnected(a);
		await feed.ready();

		expect(a.battleSubscribeCalls).toBe(2);
		expect(digest(events)).toEqual(["snapshot:b1", "snapshot:b1"]);
	});

	test("moves to another account when the carrier is removed", async () => {
		const [a, b] = [pilot("a", ["b1"]), pilot("b", ["b2"])];
		let fleet = [a, b];
		const feed = new BattleFeed(() => fleet, CHECK_MS);
		const events = await open(feed);

		fleet = [b];
		await checks(2);
		feed.handleUpdate(b, update("b3"));

		expect(digest(events)).toEqual(["snapshot:b1", "snapshot:b2", "update:b3"]);
	});

	test("gives a reconnecting carrier one interval, then replaces it and ends its feed", async () => {
		const [a, b] = [pilot("a"), pilot("b")];
		const feed = new BattleFeed(() => [a, b], 100);
		await open(feed);

		a.authenticated = false;
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(b.battleSubscribeCalls).toBe(0);

		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(b.battlesSubscribed).toBe(true);
		expect(a.battlesSubscribed).toBe(false);
	});

	test("keeps trying while the whole fleet is down, logging it once", async () => {
		const a = pilot("a");
		const feed = new BattleFeed(() => [a], CHECK_MS);
		const events = await open(feed);

		a.authenticated = false;
		await checks(6);
		expect(warn).toHaveBeenCalledTimes(1);

		a.battlesSubscribed = false;
		a.authenticated = true;
		await checks(2);
		expect(a.battlesSubscribed).toBe(true);
		expect(digest(events)).toEqual(["snapshot:", "snapshot:"]);
	});

	test("stops checking once the last stream closes, leaving the subscription", async () => {
		const [a, b] = [pilot("a"), pilot("b")];
		let fleet = [a, b];
		const feed = new BattleFeed(() => fleet, CHECK_MS);
		await open(feed);
		for (const stop of detach.splice(0)) stop();
		expect(a.battlesSubscribed).toBe(true);

		fleet = [b];
		await checks(3);
		expect(b.battleSubscribeCalls).toBe(0);
	});
});
