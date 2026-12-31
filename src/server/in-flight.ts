/**
 * The mutating requests being worked on right now, so a handover can wait for
 * them while the port is still open. A raw mutation is answered only once the
 * game has run it: a tick for most, the whole transit for a jump.
 */
export class InFlightRequests {
	private readonly requests = new Set<{ label: string }>();
	private readonly waiting = new Set<() => void>();

	/** Run `work`, counting it as in flight until it settles. */
	async track<T>(label: string, work: () => Promise<T>): Promise<T> {
		const entry = { label };
		this.requests.add(entry);
		try {
			return await work();
		} finally {
			this.requests.delete(entry);
			if (this.requests.size === 0) {
				for (const resolve of this.waiting) resolve();
				this.waiting.clear();
			}
		}
	}

	/** Resolves once nothing is in flight. */
	settled(): Promise<void> {
		if (this.requests.size === 0) return Promise.resolve();
		return new Promise((resolve) => this.waiting.add(resolve));
	}

	labels(): string[] {
		return [...this.requests].map(({ label }) => label);
	}
}
