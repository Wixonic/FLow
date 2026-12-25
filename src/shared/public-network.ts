import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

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

export class PublicNetwork {
	static normalizeHostname(hostname: string): string {
		return hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
	}

	static isLocalHostname(hostname: string): boolean {
		const normalized = PublicNetwork.normalizeHostname(hostname);
		return normalized === "localhost" || normalized.endsWith(".localhost");
	}

	static isPrivateAddress(address: string): boolean {
		const version = isIP(address);
		if (version === 4) return blockedIpv4.check(address, "ipv4");
		if (version !== 6) return true;

		const normalized = address.toLowerCase();
		const mappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
		if (mappedDotted?.[1]) return PublicNetwork.isPrivateAddress(mappedDotted[1]);

		const mappedHexadecimal = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
		if (mappedHexadecimal?.[1] && mappedHexadecimal[2]) {
			const high = Number.parseInt(mappedHexadecimal[1], 16);
			const low = Number.parseInt(mappedHexadecimal[2], 16);
			return PublicNetwork.isPrivateAddress(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
		}

		return blockedIpv6.check(normalized, "ipv6");
	}

	static async resolve(hostname: string, signal: AbortSignal): Promise<LookupAddress> {
		const normalized = PublicNetwork.normalizeHostname(hostname);
		if (!normalized || PublicNetwork.isLocalHostname(normalized)) throw new Error("Local hosts are not allowed.");
		signal.throwIfAborted();

		const version = isIP(normalized);
		if (version !== 0) {
			if (PublicNetwork.isPrivateAddress(normalized)) throw new Error("Private addresses are not allowed.");
			return { address: normalized, family: version };
		}

		let abort: (() => void) | undefined;
		try {
			const addresses = await Promise.race([
				lookup(normalized, { all: true, verbatim: true }),
				new Promise<never>((_resolve, reject) => {
					abort = () => reject(signal.reason);
					signal.addEventListener("abort", abort, { once: true });
					if (signal.aborted) abort();
				})
			]);
			if (addresses.length === 0 || addresses.some((address) => PublicNetwork.isPrivateAddress(address.address))) throw new Error("The host does not resolve exclusively to public addresses.");
			return addresses[0]!;
		} finally {
			if (abort) signal.removeEventListener("abort", abort);
		}
	}
}
