import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

import { ErrorCode } from "../../shared/error.ts";

import { configuration } from "../config.ts";
import { ErrorResponse } from "./route.ts";

const blockedIpv4 = new BlockList();
blockedIpv4.addSubnet("0.0.0.0", 8);
blockedIpv4.addSubnet("10.0.0.0", 8);
blockedIpv4.addSubnet("100.64.0.0", 10);
blockedIpv4.addSubnet("127.0.0.0", 8);
blockedIpv4.addSubnet("169.254.0.0", 16);
blockedIpv4.addSubnet("172.16.0.0", 12);
blockedIpv4.addSubnet("192.0.0.0", 24);
blockedIpv4.addSubnet("192.0.2.0", 24);
blockedIpv4.addSubnet("192.88.99.0", 24);
blockedIpv4.addSubnet("192.168.0.0", 16);
blockedIpv4.addSubnet("198.18.0.0", 15);
blockedIpv4.addSubnet("198.51.100.0", 24);
blockedIpv4.addSubnet("203.0.113.0", 24);
blockedIpv4.addSubnet("224.0.0.0", 4);
blockedIpv4.addSubnet("240.0.0.0", 4);

const blockedIpv6 = new BlockList();
blockedIpv6.addSubnet("::", 96, "ipv6");
blockedIpv6.addSubnet("::ffff:0:0", 96, "ipv6");
blockedIpv6.addSubnet("64:ff9b::", 96, "ipv6");
blockedIpv6.addSubnet("64:ff9b:1::", 48, "ipv6");
blockedIpv6.addSubnet("100::", 64, "ipv6");
blockedIpv6.addSubnet("2001:2::", 48, "ipv6");
blockedIpv6.addSubnet("2001:10::", 28, "ipv6");
blockedIpv6.addSubnet("2001:20::", 28, "ipv6");
blockedIpv6.addSubnet("2001:db8::", 32, "ipv6");
blockedIpv6.addSubnet("2001:0::", 32, "ipv6");
blockedIpv6.addSubnet("2002::", 16, "ipv6");
blockedIpv6.addSubnet("fc00::", 7, "ipv6");
blockedIpv6.addSubnet("fe80::", 10, "ipv6");
blockedIpv6.addSubnet("fec0::", 10, "ipv6");
blockedIpv6.addSubnet("ff00::", 8, "ipv6");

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
		return hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
	};

	static isLocalHostname(hostname: string): boolean {
		const normalized = Network.normalizeHostname(hostname);

		return normalized === "localhost" || normalized.endsWith(".localhost");
	};

	static isPrivateAddress(address: string): boolean {
		const version = isIP(address);

		if (version === 4) return blockedIpv4.check(address, "ipv4");

		if (version === 6) {
			const normalized = address.toLowerCase();
			const mappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);

			if (mappedDotted?.[1]) return Network.isPrivateAddress(mappedDotted[1]);

			const mappedHexadecimal = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);

			if (mappedHexadecimal?.[1] && mappedHexadecimal[2]) {
				const high = parseInt(mappedHexadecimal[1], 16);
				const low = parseInt(mappedHexadecimal[2], 16);

				return Network.isPrivateAddress(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
			}

			return blockedIpv6.check(normalized, "ipv6");
		}

		return true;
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