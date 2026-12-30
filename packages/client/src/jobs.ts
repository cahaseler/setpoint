/** Shared async-job polling for `@setpoint/client` (goals and direct job lookups). */

import type { JobRecord } from "@setpoint/protocol";
import type { SetpointClient } from "./client.js";
import { ConnectionError, TimeoutError } from "./errors.js";

const DEFAULT_POLL_MS = 2000;
const DEFAULT_UNREACHABLE_MS = 60_000;

export interface WaitForJobOptions {
	/** Delay between polls, in milliseconds. Defaults to 2000. */
	pollMs?: number;
	/** Overall wall-clock budget, in milliseconds. Throws `TimeoutError` if exceeded before a terminal status is reached. Unset means wait forever. */
	timeoutMs?: number;
	/**
	 * How long to keep polling while the daemon can't be reached. Defaults to 60s:
	 * a deploy closes the port for a few seconds, and the job outlives it.
	 */
	unreachableMs?: number;
}

/**
 * Polls `GET /jobs/:jobId` until the job reaches a terminal status
 * (`completed` or `failed`), returning the full `JobRecord`. Rides out a daemon
 * restart, since the job is still there afterwards.
 *
 * Does NOT throw on `failed` — callers that want "throw on failure"
 * semantics (e.g. `AccountApi.runToCompletion`) inspect `.status` and
 * `.error` themselves. Kept standalone so both `runToCompletion` and the
 * direct `job(id).wait()` accessor share the same polling logic.
 */
export async function waitForJob(
	client: SetpointClient,
	jobId: string,
	opts?: WaitForJobOptions,
): Promise<JobRecord> {
	const pollMs = opts?.pollMs ?? DEFAULT_POLL_MS;
	const timeoutMs = opts?.timeoutMs;
	const deadline = timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;

	let unreachableSince: number | undefined;
	for (;;) {
		let job: JobRecord | undefined;
		try {
			job = (await client.request("GET", `/jobs/${encodeURIComponent(jobId)}`)) as JobRecord;
			unreachableSince = undefined;
		} catch (err) {
			if (!(err instanceof ConnectionError)) throw err;
			unreachableSince ??= Date.now();
			if (Date.now() - unreachableSince >= (opts?.unreachableMs ?? DEFAULT_UNREACHABLE_MS))
				throw err;
		}

		if (job?.status === "completed" || job?.status === "failed") {
			return job;
		}

		if (deadline !== undefined && Date.now() >= deadline) {
			throw new TimeoutError(client.baseUrl, timeoutMs ?? 0, `/jobs/${jobId}`);
		}

		await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
	}
}

/** Direct job lookup/wait API (`sp.job(jobId)`), for jobs submitted outside `runToCompletion`. */
export class JobApi {
	constructor(
		private readonly client: SetpointClient,
		private readonly jobId: string,
	) {}

	/** Gets the job's current record, whatever its status. */
	async get(): Promise<JobRecord> {
		const result = await this.client.request("GET", `/jobs/${encodeURIComponent(this.jobId)}`);
		return result as JobRecord;
	}

	/**
	 * Cancels the job.
	 *
	 * The per-account abort (`DELETE /accounts/:id/abort`) reaches goals and
	 * fleet operations through the account they run on. A batch spans accounts,
	 * so this id-based call is the only way to stop one.
	 *
	 * Resolves `{ aborted: false }` with the job's status if it had already
	 * finished — cancelling a completed job is not an error, just a race the
	 * caller lost harmlessly.
	 */
	async abort(): Promise<{ jobId: string; aborted: boolean; status?: string }> {
		const result = await this.client.request("DELETE", `/jobs/${encodeURIComponent(this.jobId)}`);
		return result as { jobId: string; aborted: boolean; status?: string };
	}

	/** Polls until the job reaches a terminal status, returning the full `JobRecord`. */
	async wait(opts?: WaitForJobOptions): Promise<JobRecord> {
		return waitForJob(this.client, this.jobId, opts);
	}
}
