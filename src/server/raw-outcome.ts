/**
 * What a failed raw call did in the game, for a caller deciding whether to
 * send it again.
 */

import type { RawFailureOutcome } from "@setpoint/protocol";
import { ConnectionClosedError, SpacemoltError } from "@spacemolt/lib";

/** Codes the lib itself raises after a request went out and no usable answer came back. */
const UNANSWERED_CODES: ReadonlySet<string> = new Set([
	"mutation_timeout",
	"connect_timeout",
	"invalid_response",
]);

/**
 * Classify a failure of `account.send()`.
 *
 * Anything not positively known is `"unknown"`. In particular the lib raises
 * most `ConnectionClosedError`s ("WebSocket connection closed", "account is
 * reconnecting", "account was closed") against requests already in flight,
 * which may have run. Only its "cannot send" ones are raised instead of
 * sending.
 */
export function rawFailureOutcome(err: unknown): RawFailureOutcome {
	if (err instanceof ConnectionClosedError) {
		return err.message.startsWith("cannot send") ? "not_sent" : "unknown";
	}
	if (err instanceof SpacemoltError) {
		return UNANSWERED_CODES.has(err.code) ? "unknown" : "refused";
	}
	return "unknown";
}
