/**
 * Preloaded for every test run (see bunfig.toml). Tests must never reach the
 * real game server, so a request that isn't faked fails at once instead of
 * quietly depending on the network.
 */
const realFetch = globalThis.fetch;

globalThis.fetch = Object.assign(
	(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
		const url = input instanceof Request ? input.url : String(input);
		if (new URL(url, "http://localhost").hostname.endsWith("spacemolt.com")) {
			return Promise.reject(new Error(`Test tried to reach the game server: ${url}`));
		}
		return realFetch(input, init);
	},
	realFetch,
);
