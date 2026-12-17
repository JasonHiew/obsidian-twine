import { Fetcher } from "../store/s3-client";
import { asBufferSource } from "../util/bytes";

/**
 * s3-client.ts's Fetcher over Node's built-in fetch (Node 18+). Outside
 * Obsidian there is no CORS to work around, so no requestUrl() is needed;
 * the request and the signing are the plugin's own.
 */
export function createNodeFetcher(timeoutMs = 60_000): Fetcher {
	return async (url, init) => {
		const response = await fetch(url, {
			method: init.method,
			headers: init.headers,
			body: init.body ? asBufferSource(init.body) : undefined,
			signal: AbortSignal.timeout(timeoutMs),
		});
		return {
			ok: response.ok,
			status: response.status,
			headers: {
				get: (name: string) => response.headers.get(name),
				forEach: (callback: (value: string, name: string) => void) => response.headers.forEach(callback),
			},
			arrayBuffer: () => response.arrayBuffer(),
			text: () => response.text(),
		};
	};
}
