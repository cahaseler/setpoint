import { describe, expect, test } from "bun:test";
import { SpacemoltError } from "@spacemolt/lib";
import { makeLibGoalContext } from "../../../src/dispatcher/lib-goal-context.js";
import { LibTowWreck, PERMANENT_PREFIX } from "../../../src/dispatcher/lib-primitives/tow-wreck.js";
import { FakeLibGoalAccount, fakeMutationResult } from "../lib-fakes.js";

describe("LibTowWreck", () => {
	test("tows wreck and succeeds", async () => {
		const account = new FakeLibGoalAccount({}, { tow: () => fakeMutationResult("tow") });
		const result = await new LibTowWreck("wreck-1").execute(makeLibGoalContext(account));
		expect(result.success).toBe(true);
		expect(result.ticksUsed).toBe(1);
		expect(account.calls[0]).toEqual({ action: "tow", params: { id: "wreck-1" } });
	});

	test("an already-towing error is satisfied only by the right wreck", async () => {
		const towing = async (wreckId: string) => {
			const account = new FakeLibGoalAccount(
				{},
				{
					tow: () => {
						throw new SpacemoltError("already_towing", "You are already towing a wreck");
					},
				},
			);
			account.refreshReturns = { player: { towing_wreck_id: wreckId } };
			return new LibTowWreck("wreck-1").execute(makeLibGoalContext(account));
		};
		expect((await towing("wreck-1")).alreadySatisfied).toBe(true);
		const other = await towing("wreck-2");
		expect(other.success).toBe(false);
		expect(other.message).toContain("already towing wreck-2");
	});

	test("does not send a tow while another wreck is attached", async () => {
		const account = new FakeLibGoalAccount({ player: { towing_wreck_id: "wreck-2" } });
		const result = await new LibTowWreck("wreck-1").execute(makeLibGoalContext(account));
		expect(result.success).toBe(false);
		expect(account.calls).toEqual([]);
	});

	test("no tow-rig module fails as a permanent precondition failure", async () => {
		const account = new FakeLibGoalAccount(
			{},
			{
				tow: () => {
					throw new SpacemoltError("no_tow_rig", "No tow-rig module fitted");
				},
			},
		);
		const result = await new LibTowWreck("wreck-1").execute(makeLibGoalContext(account));
		expect(result.success).toBe(false);
		expect(result.message).toContain(PERMANENT_PREFIX);
	});
});
