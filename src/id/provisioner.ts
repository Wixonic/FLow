import { InternalApiClient } from "../shared/internal-client.ts";

import type { MatrixProvisioner } from "./accounts.ts";

export interface HttpMatrixProvisionerOptions {
	readonly baseUrl: string;
	readonly secret: string;
	readonly timeoutMs?: number;
}

// Calls the homeserver loopback internal API, signing requests with the same HMAC scheme as the Discord bridge.
export class HttpMatrixProvisioner implements MatrixProvisioner {
	private readonly client: InternalApiClient;

	constructor(options: HttpMatrixProvisionerOptions) {
		this.client = new InternalApiClient(options.baseUrl, options.secret, options.timeoutMs);
	}

	async ensureLocalUser(input: { localpart: string; displayName: string }): Promise<{ created: boolean }> {
		const result = await this.client.request<{ created?: unknown }>("POST", "/internal/id/users", { localpart: input.localpart, display_name: input.displayName });
		return { created: result.created === true };
	}
}
