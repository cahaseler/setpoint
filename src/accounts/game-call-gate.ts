/**
 * Holds game calls back while the game has told us to stop.
 *
 * Two signals, at two scopes:
 *
 * - **An account was rate-limited.** The lib retries the throttled call by
 *   itself after the server's wait, but until now every other call on that
 *   account kept going out and collected its own `rate_limited` — and every
 *   one of those counts toward the game's per-IP violation limit. New calls on
 *   that account now wait out the same window.
 * - **The IP was blocked.** The game answers every call from the box with
 *   "Your IP has been temporarily blocked due to excessive rate limit
 *   violations. Try again in N seconds." The lib does not recognise it, so
 *   nothing stopped calls from piling into the block: on 2026-10-24 about 140
 *   went in during one 120-second block. Every account's new calls now wait
 *   until it lifts, plus a margin.
 *
 * Socket opens are held by an IP block too, and at most a few may wait on
 * the game's answer at once (see `scheduleOpen`). **A refused connection**
 * (a 4003 `rate_limited` close, which says how long until the game will
 * accept one) is the lib's to wait out: it pauses every account's opens on
 * the client for that long. The gate only logs it, since on 2026-11-22 a
 * refusal that paused just the refused account let the rest of the fleet keep
 * opening a socket every 0.6s, about 50 refusals in 30s, until the game
 * blocked the IP.
 *
 * The send holds are applied to every frame the lib sends, through its
 * `scheduleSend` hook (see `scheduleSend`): calls and the lib's own automatic
 * retry of a throttled call. Each of those is a request the game counts, so a
 * hold that let any of them through would still be adding to the IP's
 * violation count during a block. A login is the exception. By the time there
 * is one to send its socket is open, and the game closes a socket that does
 * not log in promptly with a code the lib treats as final, which would drop
 * the account until someone reconnected it. During a block the socket opens
 * are what is held, so few logins are ever sent into one.
 *
 * Two things stay on the account's `query` and `mutate`, wrapped in place (see
 * `install`) so the instance keeps its identity, which `state-freshness.ts`
 * keys on: recognising an IP block from a failed call, and waiting out a
 * reconnect. The lib refuses to send at all while an account is reconnecting,
 * so that wait has to happen before the call reaches it.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type {
	SendAdmissionRequest,
	TransportAdmissionRequest,
	WebSocketLike,
} from "@spacemolt/lib";
import { ACTIONS, retryAfterMsFromClose } from "@spacemolt/lib";

import { WorkAbortedError, workSignal } from "../util/aborted-work.js";
import { createLogger } from "../util/logger.js";

const log = createLogger("game-call-gate");

/**
 * The block notice carries no documented error code — neither the game's spec
 * nor the lib names one — so it is recognised by its wording. The wait is read
 * from the message when present.
 */
const IP_BLOCK_PATTERN = /IP has been temporarily blocked/i;
const IP_BLOCK_SECONDS_PATTERN = /try again in (\d+)\s*seconds?/i;
const DEFAULT_IP_BLOCK_MS = 120_000;
/** Added to the server's stated block, so the first call after it does not race the unblock. */
const IP_BLOCK_MARGIN_MS = 5_000;

/** How long an IP block the error describes lasts, or `undefined` if it is not one. */
export function ipBlockDurationMs(err: unknown): number | undefined {
	const message = err instanceof Error ? err.message : typeof err === "string" ? err : "";
	if (!IP_BLOCK_PATTERN.test(message)) return undefined;
	const seconds = IP_BLOCK_SECONDS_PATTERN.exec(message)?.[1];
	return seconds !== undefined ? Number(seconds) * 1000 : DEFAULT_IP_BLOCK_MS;
}

/** The two methods every game call passes through, and whether the socket is up. */
export interface GatedAccount {
	/** The id the lib manages the account under; send requests carry it as `accountId`. */
	readonly id?: string | undefined;
	query: (...args: never[]) => Promise<unknown>;
	mutate: (...args: never[]) => Promise<unknown>;
	/** False while the account is reconnecting. Absent on test doubles that never disconnect. */
	readonly authenticated?: boolean;
}

/**
 * How long a call waits for its account to reconnect before going out anyway
 * (and failing as it would have). A game deploy is over in a few minutes; an
 * account still down after this is not coming back on its own.
 */
const RECONNECT_HOLD_MS = 5 * 60_000;
const RECONNECT_POLL_MS = 500;

/**
 * How often, and for how long, to re-read an account whose queued action the
 * previous setpoint left behind at a handover. The game runs a queued action
 * on the next 10s tick; a jump can stay queued for its whole transit, so the
 * cap allows several ticks before letting commands go out regardless.
 */
const INHERITED_ACTION_POLL_MS = 2_000;
const INHERITED_ACTION_MAX_WAIT_MS = 30_000;

interface QueueView {
	queue?: { has_pending: boolean } | undefined;
}

/** What the gate needs to watch an account's action queue drain. */
export interface DrainableAccount {
	/** The cached state; read once the handover re-read has refreshed it. */
	readonly state: Readonly<QueueView>;
	refresh(): Promise<Readonly<QueueView>>;
}

export interface GameCallGateOptions {
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	reconnectHoldMs?: number;
	inheritedActionMaxWaitMs?: number;
	/** Gap between the opens a hold releases; match the lib's connect stagger. */
	heldOpenSpacingMs?: number;
	/** How many opens may be waiting on the game's answer at once. */
	maxOpensAwaitingAnswer?: number;
	/** How long an unanswered open keeps its place before the next may go. */
	openStallMs?: number;
	/** Start a timer, returning its cancel. Separate from `sleep`, which tests fast-forward. */
	setTimer?: (ms: number, fire: () => void) => () => void;
	/** Create the actual WebSocket behind `webSocketFactory`. */
	createSocket?: (url: string) => WebSocketLike;
}

/** An open the gate let through, told by `webSocketFactory` when its socket actually starts. */
interface OpenAttempt {
	socketStarted(): void;
}

/** The lib's default connect stagger: 60s over its default batch of 100. */
const HELD_OPEN_SPACING_MS = 600;
/**
 * A healthy game answers an open in well under a second, so two waiting at
 * once never slows a normal reconnect. While the game is restarting it can
 * leave opens unanswered for tens of seconds and then answer them all
 * together, and the game counts them when they arrive.
 */
const MAX_OPENS_AWAITING_ANSWER = 2;
const OPEN_STALL_MS = 10_000;

const createWebSocket = (url: string): WebSocketLike =>
	new WebSocket(url) as unknown as WebSocketLike;

function startTimer(ms: number, fire: () => void): () => void {
	const timer = setTimeout(fire, ms);
	return () => clearTimeout(timer);
}

export class GameCallGate {
	private ipBlockedUntil = 0;
	/** When the last logged connection refusal's wait ends; later refusals inside it are not logged again. */
	private refusalLoggedUntil = 0;
	/** When the next open a hold released may go; spaces them out instead of all at once. */
	private nextReleasedOpenAt = 0;
	private readonly heldOpenSpacingMs: number;
	private readonly maxOpensAwaitingAnswer: number;
	private readonly openStallMs: number;
	private readonly setTimer: (ms: number, fire: () => void) => () => void;
	private readonly createSocket: (url: string) => WebSocketLike;
	/** The open whose `open()` is running, so `webSocketFactory` can tell it its socket started. */
	private readonly openAttempt = new AsyncLocalStorage<OpenAttempt>();
	/** Opens holding a place: let through and not yet answered or stalled. */
	private opensAwaitingAnswer = 0;
	private readonly answerWaiters = new Set<() => void>();
	/** Whether a stall has been logged since the game last answered an open. */
	private stallLogged = false;
	private readonly accountHoldUntil = new Map<string, number>();
	/** Lib account id → player id, for the send requests, which carry only the former. */
	private readonly playerIdByAccountId = new Map<string, string>();
	private readonly now: () => number;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly reconnectHoldMs: number;
	private readonly inheritedActionMaxWaitMs: number;
	/** Accounts whose mutations are held after a handover, and what releases each. */
	private readonly handoverHolds = new Map<string, Promise<void>>();

	constructor({
		now = Date.now,
		sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
		reconnectHoldMs = RECONNECT_HOLD_MS,
		inheritedActionMaxWaitMs = INHERITED_ACTION_MAX_WAIT_MS,
		heldOpenSpacingMs = HELD_OPEN_SPACING_MS,
		maxOpensAwaitingAnswer = MAX_OPENS_AWAITING_ANSWER,
		openStallMs = OPEN_STALL_MS,
		setTimer = startTimer,
		createSocket = createWebSocket,
	}: GameCallGateOptions = {}) {
		this.createSocket = createSocket;
		this.heldOpenSpacingMs = heldOpenSpacingMs;
		this.maxOpensAwaitingAnswer = maxOpensAwaitingAnswer;
		this.openStallMs = openStallMs;
		this.setTimer = setTimer;
		this.now = now;
		this.sleep = sleep;
		this.reconnectHoldMs = reconnectHoldMs;
		this.inheritedActionMaxWaitMs = inheritedActionMaxWaitMs;
	}

	/**
	 * After a handover, hold this account's mutations until it is known to have
	 * no action the previous setpoint left queued.
	 *
	 * The outgoing daemon may have queued a command for the next tick just
	 * before it stopped. The lib only serializes mutations within one
	 * connection, so the new daemon's next mutation on that account, from a
	 * resumed loop or job or from a caller, would be refused with
	 * `action_pending`. The hold is armed when the new daemon starts serving,
	 * and lasts until `reread` resolves (the handover re-read of this account).
	 * If the re-read shows an action queued, it then lasts until a later re-read
	 * shows the queue empty. Queries are not held.
	 */
	holdAfterHandover(playerId: string, account: DrainableAccount, reread: Promise<void>): void {
		if (this.handoverHolds.has(playerId)) return;
		const released = reread
			.then(() => {
				if (account.state.queue?.has_pending !== true) return;
				log.info(
					`[${playerId}] The previous setpoint left an action queued; holding this account's commands until it has run`,
				);
				return this.drainInheritedAction(playerId, account);
			})
			.finally(() => this.handoverHolds.delete(playerId));
		this.handoverHolds.set(playerId, released);
	}

	/** True while this account's mutations are held after a handover. */
	isHeldAfterHandover(playerId: string): boolean {
		return this.handoverHolds.has(playerId);
	}

	private async drainInheritedAction(playerId: string, account: DrainableAccount): Promise<void> {
		const deadline = this.now() + this.inheritedActionMaxWaitMs;
		while (this.now() < deadline) {
			await this.sleep(INHERITED_ACTION_POLL_MS);
			try {
				const state = await account.refresh();
				if (state.queue?.has_pending !== true) {
					log.info(
						`[${playerId}] Inherited queued action has run; releasing this account's commands`,
					);
					return;
				}
			} catch (err) {
				log.warn(
					`[${playerId}] Re-reading an account with an inherited queued action failed: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
		log.warn(
			`[${playerId}] Inherited queued action still pending after ${this.inheritedActionMaxWaitMs / 1000}s; releasing this account's commands anyway`,
		);
	}

	/** Milliseconds until the current IP block lifts; 0 when there is none. */
	ipBlockRemainingMs(): number {
		return Math.max(0, this.ipBlockedUntil - this.now());
	}

	/**
	 * Record that the game rate-limited a call on this account and will accept
	 * it again in `delayMs`. New calls on the account wait until then.
	 */
	noteRateLimited(playerId: string, delayMs: number): void {
		const until = this.now() + delayMs;
		if (until > (this.accountHoldUntil.get(playerId) ?? 0)) {
			this.accountHoldUntil.set(playerId, until);
		}
	}

	/** Inspect a failed call; an IP block holds every account's new calls. */
	noteFailure(err: unknown): void {
		const blockMs = ipBlockDurationMs(err);
		if (blockMs === undefined) return;
		const until = this.now() + blockMs + IP_BLOCK_MARGIN_MS;
		if (until <= this.ipBlockedUntil) return;
		const fresh = this.ipBlockRemainingMs() === 0;
		this.ipBlockedUntil = until;
		if (fresh) {
			log.warn(
				`Game blocked this IP for excessive rate-limit violations; holding every game call for ${Math.round((blockMs + IP_BLOCK_MARGIN_MS) / 1000)}s, until ${new Date(until).toISOString()}`,
			);
		}
	}

	/**
	 * Inspect a closed connection; log a 4003 `rate_limited` refusal. The lib
	 * holds every account's socket opens for the `retry_after` it carries.
	 */
	noteConnectionClosed(err: unknown): void {
		const retryMs = retryAfterMsFromClose(err);
		if (retryMs === undefined) return;
		const until = this.now() + retryMs;
		if (until <= this.refusalLoggedUntil) return;
		const fresh = this.refusalLoggedUntil <= this.now();
		this.refusalLoggedUntil = until;
		if (fresh) {
			log.warn(
				`Game refused a connection as rate-limited; every account's connection attempts wait ${Math.round(retryMs / 1000)}s, until ${new Date(until).toISOString()}`,
			);
		}
	}

	/**
	 * Hold a call while its account is reconnecting, instead of letting it fail
	 * at once on a closed socket.
	 *
	 * When the game restarts for a deploy, every socket drops and the lib
	 * reconnects each account over a few minutes. Calls made in that window
	 * used to fail immediately, so a loop retrying every 30 seconds burned its
	 * failure budget before its account came back — 18 loops hit 10/10 that
	 * way after one game deploy. Waiting turns the deploy into a pause. A call
	 * that was already in flight when the socket dropped still fails; only new
	 * ones wait.
	 */
	private async waitForConnection(playerId: string, account: GatedAccount): Promise<void> {
		if (account.authenticated !== false) return;
		log.info(`[${playerId}] Account is reconnecting; holding game calls until it is back`);
		const deadline = this.now() + this.reconnectHoldMs;
		while (account.authenticated === false && this.now() < deadline) {
			await this.sleep(RECONNECT_POLL_MS);
		}
	}

	/**
	 * Resolve once neither an IP block nor this account's rate-limit hold is in
	 * force. With no `playerId` (an account not yet installed, still
	 * authenticating) only the IP block applies. Rejects if `signal` aborts.
	 */
	async waitUntilClear(playerId: string | undefined, signal?: AbortSignal): Promise<void> {
		for (;;) {
			signal?.throwIfAborted();
			const accountHold = playerId === undefined ? 0 : (this.accountHoldUntil.get(playerId) ?? 0);
			const waitMs = Math.max(this.ipBlockedUntil, accountHold) - this.now();
			if (waitMs <= 0) {
				if (playerId !== undefined && accountHold !== 0) this.accountHoldUntil.delete(playerId);
				return;
			}
			await this.sleepUnlessAborted(waitMs, signal);
		}
	}

	private sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
		if (signal === undefined) return this.sleep(ms);
		return new Promise<void>((resolve, reject) => {
			const onAbort = (): void => reject(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });
			// The sleep is a timer and never rejects.
			void this.sleep(ms).then(() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			});
		});
	}

	/**
	 * The lib's `scheduleSend` hook: hold each frame until it is clear to go.
	 * The lib aborts `signal` when the frame's socket is closed or replaced,
	 * which ends the hold.
	 */
	readonly scheduleSend = async (
		request: SendAdmissionRequest,
		send: () => void,
	): Promise<void> => {
		if (request.tool === "spacemolt_auth" && request.action !== "logout") {
			send();
			return;
		}
		const playerId =
			request.accountId === undefined ? undefined : this.playerIdByAccountId.get(request.accountId);
		// Queries change nothing, so only a mutation is dropped with its goal.
		const isMutation = ACTIONS[`${request.tool}/${request.action}`]?.kind === "mutation";
		const goalSignal = isMutation ? workSignal() : undefined;
		if (goalSignal?.aborted) throw new WorkAbortedError();
		try {
			await this.waitUntilClear(
				playerId,
				goalSignal === undefined ? request.signal : AbortSignal.any([request.signal, goalSignal]),
			);
		} catch (err) {
			throw goalSignal?.aborted && !request.signal.aborted ? new WorkAbortedError() : err;
		}
		send();
	};

	/**
	 * The lib's `scheduleOpen` hook: hold each socket open while the game has
	 * blocked the IP. A blocked open still counts against the IP, so it must
	 * not be attempted at all. The lib aborts `signal` when the attempt is
	 * abandoned, which ends the hold.
	 *
	 * When a hold lifts, every open it held would go at once: on 2026-11-23 a
	 * 28s hold released about 50 together and 27 of them timed out
	 * authenticating. Opens are therefore released one per
	 * `heldOpenSpacingMs`, and an open that arrives while that release is
	 * still draining takes its turn behind them.
	 *
	 * The lib paces when opens start, but the game counts them when they reach
	 * it. While the game is restarting it can leave opens unanswered and then
	 * take them all at once: on 2026-11-24 about 60 that had started over half
	 * a minute arrived within 5s of the game coming back, and with the paced
	 * opens after them that passed the 100-a-minute cap. So at most
	 * `maxOpensAwaitingAnswer` opens wait on the game at once. One unanswered
	 * after `openStallMs` gives up its place, so a hung open cannot stop the
	 * fleet reconnecting. Opens that waited for a place are released spaced
	 * out, like those a hold caught.
	 *
	 * The lib runs its own connect pacing (its start stagger, batch window and
	 * pause after a refusal) inside `open()`, so an open can wait there for a
	 * minute before its socket starts. The stall clock therefore starts when
	 * the socket does, which `webSocketFactory` reports; time in the lib's
	 * queue is not time the game has left an open unanswered.
	 */
	readonly scheduleOpen = async (
		request: TransportAdmissionRequest,
		open: () => Promise<void>,
	): Promise<void> => {
		let wasHeld = false;
		for (;;) {
			request.signal.throwIfAborted();
			const waitMs = this.ipBlockedUntil - this.now();
			if (waitMs > 0) {
				wasHeld = true;
				await this.sleepUnlessAborted(waitMs, request.signal);
				continue;
			}
			if (this.opensAwaitingAnswer >= this.maxOpensAwaitingAnswer) {
				wasHeld = true;
				await this.waitForAnswerPlace(request.signal);
				continue;
			}
			break;
		}
		const releasePlace = this.takeAnswerPlace();
		try {
			const now = this.now();
			if (wasHeld || this.nextReleasedOpenAt > now) {
				const turn = Math.max(this.nextReleasedOpenAt, now);
				this.nextReleasedOpenAt = turn + this.heldOpenSpacingMs;
				if (turn > now) await this.sleepUnlessAborted(turn - now, request.signal);
				request.signal.throwIfAborted();
			}
			let cancelStall = (): void => {};
			const attempt: OpenAttempt = {
				socketStarted: () => {
					cancelStall();
					cancelStall = this.setTimer(this.openStallMs, () => {
						this.noteStalledOpen();
						releasePlace();
					});
				},
			};
			try {
				await this.openAttempt.run(attempt, open);
				this.stallLogged = false;
			} finally {
				cancelStall();
			}
		} finally {
			releasePlace();
		}
	};

	/**
	 * The lib's `webSocketFactory`: create the socket, and tell the open it
	 * belongs to that it has now started, which starts that open's stall clock.
	 * The lib calls it from inside the `open()` that `scheduleOpen` runs, so
	 * the open is found by async context.
	 */
	readonly webSocketFactory = (url: string): WebSocketLike => {
		this.openAttempt.getStore()?.socketStarted();
		return this.createSocket(url);
	};

	/** Hold a place among the opens waiting on the game; returns its release, safe to call twice. */
	private takeAnswerPlace(): () => void {
		this.opensAwaitingAnswer++;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.opensAwaitingAnswer--;
			for (const wake of [...this.answerWaiters]) wake();
		};
	}

	/** Resolve when a place frees; rejects if `signal` aborts. */
	private waitForAnswerPlace(signal: AbortSignal): Promise<void> {
		return new Promise<void>((resolve, reject) => {
			const wake = (): void => {
				this.answerWaiters.delete(wake);
				signal.removeEventListener("abort", onAbort);
				resolve();
			};
			const onAbort = (): void => {
				this.answerWaiters.delete(wake);
				reject(signal.reason);
			};
			this.answerWaiters.add(wake);
			signal.addEventListener("abort", onAbort, { once: true });
		});
	}

	private noteStalledOpen(): void {
		if (this.stallLogged) return;
		this.stallLogged = true;
		log.warn(
			`The game has not answered a connection attempt in ${Math.round(this.openStallMs / 1000)}s; letting connection attempts through ${this.maxOpensAwaitingAnswer} at a time until it answers`,
		);
	}

	/**
	 * Route an account's game calls through this gate: each `query` and
	 * `mutate` first waits out a reconnect, and a failure is inspected for an
	 * IP block. Patches the instance in place, so the object stays the same
	 * one. The holds themselves apply at `scheduleSend`.
	 */
	install(playerId: string, account: GatedAccount): void {
		if (account.id !== undefined) this.playerIdByAccountId.set(account.id, playerId);
		for (const method of ["query", "mutate"] as const) {
			const original = account[method].bind(account) as (...args: unknown[]) => Promise<unknown>;
			const gated = async (...args: unknown[]): Promise<unknown> => {
				await this.waitForConnection(playerId, account);
				if (method === "mutate") {
					await this.handoverHolds.get(playerId);
					// The goal this belongs to may have been aborted during the wait,
					// and the ship given to something else.
					if (workSignal()?.aborted) throw new WorkAbortedError();
				}
				try {
					return await original(...args);
				} catch (err) {
					this.noteFailure(err);
					throw err;
				}
			};
			(account as unknown as Record<string, unknown>)[method] = gated;
		}
	}
}
