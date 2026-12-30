import type { UninstallModResponse } from "@spacemolt/lib";
import { createLogger } from "../../util/logger.js";
import type { GoalResult } from "../goals.js";
import { alreadySatisfied, failed, succeeded } from "../goals.js";
import type { LibGoal, LibGoalContext } from "../lib-goal-context.js";

const log = createLogger("goal:uninstall-mod");

export interface UninstallModOptions {
	moduleId: string;
}

/**
 * Uninstall a module from the current ship.
 *
 * Already satisfied if the module is not installed.
 * Prerequisites: must be docked at a station.
 */
export class LibUninstallMod implements LibGoal {
	readonly name = "uninstall-mod";
	private readonly options: UninstallModOptions;

	constructor(options: UninstallModOptions) {
		this.options = options;
	}

	async execute(ctx: LibGoalContext): Promise<GoalResult> {
		if (!ctx.state.location?.docked_at) {
			return failed("Cannot uninstall mod: must be docked at a station", 0);
		}

		// Check if actually installed
		const modules = ctx.state.modules;
		if (modules && Array.isArray(modules)) {
			const installed = modules.find(
				(m: Record<string, unknown>) => m["module_id"] === this.options.moduleId,
			);
			if (!installed) {
				const sameType = modules
					.filter((m: Record<string, unknown>) => m["type_id"] === this.options.moduleId)
					.map((m: Record<string, unknown>) => String(m["module_id"]));
				if (sameType.length > 0) {
					return failed(
						`"${this.options.moduleId}" is a module type. Give the module_id of the one to remove: ${sameType.join(", ")}`,
						0,
					);
				}
				return alreadySatisfied(`Module ${this.options.moduleId} is not installed`);
			}
		}

		log.info(`Uninstalling module: ${this.options.moduleId}`);
		const response = await ctx.account.commands.spacemolt.uninstall_mod({
			id: this.options.moduleId,
		});
		const result = response.delta.details as UninstallModResponse | undefined;

		log.info(`Uninstalled module ${result?.module_id}`);

		return succeeded(`Uninstalled module ${result?.module_id}`, 1);
	}
}
