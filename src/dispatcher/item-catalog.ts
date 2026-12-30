import { CatalogCache, httpBaseFromWs } from "@spacemolt/lib";
import { errorMessage } from "../util/errors.js";
import { createLogger } from "../util/logger.js";

const log = createLogger("item-catalog");

// setpoint never overrides the game server's WS URL (see CLAUDE.md), so this
// matches @spacemolt/lib's own default for deriving the catalog's HTTP origin.
const GAME_HTTP_BASE_URL = httpBaseFromWs("wss://game.spacemolt.com/ws/v2");

let catalogPromise: Promise<CatalogCache> | undefined;

/**
 * The game's static item catalog, fetched once per process: it doesn't change
 * without a server release. A failed fetch is not kept, so the next caller
 * tries again.
 */
export function getItemCatalog(): Promise<CatalogCache> {
	if (catalogPromise === undefined) {
		const loading = CatalogCache.load(GAME_HTTP_BASE_URL);
		catalogPromise = loading;
		loading.catch(() => {
			if (catalogPromise === loading) catalogPromise = undefined;
		});
	}
	return catalogPromise;
}

/** Test-only: clears the cached catalog so a test can control the next fetch. */
export function resetItemCatalogForTests(): void {
	catalogPromise = undefined;
}

/** Cargo space one unit of an item takes, or 1 when the catalog can't say. */
export async function itemCargoSize(itemId: string): Promise<number> {
	try {
		const item = (await getItemCatalog()).item(itemId);
		const size = item && "size" in item ? item.size : undefined;
		return typeof size === "number" && size > 0 ? size : 1;
	} catch (err) {
		log.warn(
			`Item catalog unavailable, assuming ${itemId} takes 1 cargo per unit: ${errorMessage(err)}`,
		);
		return 1;
	}
}
