import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { ErrorCode } from "../../shared/error.ts";
import { PublicNetwork } from "../../shared/public-network.ts";

import { configuration } from "../config.ts";
import { ErrorResponse } from "./route.ts";

export class Network {
	// Races a promise against a timeout. The losing promise keeps running
	// but its later rejection is swallowed so it cannot surface as an
	// unhandled rejection.
	static async withTimeout<T>(promise: Promise<T>, timeoutMilliseconds: number): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined;

		try {
			return await Promise.race([
				promise,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => reject(new Error("Timed out.")), timeoutMilliseconds);
				})
			]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);

			promise.catch(() => undefined);
		}
	};

	static normalizeHostname(hostname: string): string {
		return PublicNetwork.normalizeHostname(hostname);
	};

	static isLocalHostname(hostname: string): boolean {
		return PublicNetwork.isLocalHostname(hostname);
	};

	static isPrivateAddress(address: string): boolean {
		return PublicNetwork.isPrivateAddress(address);
	};

	static async assertPublicHost(rawHostname: string, context: string = "remote"): Promise<void> {
		const hostname = Network.normalizeHostname(rawHostname);

		if (hostname === "" || Network.isLocalHostname(hostname)) throw new ErrorResponse(`Local ${context} hosts are not allowed.`, {
			errcode: ErrorCode.Forbidden
		});

		if (isIP(hostname) !== 0) {
			if (Network.isPrivateAddress(hostname)) throw new ErrorResponse(`Private ${context} addresses are not allowed.`, {
				errcode: ErrorCode.Forbidden
			});

			return;
		}

		let addresses: LookupAddress[];

		try {
			// dns.lookup has no timeout of its own: a resolver that drops
			// packets would otherwise stall federation requests (and join
			// signature verification for unknown member servers) forever.
			addresses = await Network.withTimeout(lookup(hostname, {
				all: true,
				verbatim: true
			}), configuration.federation.discoveryTimeoutMilliseconds);
		} catch (error) {
			throw new ErrorResponse(`Could not resolve the ${context} host.`, {
				errcode: ErrorCode.NotFound,
				cause: error
			});
		}

		if (addresses.length === 0) throw new ErrorResponse(`Could not resolve the ${context} host.`, {
			errcode: ErrorCode.NotFound
		});

		for (const address of addresses) {
			if (Network.isPrivateAddress(address.address)) throw new ErrorResponse(`Private ${context} addresses are not allowed.`, {
				errcode: ErrorCode.Forbidden
			});
		}
	};
};
