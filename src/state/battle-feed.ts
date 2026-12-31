/**
 * The game's battle feed, relayed to every `GET /battles/events` stream.
 *
 * One subscription covers every pilot on the website account, the members and
 * stations of their factions, and all their drones, wherever they are. So unlike
 * the observation and market streams this one belongs to the daemon rather than
 * to an account: a single connected account (the carrier) holds the
 * subscription, and which one it is makes no difference to what arrives.
 *
 * The lib restores the subscription when the carrier reconnects, but a battle
 * that ended in between never gets an `ended` update. Every stream is therefore
 * sent a fresh snapshot after a reconnect or a change of carrier: a battle
 * missing from it is over.
 *
 * The subscription is opened with the first stream and left in place after the
 * last one closes, like the observation and market ones.
 */

import type { BattleFeedEvent, BattleFeedUpdateEvent } from "@setpoint/protocol";
import type { LibManagedAccount } from "../accounts/lib-types.js";
import { errorMessage } from "../util/errors.js";
import { createLogger } from "../util/logger.js";

const log = createLogger("battle-feed");

/** The account surface the feed needs. */
export type BattleFeedCarrier = Pick<
	LibManagedAccount,
	| "id"
	| "authenticated"
	| "battles"
	| "battlesSubscribed"
	| "subscribeBattles"
	| "unsubscribeBattles"
>;

/**
 * How often an open feed checks that its carrier still holds the subscription.
 * This reads local state only; it sends nothing to the game while all is well.
 */
const CHECK_INTERVAL_MS = 30_000;

/** How many accounts to try before reporting that the feed can't be opened. */
const MAX_CANDIDATES = 3;

type Listener = (event: BattleFeedEvent) => void;

export class BattleFeed {
	private readonly listeners = new Set<Listener>();
	private carrier: BattleFeedCarrier | undefined;
	/** In-flight subscribe, so concurrent opens issue one call, not N. */
	private pending: Promise<void> | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	/** Whether the last check already found the carrier reconnecting. */
	private carrierWasDown = false;
	/** Whether the current failure to subscribe has been logged. */
	private failureLogged = false;

	constructor(
		private readonly accounts: () => readonly BattleFeedCarrier[],
		private readonly checkIntervalMs = CHECK_INTERVAL_MS,
	) {}

	/**
	 * Resolves once an account holds the subscription. Throws if none can, so
	 * the caller can refuse a stream that would never emit.
	 */
	async ready(): Promise<void> {
		if (this.isLive()) return;
		this.pending ??= this.subscribe().finally(() => {
			this.pending = undefined;
		});
		await this.pending;
	}

	/**
	 * Attach a listener, sending it the battles in progress first. Call
	 * `ready()` before this. Returns the detach function.
	 */
	listen(listener: Listener): () => void {
		listener(this.snapshot());
		this.listeners.add(listener);
		this.timer ??= setInterval(() => this.check(), this.checkIntervalMs);
		return () => {
			this.listeners.delete(listener);
			if (this.listeners.size === 0) {
				clearInterval(this.timer);
				this.timer = undefined;
			}
		};
	}

	/** Relay a `battle_feed_update` push. Only the carrier's count. */
	handleUpdate(account: BattleFeedCarrier, event: BattleFeedUpdateEvent): void {
		if (account !== this.carrier) return;
		this.broadcast({ type: "update", receivedAt: new Date().toISOString(), ...event });
	}

	/** An account's connection is back, with its subscriptions restored by the lib. */
	handleReconnected(account: BattleFeedCarrier): void {
		if (account !== this.carrier || this.listeners.size === 0) return;
		if (this.isLive()) this.broadcast(this.snapshot());
		else this.check();
	}

	/** Whether the carrier is connected and holds the subscription. */
	private isLive(): boolean {
		const { carrier } = this;
		return (
			carrier !== undefined &&
			this.accounts().includes(carrier) &&
			carrier.authenticated !== false &&
			carrier.battlesSubscribed
		);
	}

	private check(): void {
		if (this.isLive()) {
			this.carrierWasDown = false;
			return;
		}
		// Most drops last seconds and the lib restores the feed by itself, so a
		// reconnecting carrier is given one full interval before it is replaced.
		const reconnecting =
			this.carrier?.authenticated === false && this.accounts().includes(this.carrier);
		if (reconnecting && !this.carrierWasDown) {
			this.carrierWasDown = true;
			return;
		}
		this.ready().catch((err: unknown) => {
			if (this.failureLogged) return;
			this.failureLogged = true;
			log.warn(`Battle feed lost and not yet restored; still trying: ${errorMessage(err)}`);
		});
	}

	private async subscribe(): Promise<void> {
		const connected = this.accounts().filter((account) => account.authenticated !== false);
		// Stay with the carrier if it is up and has only lost the subscription.
		const candidates = connected.filter((account) => account === this.carrier);
		for (const account of connected) {
			if (candidates.length >= MAX_CANDIDATES) break;
			if (account !== this.carrier) candidates.push(account);
		}
		let failure: unknown = new Error("no account is connected");
		for (const account of candidates) {
			try {
				await account.subscribeBattles();
			} catch (err) {
				failure = err;
				continue;
			}
			this.adopt(account);
			return;
		}
		throw failure;
	}

	private adopt(account: BattleFeedCarrier): void {
		const previous = this.carrier;
		this.carrier = account;
		this.carrierWasDown = false;
		this.failureLogged = false;
		log.info(`Battle feed subscribed through ${account.id ?? "?"}`);
		// A carrier replaced while reconnecting would have its own subscription
		// restored by the lib, and the game would then send everything twice.
		if (previous !== undefined && previous !== account && this.accounts().includes(previous)) {
			previous.unsubscribeBattles().catch((err: unknown) => {
				log.warn(
					`Could not end the battle feed on ${previous.id ?? "?"}, which no longer carries it: ${errorMessage(err)}`,
				);
			});
		}
		this.broadcast(this.snapshot());
	}

	private snapshot(): BattleFeedEvent {
		return {
			type: "snapshot",
			receivedAt: new Date().toISOString(),
			battles: this.carrier?.battles() ?? [],
		};
	}

	private broadcast(event: BattleFeedEvent): void {
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch (err) {
				log.warn(`Battle feed listener threw: ${errorMessage(err)}`);
			}
		}
	}
}
