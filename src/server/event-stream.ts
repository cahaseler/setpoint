/** Server-Sent Events plumbing shared by every stream route. */

const SSE_HEADERS: Record<string, string> = {
	"Content-Type": "text/event-stream",
	"Cache-Control": "no-cache",
	Connection: "keep-alive",
};

/**
 * How often a quiet stream sends a comment line. Bun's own `fetch` drops a
 * response that sends nothing for about five minutes, so without this every
 * quiet stream reconnected, and replayed its backlog, all day long.
 */
const KEEPALIVE_MS = 25_000;

export interface EventSink {
	/** Send one event, already serialized as JSON. Ignored once the stream is over. */
	send(json: string): void;
	/** End the stream from this side. */
	close(): void;
	readonly closed: boolean;
}

/**
 * Every open stream, so shutdown can end them. Left open they hold the HTTP
 * server's graceful stop for its whole grace period, and the port is closed to
 * everyone meanwhile.
 */
export class EventStreams {
	private readonly open = new Set<() => void>();
	private closing = false;

	constructor(private readonly keepaliveMs = KEEPALIVE_MS) {}

	/**
	 * Answer a request with an event stream. `start` sends the backlog and
	 * subscribes to what follows, returning its cleanup, which runs exactly once
	 * however the stream ends.
	 */
	respond(start: (sink: EventSink) => () => void): Response {
		const encoder = new TextEncoder();
		let end = (): void => {};
		const stream = new ReadableStream<Uint8Array>({
			start: (controller): void => {
				let closed = false;
				let cleanup: (() => void) | undefined;
				const write = (text: string): void => {
					if (!closed) controller.enqueue(encoder.encode(text));
				};
				const keepalive = setInterval(() => write(": keepalive\n\n"), this.keepaliveMs);
				end = (): void => {
					if (closed) return;
					closed = true;
					clearInterval(keepalive);
					this.open.delete(close);
					cleanup?.();
				};
				const close = (): void => {
					if (closed) return;
					end();
					controller.close();
				};
				this.open.add(close);
				// Written at once: until a byte goes out the response headers stay
				// unsent, and the caller's request looks like it is still pending.
				write(": open\n\n");
				const stop = start({
					send: (json) => write(`data: ${json}\n\n`),
					close,
					get closed(): boolean {
						return closed;
					},
				});
				if (closed) stop();
				else cleanup = stop;
				if (this.closing) close();
			},
			cancel: () => end(),
		});
		return new Response(stream, { headers: SSE_HEADERS });
	}

	/** End every open stream, and any opened from now on. */
	closeAll(): void {
		this.closing = true;
		for (const close of [...this.open]) close();
	}
}
