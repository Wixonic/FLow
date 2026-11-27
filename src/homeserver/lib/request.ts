import { randomUUID } from "node:crypto";
import { isIP } from "node:net";

import { configuration } from "../config.ts";

import type { Client } from "../components/client.ts";
import type { Method } from "./route.ts";

export interface HomeserverRequest extends Request {
	readonly id: string;

	readonly path: string;

	readonly method: Method;

	client: Client | undefined;
};

export class HomeserverRequestAugmentation {
	private static readonly augmentedRequests = new WeakSet<Request>();

	static augment(request: Request): HomeserverRequest {
		if (HomeserverRequestAugmentation.augmentedRequests.has(request)) return request as HomeserverRequest;

		const path = new URL(request.url).pathname;
		const method = request.method.toUpperCase() as Method;

		const headerIdentifier = request.headers.get("x-request-id");
		const id = headerIdentifier && configuration.request.identifierPattern.test(headerIdentifier) ? headerIdentifier : randomUUID();

		let client: Client | undefined;

		Object.defineProperties(request, {
			id: {
				enumerable: true,
				get: () => id
			},
			path: {
				enumerable: true,
				get: () => path
			},
			method: {
				enumerable: true,
				get: () => method
			},
			client: {
				enumerable: true,
				get: () => client,
				set: (value: Client | undefined) => {
					client = value;
				}
			}
		});

		HomeserverRequestAugmentation.augmentedRequests.add(request);

		return request as HomeserverRequest;
	};

	static getClientAddress(request: HomeserverRequest): string {
		if (!configuration.rateLimiting.trustClientAddressHeader) return "unknown";

		const injected = request.headers.get("x-client-ip");

		if (!injected) return "unknown";

		const normalized = HomeserverRequestAugmentation.normalizeAddress(injected);

		return isIP(normalized) === 0 ? "unknown" : normalized;
	};

	private static normalizeAddress(address: string): string {
		return address.trim().replace(/^::ffff:/i, "");
	};
};