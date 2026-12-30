/**
 * Pulls a ship setpoint is driving out of a POI hazard.
 *
 * Game v0.687.0 added POI hazards: radiation, tidal shear and others take a
 * share of hull every tick a ship stays undocked at the POI, or on each mining
 * action, and the ship is lost at zero hull. A setpoint mining loop at a
 * hazardous belt would otherwise mine until the ship died.
 *
 * On each `hazard_warning`, the account's `HazardModeStore` setting decides:
 * `"external"` never acts; `"tolerate"` acts only once hull falls below its
 * floor; `"retreat"` (the default) acts on the first warning. Acting means
 * stopping whatever setpoint is running on the ship and docking at a station.
 *
 * Three cases are left alone in every mode:
 * - No setpoint work on the ship. Someone else is driving it, and moving a
 *   ship out from under its own driver is the double-driver failure this
 *   daemon avoids everywhere else.
 * - The ship is in combat. The combat response already owns it.
 * - A retreat is already under way.
 *
 * The retreat flies the stopped loop's caller-supplied routes, if it had any,
 * as combat recovery does. The stopped loop is not restarted: it would take
 * the ship straight back to the hazard. While the retreat runs it is registered as the account's
 * executing goal (`hazard-retreat`), so a goal or loop submitted meanwhile is
 * refused as busy rather than steering the ship back in.
 *
 * A retreat that cannot reach the loop's own station tries the nearest safe
 * station in the system, then any hazard-free POI there. One that still fails,
 * or that a battle cuts short, is remembered: setpoint stopped the ship's work
 * and so still owes it a way out, and each later warning tries again until the
 * ship is clear, an operator aborts the retreat, or the warnings stop.
 */

import type {
	CombatEnvelope,
	HazardRetreatPayload,
	NotificationPayloads,
	Routes,
} from "@setpoint/protocol";
import type { LibAccountManager } from "../accounts/lib-manager.js";
import type { LibManagedAccount } from "../accounts/lib-types.js";
import { withAccountLogging } from "../accounts/log-subject.js";
import { type GoalResult, failed } from "../dispatcher/goals.js";
import { LibPrepareAtStation } from "../dispatcher/lib-compounds/prepare-at-station.js";
import { type LibGoalContext, makeLibGoalContext } from "../dispatcher/lib-goal-context.js";
import { LibGoToPoi } from "../dispatcher/lib-primitives/go-to-poi.js";
import {
	type AccountReleaseDeps,
	type ExecutingGoalEntry,
	forceReleaseAccount,
	releaseExecutingGoal,
} from "../server/account-release.js";
import type { EventBuffer } from "../state/event-buffer.js";
import { runAbortable } from "../util/aborted-work.js";
import { errorMessage } from "../util/errors.js";
import { createLogger } from "../util/logger.js";
import { type RecoveryTarget, resolveRecoveryTarget } from "./combat-recovery.js";
import type { HazardModeStore } from "./hazard-mode-store.js";

const log = createLogger("hazard-reactor");

/**
 * How long an unfinished retreat is remembered without a warning. The game
 * warns every tick a ship is taking damage, so a gap this long means it left.
 */
const UNFINISHED_RETREAT_TTL_MS = 120_000;

/** A retreat still owed to a ship setpoint stopped in a hazard. */
interface UnfinishedRetreat {
	loopType: string | undefined;
	loopOptions: Record<string, unknown> | undefined;
	goalType: string | undefined;
	lastWarningAt: number;
}

export type HazardWarning = NotificationPayloads["hazard_warning"];

export interface HazardReactorDeps extends AccountReleaseDeps {
	manager: LibAccountManager;
	combatEventsStore: EventBuffer<CombatEnvelope>;
	hazardModeStore: HazardModeStore;
	/** Whether the combat response currently owns this account. */
	isInCombat?: (playerId: string) => boolean;
	/** Moves the ship to the chosen station and docks. Defaults to `retreatTo`; injectable for tests. */
	retreat?: (ctx: LibGoalContext, target: RecoveryTarget) => Promise<GoalResult>;
	/** Moves the ship to a hazard-free POI when no station will do. Defaults to `LibGoToPoi`. */
	leave?: (ctx: LibGoalContext, poiId: string) => Promise<GoalResult>;
	now?: () => number;
}

/** Dock at the target, without the refuel and repair a full prepare would add — get out first. */
export function retreatTo(ctx: LibGoalContext, target: RecoveryTarget): Promise<GoalResult> {
	return new LibPrepareAtStation({ ...target, refuel: false, repair: false }).execute(ctx);
}

/** A POI from `get_system`, narrowed to what choosing a safe station reads. */
interface SystemPoi {
	id: string;
	base_id?: string | undefined;
	base_type?: string | undefined;
	hazard?: unknown;
	position?: { x: number; y: number } | undefined;
}

export class HazardReactor {
	private readonly retreating = new Set<string>();
	private readonly unfinished = new Map<string, UnfinishedRetreat>();

	constructor(private readonly deps: HazardReactorDeps) {}

	/** Whether a hazard retreat is running on this account. */
	isRetreating(playerId: string): boolean {
		return this.retreating.has(playerId);
	}

	/** React to one hazard warning. Returns at once; any retreat runs in the background. */
	handle(playerId: string, warning: HazardWarning): void {
		const setting = this.deps.hazardModeStore.get(playerId);
		if (setting.mode === "external") return;

		const hullPct = warning.max_hull > 0 ? (warning.hull / warning.max_hull) * 100 : 0;
		if (setting.mode === "tolerate" && hullPct >= setting.minHullPct) return;
		const now = this.deps.now?.() ?? Date.now();
		let owed = this.unfinished.get(playerId);
		if (owed && now - owed.lastWarningAt > UNFINISHED_RETREAT_TTL_MS) {
			this.unfinished.delete(playerId);
			owed = undefined;
		}
		if (owed) owed.lastWarningAt = now;
		if (this.retreating.has(playerId)) return;
		if (this.deps.isInCombat?.(playerId) === true) return;

		const loopStatus = this.deps.loopManager.getStatus(playerId);
		const syncGoal = this.deps.executingGoals.get(playerId);
		const runningJob = this.deps.jobManager.getRunningJob(playerId);
		const working = loopStatus?.running === true || syncGoal !== undefined || !!runningJob;
		if (!working && !owed) return;

		const loopType = loopStatus?.running ? loopStatus.type : working ? undefined : owed?.loopType;
		const loopOptions = loopStatus?.running
			? (loopStatus.options as Record<string, unknown>)
			: working
				? undefined
				: owed?.loopOptions;
		const goalType =
			syncGoal?.goalType ?? runningJob?.goalType ?? (working ? undefined : owed?.goalType);
		const payload: HazardRetreatPayload = {
			hazard: { type: warning.hazard.type, severity: warning.hazard.severity },
			hull: warning.hull,
			maxHull: warning.max_hull,
			previousLoopType: loopType,
			previousGoalType: goalType,
		};
		this.unfinished.set(playerId, { loopType, loopOptions, goalType, lastWarningAt: now });

		this.retreating.add(playerId);
		void this.retreat(playerId, payload, hullPct, loopType, loopOptions).finally(() => {
			this.retreating.delete(playerId);
		});
	}

	private async retreat(
		playerId: string,
		payload: HazardRetreatPayload,
		hullPct: number,
		loopType: string | undefined,
		loopOptions: Record<string, unknown> | undefined,
	): Promise<void> {
		const stopped = payload.previousLoopType
			? `the ${payload.previousLoopType} loop`
			: `the ${payload.previousGoalType ?? "running"} goal`;
		log.warn(
			`[${playerId}] Hazard ${payload.hazard.type} (severity ${payload.hazard.severity}) with hull at ${Math.round(hullPct)}% — stopping ${stopped} and retreating to a station`,
		);
		forceReleaseAccount(this.deps, playerId);
		this.record(playerId, "hazard_retreat_started", payload);

		// Registered before the retreat issues its first command, so nothing can
		// slip a loop or goal onto the ship in between.
		const controller = new AbortController();
		let finish = (): void => {};
		const entry: ExecutingGoalEntry = {
			goalType: "hazard-retreat",
			startedAt: new Date().toISOString(),
			controller,
			progress: { goalType: "hazard-retreat", completedSteps: [], remainingSteps: [] },
			promise: new Promise<void>((resolve) => {
				finish = resolve;
			}),
		};
		this.deps.executingGoals.set(playerId, entry);
		// Combat stops a retreat that is still needed once the battle is over.
		// Any other abort is an operator taking the ship.
		controller.signal.addEventListener("abort", () => {
			if (this.deps.isInCombat?.(playerId) !== true) this.unfinished.delete(playerId);
		});
		try {
			await withAccountLogging(
				() => this.mustResolve(playerId),
				() =>
					runAbortable(controller.signal, () =>
						this.dock(playerId, payload, loopType, loopOptions, controller.signal),
					),
			);
		} finally {
			finish();
			releaseExecutingGoal(this.deps.executingGoals, playerId, entry);
		}
	}

	private async dock(
		playerId: string,
		payload: HazardRetreatPayload,
		loopType: string | undefined,
		loopOptions: Record<string, unknown> | undefined,
		signal: AbortSignal,
	): Promise<void> {
		try {
			// Fly the stopped loop's own routes, if it had any. The caller chose
			// them to keep this ship out of somewhere — leaving a hazard by way of
			// a leviathan's system would trade one danger for another.
			const routes = loopOptions?.["routes"] as Routes | undefined;
			const ctx = makeLibGoalContext(() => this.mustResolve(playerId), signal, {
				routeFor: (targetSystemId) => routes?.[targetSystemId],
			});
			const hazardPoiId = ctx.state.location?.poi_id;
			const failures: string[] = [];
			let tried: RecoveryTarget | undefined;

			const dockAt = async (target: RecoveryTarget): Promise<boolean> => {
				tried = target;
				const result = await this.attempt(() => (this.deps.retreat ?? retreatTo)(ctx, target));
				if (!result.success) {
					failures.push(`${target.baseId}: ${result.message}`);
					return false;
				}
				log.info(`[${playerId}] Hazard retreat docked at ${target.baseId}`);
				this.unfinished.delete(playerId);
				this.record(playerId, "hazard_retreat_completed", {
					...payload,
					target,
					message: result.message,
				});
				return true;
			};
			// Another try is only for a ship still sitting in the hazard: one that
			// got under way before failing is already out of it.
			const stillThere = (): boolean =>
				!signal.aborted && ctx.state.location?.poi_id === hazardPoiId;

			const own = resolveRecoveryTarget(loopType, loopOptions);
			if (own && (await dockAt(own))) return;
			if (stillThere()) {
				const { station, poiId } = await this.safePlaces(this.mustResolve(playerId));
				if (station && station.baseId !== own?.baseId && (await dockAt(station))) return;
				if (!station) failures.push("no safe station found in this system");
				if (poiId !== undefined && stillThere()) {
					const result = await this.attempt(() =>
						(this.deps.leave ?? ((c, id) => new LibGoToPoi(id).execute(c)))(ctx, poiId),
					);
					if (result.success) {
						const message = `Moved to hazard-free ${poiId}, not docked (${failures.join("; ")})`;
						log.warn(`[${playerId}] Hazard retreat: ${message}`);
						this.unfinished.delete(playerId);
						this.record(playerId, "hazard_retreat_completed", { ...payload, message });
						return;
					}
					failures.push(`${poiId}: ${result.message}`);
				}
			}
			const message = failures.join("; ");
			log.warn(`[${playerId}] Hazard retreat failed: ${message}`);
			this.record(playerId, "hazard_retreat_failed", {
				...payload,
				...(tried ? { target: tried } : {}),
				message,
			});
		} catch (err) {
			const message = errorMessage(err);
			log.warn(`[${playerId}] Hazard retreat failed: ${message}`);
			this.record(playerId, "hazard_retreat_failed", { ...payload, message });
		}
	}

	/** Run one way out, turning a thrown error into a failed result so the next can be tried. */
	private async attempt(run: () => Promise<GoalResult>): Promise<GoalResult> {
		try {
			return await run();
		} catch (err) {
			return failed(errorMessage(err), 0);
		}
	}

	/**
	 * Where in the current system a ship can get clear of its hazard: the
	 * closest station with no hazard of its own, and the closest hazard-free
	 * POI of any kind. Nearest by POI position when the system reports
	 * positions, otherwise the first listed.
	 */
	private async safePlaces(
		account: LibManagedAccount,
	): Promise<{ station?: RecoveryTarget | undefined; poiId?: string | undefined }> {
		const systemId = account.state.location?.system_id;
		if (!systemId) return {};
		const result = await account.commands.spacemolt.get_system();
		const content = result.structuredContent;
		if (!content || !("system" in content)) return {};
		const pois = content.system.pois as unknown as SystemPoi[];
		const hereId = account.state.location?.poi_id;
		const here = pois.find((p) => p.id === hereId)?.position;
		const distance = (p: SystemPoi): number =>
			here && p.position ? Math.hypot(p.position.x - here.x, p.position.y - here.y) : 0;
		const safe = pois
			.filter((p) => p.hazard === undefined && p.id !== hereId)
			.sort((a, b) => distance(a) - distance(b));
		const station = safe.find(
			(p): p is SystemPoi & { base_id: string } =>
				p.base_type === "station" && typeof p.base_id === "string",
		);
		return {
			station: station ? { systemId, poiId: station.id, baseId: station.base_id } : undefined,
			poiId: safe[0]?.id,
		};
	}

	private record(
		playerId: string,
		type: "hazard_retreat_started" | "hazard_retreat_completed" | "hazard_retreat_failed",
		payload: HazardRetreatPayload,
	): void {
		this.deps.combatEventsStore.record(playerId, {
			receivedAt: new Date().toISOString(),
			type,
			payload,
		});
	}

	private mustResolve(playerId: string): LibManagedAccount {
		const account = this.deps.manager.getByPlayerId(playerId);
		if (!account) throw new Error(`Account ${playerId} is no longer connected`);
		return account;
	}
}
