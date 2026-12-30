import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import type { JobOutcome, JobRecord } from "@setpoint/protocol";
import type { GoalResult, ProgressRef } from "../dispatcher/goals.js";
import { getGoalTypes } from "./goal-registry.js";

export type { JobRecord };

/**
 * Error recorded on a job cancelled by `forceReleaseAccount`. A named constant
 * because `outcome` distinguishes an aborted job from a failed one by matching
 * it exactly, rather than sniffing the message text.
 */
export const ABORTED_BY_USER = "Aborted by user";

/**
 * Job types the daemon can rebuild and re-run after a restart.
 *
 * Resumption goes through `createGoal`, which only knows goal types, and runs
 * per connected account. Anything else — a fleet operation, a batch — cannot
 * be reconstructed that way, so it must be failed on restart rather than left
 * `pending` for a poller that will wait for ever.
 *
 * A goal is resumed by running it again from the start, which is harmless for
 * one that describes a state to reach. The types in `NOT_REPEATABLE` move an
 * amount instead, so a second run would send a second gift or place a second
 * order. A new goal type of that kind belongs in the list.
 */
const NOT_REPEATABLE: ReadonlySet<string> = new Set([
	"gift-to-player",
	"create-buy-order",
	"create-sell-order",
	"buy-items",
	"buy-at-station",
	"jettison-cargo",
	"use-item",
	"deposit-to-faction-storage",
	"withdraw-from-faction-storage",
	"transfer-storage",
	"open-battle",
]);

const RESUMABLE_TYPES: readonly string[] = getGoalTypes().filter(
	(type) => !NOT_REPEATABLE.has(type),
);

/** What an interrupted job that may not be repeated is failed with. */
export const OUTCOME_UNKNOWN =
	"setpoint restarted while this ran, so it may or may not have gone through. Check before submitting it again.";

interface JobRow {
	job_id: string;
	account_id: string;
	goal_type: string | null;
	goal_options: string | null;
	submitted_at: string;
	status: string;
	completed_at: string | null;
	result: string | null;
	error: string | null;
}

/**
 * The verdict a caller should branch on. Derived rather than stored, so it can
 * never disagree with the result it summarises.
 */
function outcomeOf(
	status: string,
	result: GoalResult | undefined,
	error: string | null,
): JobOutcome | undefined {
	if (status === "pending" || status === "running") return undefined;
	if (error === ABORTED_BY_USER) return "aborted";
	if (status === "failed") return "failed";
	return result?.success === false ? "failed" : "succeeded";
}

function rowToRecord(row: JobRow): JobRecord {
	const record: JobRecord = {
		jobId: row.job_id,
		accountId: row.account_id,
		submittedAt: row.submitted_at,
		status: row.status as JobRecord["status"],
	};
	if (row.goal_type !== null) record.goalType = row.goal_type;
	if (row.goal_options !== null) record.goalOptions = JSON.parse(row.goal_options) as unknown;
	if (row.completed_at !== null) record.completedAt = row.completed_at;
	if (row.result !== null) record.result = JSON.parse(row.result) as GoalResult;
	if (row.error !== null) record.error = row.error;
	const outcome = outcomeOf(row.status, record.result, row.error);
	if (outcome !== undefined) record.outcome = outcome;
	return record;
}

/**
 * SQLite-backed store for async goal jobs.
 *
 * Jobs persist across daemon restarts. Running jobs from a previous daemon
 * instance are marked pending (if goal options were stored, so they can be
 * resumed) or failed (if options were not stored).
 */
export class JobManager {
	private readonly db: Database;
	/** Maps jobId → accountId for currently-running jobs. */
	private readonly runningJobs = new Map<string, string>();
	/** In-memory abort controllers and progress refs for running jobs. */
	private readonly jobExecution = new Map<
		string,
		{ controller: AbortController; progress: ProgressRef; promise: Promise<unknown> }
	>();

	private suspended = false;

	constructor(db: Database) {
		this.db = db;
		this.markOrphanedJobs();
	}

	/**
	 * Mark jobs that were still "running" when the daemon last shut down.
	 * Jobs with stored goal_options are marked pending so they can be re-queued.
	 * Jobs without options are marked failed (cannot be resumed).
	 */
	private markOrphanedJobs(): void {
		const now = new Date().toISOString();
		// Can resume: options are stored AND the type is one `createGoal` can
		// rebuild. Resumption is driven per connected account, so a job whose
		// type is not a goal — a fleet operation, a batch — would sit `pending`
		// for ever, and a client polling it would never see a terminal state.
		this.db.run(
			`UPDATE jobs SET status = 'pending', completed_at = ?
			 WHERE status = 'running' AND goal_options IS NOT NULL AND goal_type IN (${RESUMABLE_TYPES.map(() => "?").join(", ")})`,
			[now, ...RESUMABLE_TYPES],
		);
		this.db.run(
			`UPDATE jobs SET status = 'failed', completed_at = ?, error = ?
			 WHERE status = 'running' AND goal_type IN (${[...NOT_REPEATABLE].map(() => "?").join(", ")})`,
			[now, OUTCOME_UNKNOWN, ...NOT_REPEATABLE],
		);
		// Everything else terminates now, saying what actually happened rather
		// than leaving a caller to poll a row nothing will ever advance.
		this.db.run(
			`UPDATE jobs SET status = 'failed', completed_at = ?, error = ?
			 WHERE status = 'running'`,
			[now, "Daemon restarted before job completed"],
		);
	}

	/**
	 * Stop every running job for a shutdown, resolving once they have settled.
	 * One that can be resumed keeps its "running" row unless it still manages to
	 * succeed, which is what makes the next daemon run it again. The rest record
	 * how they ended.
	 */
	async suspend(): Promise<void> {
		this.suspended = true;
		const executions = [...this.jobExecution.values()];
		for (const { controller } of executions) controller.abort();
		await Promise.all(executions.map(({ promise }) => promise.catch(() => {})));
	}

	/** Whether an unsuccessful end should be left for the next daemon to redo. */
	private leftForResume(jobId: string): boolean {
		return this.suspended && RESUMABLE_TYPES.includes(this.get(jobId)?.goalType ?? "");
	}

	/**
	 * Fail the jobs still waiting to be resumed, because their accounts never
	 * connected. Left pending they would never end for whoever polls them, and
	 * would run at some restart much later. Returns how many there were.
	 */
	failStranded(): number {
		return this.db.run(
			`UPDATE jobs SET status = 'failed', completed_at = ?, error = ? WHERE status = 'pending'`,
			[
				new Date().toISOString(),
				"The account was not connected after setpoint restarted, so the job was not resumed",
			],
		).changes;
	}

	/**
	 * Delete up to `limit` finished jobs (completed or failed) submitted before
	 * `cutoff`, and return how many went. Pending and running
	 * jobs are never touched, whatever their age. Bounded per call so a large
	 * backlog is cleared in short statements rather than one long one that
	 * would hold the database — and, with a synchronous driver, the event loop.
	 */
	pruneFinishedBefore(cutoff: Date, limit: number): number {
		return this.db.run(
			`DELETE FROM jobs WHERE rowid IN (
				SELECT rowid FROM jobs
				WHERE status IN ('completed', 'failed') AND submitted_at < ?
				LIMIT ?
			)`,
			[cutoff.toISOString(), limit],
		).changes;
	}

	/** Create a new job record in "running" state and return it. */
	create(accountId: string, goalType?: string, goalOptions?: unknown): JobRecord {
		const jobId = randomBytes(8).toString("hex");
		const submittedAt = new Date().toISOString();
		const optionsJson = goalOptions !== undefined ? JSON.stringify(goalOptions) : null;
		this.db.run(
			`INSERT INTO jobs (job_id, account_id, goal_type, goal_options, submitted_at, status)
			 VALUES (?, ?, ?, ?, ?, 'running')`,
			[jobId, accountId, goalType ?? null, optionsJson, submittedAt],
		);
		this.runningJobs.set(jobId, accountId);
		const record: JobRecord = { jobId, accountId, submittedAt, status: "running" };
		if (goalType !== undefined) record.goalType = goalType;
		if (goalOptions !== undefined) record.goalOptions = goalOptions;
		return record;
	}

	/** Look up a job by ID. Returns undefined if not found. */
	get(jobId: string): JobRecord | undefined {
		const row = this.db.query<JobRow, [string]>("SELECT * FROM jobs WHERE job_id = ?").get(jobId);
		return row ? rowToRecord(row) : undefined;
	}

	/** Register abort controller and progress ref for a running job. */
	registerExecution(
		jobId: string,
		controller: AbortController,
		progress: ProgressRef,
		promise: Promise<unknown>,
	): void {
		this.jobExecution.set(jobId, { controller, progress, promise });
	}

	/** Get the execution info (controller, progress) for a running job. */
	getExecution(
		jobId: string,
	): { controller: AbortController; progress: ProgressRef; promise: Promise<unknown> } | undefined {
		return this.jobExecution.get(jobId);
	}

	/**
	 * Cancel a running job by its own id, whatever account it belongs to.
	 *
	 * `forceReleaseAccount` reaches jobs through the account they run on, which
	 * covers goals and fleet operations. A batch spans accounts and records a
	 * synthetic owner, so it is reachable only this way — without it a batch of
	 * forty ships could not be stopped by anything once submitted.
	 *
	 * Returns false if the job is unknown or already finished.
	 */
	abort(jobId: string): boolean {
		const execution = this.jobExecution.get(jobId);
		if (execution === undefined) {
			// Interrupted by a restart and not resumed yet: cancel the resumption.
			return (
				this.db.run(
					`UPDATE jobs SET status = 'failed', completed_at = ?, error = ?
					 WHERE job_id = ? AND status = 'pending'`,
					[new Date().toISOString(), ABORTED_BY_USER, jobId],
				).changes > 0
			);
		}
		execution.controller.abort();
		this.fail(jobId, ABORTED_BY_USER);
		this.jobExecution.delete(jobId);
		this.runningJobs.delete(jobId);
		return true;
	}

	/** Get the execution info for a running job on a given account. */
	getExecutionForAccount(
		accountId: string,
	): { controller: AbortController; progress: ProgressRef; promise: Promise<unknown> } | undefined {
		for (const [jobId, aid] of this.runningJobs.entries()) {
			if (aid === accountId) return this.jobExecution.get(jobId);
		}
		return undefined;
	}

	/** Mark a job as completed with its result. */
	/**
	 * Record a successful result — unless the job already reached a terminal
	 * state. An aborted job's work keeps running until its own awaits unwind, so
	 * without the status guard a job an operator just released would flip back
	 * to "completed / succeeded" minutes later and report success.
	 */
	complete(jobId: string, result: GoalResult): void {
		if (!result.success && this.leftForResume(jobId)) return;
		this.db.run(
			`UPDATE jobs SET status = 'completed', completed_at = ?, result = ?
			 WHERE job_id = ? AND status = 'running'`,
			[new Date().toISOString(), JSON.stringify(result), jobId],
		);
		this.runningJobs.delete(jobId);
		this.jobExecution.delete(jobId);
	}

	/** Mark a job failed. Same terminal-state guard as `complete`. */
	fail(jobId: string, error: string): void {
		if (this.leftForResume(jobId)) return;
		this.db.run(
			`UPDATE jobs SET status = 'failed', completed_at = ?, error = ?
			 WHERE job_id = ? AND status = 'running'`,
			[new Date().toISOString(), error, jobId],
		);
		this.runningJobs.delete(jobId);
		this.jobExecution.delete(jobId);
	}

	/** Mark a pending job as running again so it can be re-executed. */
	requeue(jobId: string): void {
		const job = this.get(jobId);
		this.db.run("UPDATE jobs SET status = 'running', completed_at = NULL WHERE job_id = ?", [
			jobId,
		]);
		if (job) this.runningJobs.set(jobId, job.accountId);
	}

	/** Returns true if there is a running job for the given account. */
	isRunning(accountId: string): boolean {
		for (const aid of this.runningJobs.values()) {
			if (aid === accountId) return true;
		}
		return false;
	}

	/** Get the running job record for an account, if any. */
	getRunningJob(accountId: string): JobRecord | undefined {
		for (const [jobId, aid] of this.runningJobs.entries()) {
			if (aid === accountId) return this.get(jobId);
		}
		return undefined;
	}

	/**
	 * Force-fail all running jobs for the given account.
	 * Returns the number of jobs that were cleared.
	 */
	failAllRunning(accountId: string): number {
		const toFail: string[] = [];
		for (const [jobId, aid] of this.runningJobs) {
			if (aid === accountId) toFail.push(jobId);
		}
		for (const jobId of toFail) {
			this.fail(jobId, ABORTED_BY_USER);
		}
		return toFail.length;
	}

	/** Return all pending jobs for the given account (jobs interrupted by a daemon restart). */
	listPendingForAccount(accountId: string): JobRecord[] {
		const rows = this.db
			.query<JobRow, [string]>(
				"SELECT * FROM jobs WHERE account_id = ? AND status = 'pending' ORDER BY submitted_at ASC, rowid ASC",
			)
			.all(accountId);
		return rows.map(rowToRecord);
	}

	/** Return the most recent N jobs for an account, newest first. */
	listByAccount(accountId: string, limit: number): JobRecord[] {
		const rows = this.db
			.query<JobRow, [string, number]>(
				"SELECT * FROM jobs WHERE account_id = ? ORDER BY submitted_at DESC LIMIT ?",
			)
			.all(accountId, limit);
		return rows.map(rowToRecord);
	}
}
