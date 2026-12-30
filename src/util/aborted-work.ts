import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Lets the layer that sends commands know whose work it is sending for.
 *
 * A command can wait minutes before it goes out: for a reconnect, an IP block,
 * a rate limit or a handover. If the goal behind it is aborted meanwhile, the
 * ship may already belong to something else, and the abandoned command must
 * not be sent. Goals check their own signal between steps, but only
 * `GameCallGate` sees a command that is already waiting.
 */
const currentSignal = new AsyncLocalStorage<AbortSignal>();

/** Run a goal or loop so that nothing it sends goes out once `signal` aborts. */
export function runAbortable<T>(signal: AbortSignal | undefined, work: () => T): T {
	return signal === undefined ? work() : currentSignal.run(signal, work);
}

/** The abort signal of the goal or loop this code runs for, if any. */
export function workSignal(): AbortSignal | undefined {
	return currentSignal.getStore();
}

/** A command not sent because the work it belonged to was aborted first. */
export class WorkAbortedError extends Error {
	constructor() {
		super("Not sent: the work this command belonged to was aborted");
		this.name = "WorkAbortedError";
	}
}
