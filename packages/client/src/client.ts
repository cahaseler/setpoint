/** Transport core for `@setpoint/client` — fetch-based HTTP with retry/timeout. */

import type {
	BattleFeedEvent,
	FleetOperationResult,
	JobRecord,
	LoopStatus,
	V2GameState,
} from "@setpoint/protocol";
import { AccountApi, AccountsApi, streamEvents } from "./account.js";
import type { AccountConnectionStatus } from "./account.js";
import { ConnectionError, DeprecatedGoalError, SetpointHttpError, TimeoutError } from "./errors.js";
import { JobApi, type WaitForJobOptions, waitForJob } from "./jobs.js";

const DEFAULT_BASE_URL = "http://127.0.0.1:7580";
const DEFAULT_RETRY_DELAY_MS = 1000;
const RETRY_ATTEMPTS = 3;

export interface SetpointClientOptions {
	baseUrl?: string;
	timeoutMs?: number;
	retryDelayMs?: number;
}

export interface RequestOptions {
	body?: unknown;
	timeoutMs?: number;
}

/** Daemon health, as returned by `GET /health` (`handleHealth`). */
export interface HealthStatus {
	status: "ok";
	uptime: number;
	startedAt: string;
	accounts: number;
	/** Where the daemon is in its life. Absent from a daemon older than handovers. */
	lifecycle?: DaemonLifecycle;
}

/** The daemon's lifecycle state, as reported on `GET /health`. */
export interface DaemonLifecycle {
	phase: "starting" | "standby" | "active" | "draining" | "stopping";
	pid: number;
	release?: string;
	restartPending?: { at: string; reason: string };
}

/** A single account's dashboard entry, as returned by `GET /dashboard/data` (`handleDashboardData`). */
export interface DashboardAccountEntry {
	player_id: string;
	username: string;
	status: AccountConnectionStatus;
	state: V2GameState | null;
	loop: LoopStatus | null;
	hasRunningJob: boolean;
	runningJob: unknown;
	hasExecutingGoal: boolean;
	executingGoal: unknown;
	recentJobs: JobRecord[];
}

/** Dashboard data, as returned by `GET /dashboard/data` (`handleDashboardData`). */
export interface DashboardData {
	startedAt: string;
	uptimeMs: number;
	accounts: DashboardAccountEntry[];
}

export type LogLevel = "debug" | "info" | "warn" | "error";

/** Response shape shared by `GET /log-level` and `POST /log-level` (`handleGetLogLevel`/`handleSetLogLevel`). */
export interface LogLevelResult {
	level: LogLevel;
	previous?: LogLevel;
}

export class SetpointClient {
	readonly baseUrl: string;
	private readonly timeoutMs: number | undefined;
	private readonly retryDelayMs: number;

	/** Top-level accounts collection API (`sp.accounts`). */
	readonly accounts: AccountsApi;

	constructor(options: SetpointClientOptions = {}) {
		this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
		this.timeoutMs = options.timeoutMs;
		this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
		this.accounts = new AccountsApi(this);
	}

	/**
	 * Issues an HTTP request and returns the parsed JSON body.
	 *
	 * Retries connection failures (server unreachable) up to `RETRY_ATTEMPTS`
	 * times — but only for GET, which has no side effects. A mutating request
	 * (POST/PATCH/DELETE) may have already been processed by the daemon
	 * before the connection dropped (e.g. mid-restart, or a dropped socket
	 * after the daemon executed the mutation but before the response made it
	 * back); blindly resubmitting it risks double-executing a non-idempotent
	 * action, like creating a duplicate buy/sell order. Does NOT retry
	 * timeouts either — the server is running but slow/busy, and retrying
	 * just adds load and produces misleading "connection failed" errors.
	 *
	 * A `timeoutMs` of 0 (or leaving both this and the constructor default unset)
	 * disables the per-request abort timeout entirely — used for long-running sync
	 * goals that can legitimately take minutes.
	 */
	async request(method: string, path: string, opts?: RequestOptions): Promise<unknown> {
		const url = `${this.baseUrl}${path}`;
		const timeoutMs = opts?.timeoutMs ?? this.timeoutMs;

		const init: RequestInit = { method };
		if (opts?.body !== undefined) {
			init.headers = { "Content-Type": "application/json" };
			init.body = JSON.stringify(opts.body);
		}

		const maxAttempts = method === "GET" ? RETRY_ATTEMPTS : 1;
		let lastErr: unknown;
		for (let attempt = 0; attempt < maxAttempts; attempt++) {
			if (attempt > 0) {
				await new Promise<void>((resolve) => setTimeout(resolve, this.retryDelayMs));
			}

			const controller = timeoutMs ? new AbortController() : undefined;
			const timeoutId = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
			try {
				const response = await fetch(url, {
					...init,
					// Bun gives up on a quiet request by itself after about five
					// minutes. The deadline here is the caller's to set.
					timeout: false,
					...(controller ? { signal: controller.signal } : {}),
				} as RequestInit);

				let data: unknown;
				try {
					data = await response.json();
				} catch (err) {
					// An error status says enough without its body. A success whose
					// body never arrived is an answer that was lost: a sync goal
					// sends its 200 before it runs.
					if (response.ok) throw err;
					data = {};
				}

				if (response.status === 410) {
					throw new DeprecatedGoalError(data as { error?: string });
				}
				if (!response.ok) {
					throw new SetpointHttpError(response.status, data as { error?: string });
				}
				return data;
			} catch (err) {
				// Non-2xx responses throw from inside this try (above) — let them escape
				// rather than being swallowed as a retryable connection failure.
				if (err instanceof SetpointHttpError) {
					throw err;
				}
				// Timeout: the server IS running but didn't respond in time.
				// Report this accurately and do not retry.
				if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
					throw new TimeoutError(this.baseUrl, timeoutMs ?? 0, path);
				}
				// Connection error: server may not be running. Retry.
				lastErr = err;
			} finally {
				if (timeoutId !== undefined) clearTimeout(timeoutId);
			}
		}

		throw new ConnectionError(this.baseUrl, lastErr);
	}

	/** Returns the account-scoped goal API for the given account id (player_id or username). */
	/**
	 * Submits {@link batchGoal} as a background job and returns its id.
	 *
	 * Prefer {@link batchGoalToCompletion} unless you want to poll yourself.
	 */
	async batchGoalAsync(
		playerIds: string[],
		type: string,
		options: Record<string, unknown> = {},
	): Promise<{ job_id: string }> {
		const result = await this.request("POST", "/goals/batch/async", {
			body: { playerIds, type, options },
		});
		return result as { job_id: string };
	}

	/**
	 * Submits {@link batchGoal} in the background and polls until it finishes.
	 *
	 * A batch is only as fast as its slowest account, so it runs for as long as
	 * the longest goal in it. Polling keeps that off a single held connection.
	 */
	async batchGoalToCompletion(
		playerIds: string[],
		type: string,
		options: Record<string, unknown> = {},
		opts?: WaitForJobOptions,
	): Promise<FleetOperationResult> {
		const { job_id } = await this.batchGoalAsync(playerIds, type, options);
		const job = await waitForJob(this, job_id, opts);
		if (job.status === "failed") {
			throw new Error(job.error ?? `Job ${job_id} failed`);
		}
		return job.result as unknown as FleetOperationResult;
	}

	/**
	 * Runs one goal across several accounts and answers once, keyed by player id.
	 *
	 * The daemon runs them concurrently — accounts are independent and the lib
	 * serialises mutations per account — so this is one round trip instead of N.
	 * An account already busy is reported in its own entry and skipped, never
	 * preempted.
	 */
	async batchGoal(
		playerIds: string[],
		type: string,
		options: Record<string, unknown> = {},
	): Promise<FleetOperationResult> {
		const result = await this.request("POST", "/goals/batch", {
			body: { playerIds, type, options },
		});
		return result as FleetOperationResult;
	}

	account(id: string): AccountApi {
		return new AccountApi(this, id);
	}

	/** Returns the direct job lookup/wait API for the given async job id. */
	job(jobId: string): JobApi {
		return new JobApi(this, jobId);
	}

	/**
	 * Streams every battle involving any pilot on the website account, or any
	 * member, station or drone of their factions. One stream covers them all.
	 *
	 * The first event is a `snapshot` of the battles in progress, then an
	 * `update` for each push. A later `snapshot` means updates may have been
	 * missed: replace everything you hold with it. The generator ends when the
	 * connection closes (a daemon restart, for one) or `signal` aborts; reopen it
	 * and the new snapshot catches you up.
	 */
	battleEvents(opts?: { signal?: AbortSignal }): AsyncGenerator<BattleFeedEvent, void, void> {
		return streamEvents<BattleFeedEvent>(`${this.baseUrl}/battles/events`, opts);
	}

	/** Daemon health and uptime. */
	async health(): Promise<HealthStatus> {
		const result = await this.request("GET", "/health");
		return result as HealthStatus;
	}

	/** Full dashboard data for all accounts. */
	async dashboard(): Promise<DashboardData> {
		const result = await this.request("GET", "/dashboard/data");
		return result as DashboardData;
	}

	/** Gets the daemon's current log level. */
	async logLevel(): Promise<LogLevelResult>;
	/** Sets the daemon's log level. */
	async logLevel(level: LogLevel): Promise<LogLevelResult>;
	async logLevel(level?: LogLevel): Promise<LogLevelResult> {
		const result =
			level === undefined
				? await this.request("GET", "/log-level")
				: await this.request("POST", "/log-level", { body: { level } });
		return result as LogLevelResult;
	}
}
