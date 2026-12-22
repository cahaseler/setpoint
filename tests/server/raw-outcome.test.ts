import { describe, expect, test } from "bun:test";
import { ConnectionClosedError, SpacemoltError } from "@spacemolt/lib";
import { rawFailureOutcome } from "../../src/server/raw-outcome.js";

describe("rawFailureOutcome", () => {
	test("a game error is a refusal", () => {
		expect(rawFailureOutcome(new SpacemoltError("not_docked", "Dock first"))).toBe("refused");
	});

	test("only a refusal to send counts as not sent", () => {
		for (const message of [
			"cannot send on a closed socket",
			"cannot send: account is reconnecting",
		]) {
			expect(rawFailureOutcome(new ConnectionClosedError(message))).toBe("not_sent");
		}
	});

	test("a connection lost with the call in flight is unknown, however it is worded", () => {
		for (const message of [
			"WebSocket connection closed",
			"account is reconnecting",
			"account was closed",
		]) {
			expect(rawFailureOutcome(new ConnectionClosedError(message))).toBe("unknown");
		}
	});

	test("a timeout, an unusable answer or an unrecognised error is unknown", () => {
		for (const code of ["mutation_timeout", "connect_timeout", "invalid_response"]) {
			expect(rawFailureOutcome(new SpacemoltError(code, "x"))).toBe("unknown");
		}
		expect(rawFailureOutcome(new Error("boom"))).toBe("unknown");
	});
});
