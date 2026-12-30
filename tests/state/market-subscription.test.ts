import { describe, expect, test } from "bun:test";
import { MarketSubscriptionKeeper } from "../../src/state/market-subscription.js";

/**
 * Minimal double for the slice of the lib's account surface the keeper reads.
 * Like the lib, a watched station has a cached book, and undocking drops every
 * watch, remote ones included.
 */
class FakeMarketAccount {
	readonly watched = new Set<string>();
	readonly state: { location: { docked_at: string | null } } = { location: { docked_at: null } };
	calls = 0;
	error: Error | null = null;

	get marketSubscribed(): boolean {
		return this.watched.size > 0;
	}

	market(baseId: string): unknown {
		return this.watched.has(baseId) ? { base_id: baseId } : undefined;
	}

	subscribeMarket(): Promise<unknown> {
		this.calls++;
		if (this.error) return Promise.reject(this.error);
		if (this.state.location.docked_at) this.watched.add(this.state.location.docked_at);
		return Promise.resolve(undefined);
	}

	/** A watch on another charted station, as `subscribe_market base_id=…` opens. */
	watchRemote(baseId: string): void {
		this.watched.add(baseId);
	}

	dock(baseId: string): void {
		this.state.location.docked_at = baseId;
	}

	/** Undocking voids every watch server-side; the lib mirrors that. */
	undock(): void {
		this.state.location.docked_at = null;
		this.watched.clear();
	}
}

describe("MarketSubscriptionKeeper", () => {
	test("subscribes immediately when the account is docked", async () => {
		const account = new FakeMarketAccount();
		account.dock("sol_base");
		const keeper = new MarketSubscriptionKeeper();

		await keeper.acquire("p1", account);

		expect(account.calls).toBe(1);
		expect(account.marketSubscribed).toBe(true);
	});

	test("holds an undocked subscriber and subscribes at the next dock", async () => {
		const account = new FakeMarketAccount();
		const keeper = new MarketSubscriptionKeeper();

		await keeper.acquire("p1", account);
		expect(account.calls).toBe(0);
		expect(keeper.hasSubscribers("p1")).toBe(true);

		account.dock("sol_base");
		keeper.resubscribeIfDropped("p1", account);
		await Promise.resolve();

		expect(account.calls).toBe(1);
		expect(account.marketSubscribed).toBe(true);
	});

	test("re-subscribes at each new station after an undock", async () => {
		const account = new FakeMarketAccount();
		account.dock("sol_base");
		const keeper = new MarketSubscriptionKeeper();
		await keeper.acquire("p1", account);

		account.undock();
		keeper.resubscribeIfDropped("p1", account);
		await Promise.resolve();
		// In flight there is no station to watch.
		expect(account.calls).toBe(1);

		account.dock("vega_base");
		keeper.resubscribeIfDropped("p1", account);
		await Promise.resolve();
		expect(account.calls).toBe(2);
	});

	test("does not re-subscribe when a subscription is already live", async () => {
		const account = new FakeMarketAccount();
		account.dock("sol_base");
		account.watchRemote("sol_base");
		const keeper = new MarketSubscriptionKeeper();

		await keeper.acquire("p1", account);
		keeper.resubscribeIfDropped("p1", account);

		expect(account.calls).toBe(0);
	});

	test("subscribes to the docked station when only another station is watched", async () => {
		const account = new FakeMarketAccount();
		account.dock("sol_base");
		account.watchRemote("vega_base");
		const keeper = new MarketSubscriptionKeeper();

		await keeper.acquire("p1", account);

		expect(account.calls).toBe(1);
		expect(account.market("sol_base")).toBeDefined();
	});

	test("a failed subscribe while docked propagates and leaves no holder", async () => {
		const account = new FakeMarketAccount();
		account.dock("sol_base");
		account.error = new Error("market unavailable");
		const keeper = new MarketSubscriptionKeeper();

		await expect(keeper.acquire("p1", account)).rejects.toThrow("market unavailable");
		expect(keeper.hasSubscribers("p1")).toBe(false);
	});

	test("stops following docks once the last subscriber releases", async () => {
		const account = new FakeMarketAccount();
		const keeper = new MarketSubscriptionKeeper();
		const release = await keeper.acquire("p1", account);

		release();
		account.dock("sol_base");
		keeper.resubscribeIfDropped("p1", account);
		await Promise.resolve();

		expect(account.calls).toBe(0);
	});

	test("a re-subscribe failure is swallowed and retried at the next location change", async () => {
		const account = new FakeMarketAccount();
		const keeper = new MarketSubscriptionKeeper();
		await keeper.acquire("p1", account);

		account.dock("sol_base");
		account.error = new Error("transient");
		keeper.resubscribeIfDropped("p1", account);
		await Promise.resolve();
		await Promise.resolve();
		expect(keeper.hasSubscribers("p1")).toBe(true);

		account.error = null;
		keeper.resubscribeIfDropped("p1", account);
		await Promise.resolve();
		expect(account.marketSubscribed).toBe(true);
	});
});

test("a ship that docks elsewhere while a subscribe is pending is subscribed there too", async () => {
	const account = new FakeMarketAccount();
	let finish = (): void => {};
	const original = account.subscribeMarket.bind(account);
	account.subscribeMarket = async () => {
		account.subscribeMarket = original;
		await new Promise<void>((resolve) => {
			finish = resolve;
		});
	};
	const keeper = new MarketSubscriptionKeeper();
	account.dock("a");
	const acquired = keeper.acquire("p1", account);
	account.undock();
	account.dock("b");
	keeper.resubscribeIfDropped("p1", account);
	finish();
	await acquired;
	await new Promise((resolve) => setTimeout(resolve, 1));
	expect(account.market("b")).toBeDefined();
});
