import { request as httpsRequest } from "node:https";
import type { LookupAddress } from "node:dns";

import { PublicNetwork } from "../../shared/public-network.ts";
import { bridgeConfiguration } from "../config.ts";

type DownloadResult = { bytes: Buffer; redirect?: never } | { bytes?: never; redirect: string };

export class RemoteMedia {
	static async download(rawUrl: string, maximumBytes: number): Promise<Buffer> {
		let url = new URL(rawUrl);
		const signal = AbortSignal.timeout(bridgeConfiguration.downloadTimeoutMilliseconds);

		for (let redirectCount = 0; redirectCount <= bridgeConfiguration.maximumRedirects; redirectCount++) {
			if (url.protocol !== "https:" || url.username || url.password) throw new Error("Remote media requires an HTTPS URL without credentials.");
			const address = await PublicNetwork.resolve(url.hostname, signal);
			const result = await RemoteMedia.request(url, address, maximumBytes, signal);
			if (result.bytes) return result.bytes;
			if (redirectCount === bridgeConfiguration.maximumRedirects) throw new Error("Remote media exceeded the redirect limit.");
			url = new URL(result.redirect, url);
		}

		throw new Error("Remote media could not be downloaded.");
	}

	private static request(url: URL, address: LookupAddress, maximumBytes: number, signal: AbortSignal): Promise<DownloadResult> {
		return new Promise((resolve, reject) => {
			const request = httpsRequest(url, {
				family: address.family,
				lookup: (_hostname, options, callback) => {
					if (typeof options === "object" && options !== null && "all" in options && options.all) {
						(callback as (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void)(null, [{ address: address.address, family: address.family }]);
						return;
					}
					(callback as (error: NodeJS.ErrnoException | null, address: string, family: number) => void)(null, address.address, address.family);
				},
				signal
			}, (response) => {
				void (async () => {
					const status = response.statusCode ?? 0;
					if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
						response.destroy();
						return { redirect: response.headers.location };
					}
					if (status < 200 || status >= 300) {
						response.destroy();
						throw new Error(`Remote media request failed (${status}).`);
					}

					const declaredLength = Number(response.headers["content-length"]);
					if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
						response.destroy();
						throw new Error(`Remote media exceeds the ${maximumBytes}-byte limit.`);
					}

					const chunks: Buffer[] = [];
					let length = 0;
					for await (const chunk of response) {
						const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
						length += bytes.length;
						if (length > maximumBytes) {
							response.destroy();
							throw new Error(`Remote media exceeds the ${maximumBytes}-byte limit.`);
						}
						chunks.push(bytes);
					}
					return { bytes: Buffer.concat(chunks, length) };
				})().then(resolve, reject);
			});
			request.on("error", reject);
			request.end();
		});
	}
}
