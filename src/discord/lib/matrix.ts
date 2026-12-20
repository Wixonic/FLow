import type { BridgeConfig } from "../config.ts";

export interface MatrixProfile {
	displayname?: string | null;
	avatar_url?: string | null;
}

export interface MatrixSync {
	next_batch?: string;
	rooms?: {
		invite?: Record<string, unknown>;
		join?: Record<string, {
			timeline?: { events?: any[] };
			state?: { events?: any[] };
			account_data?: { events?: any[] };
		}>;
	};
	[key: string]: unknown;
}

// Minimal Matrix client for the @system bot: login, long-poll /sync, join on invite, DM room creation and media download. All mirrored message writes go through the internal API instead.
export class MatrixSystemClient {
	private accessToken: string | undefined;

	private readonly config: BridgeConfig;

	constructor(config: BridgeConfig) {
		this.config = config;
	}

	get userId(): string {
		return this.config.systemUserId;
	}

	async login(password: string): Promise<void> {
		const result = await this.rawRequest<any>("POST", "/_matrix/client/v3/login", {
			type: "m.login.password",
			identifier: { type: "m.id.user", user: this.config.systemUserId },
			password,
			device_id: "FLOW_BRIDGE",
			initial_device_display_name: "FLow Bridge (Discord)"
		}, false);

		if (typeof result.access_token !== "string") throw new Error("Matrix login did not return an access token.");
		this.accessToken = result.access_token;
	}

	async sync(since: string | undefined, timeoutMilliseconds: number): Promise<MatrixSync> {
		const query = new URLSearchParams({ timeout: String(timeoutMilliseconds) });
		if (since !== undefined) query.set("since", since);
		return this.rawRequest<MatrixSync>("GET", `/_matrix/client/v3/sync?${query.toString()}`, undefined, true);
	}

	async joinRoom(roomId: string): Promise<void> {
		await this.rawRequest("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/join`, {}, true);
	}

	async fetchProfile(userId: string): Promise<MatrixProfile> {
		return this.rawRequest<MatrixProfile>("GET", `/_matrix/client/v3/profile/${encodeURIComponent(userId)}`, undefined, true);
	}

	async getDirectRoomId(userId: string): Promise<string | undefined> {
		try {
			const direct = await this.rawRequest<Record<string, string>>(
				"GET",
				`/_matrix/client/v3/user/${encodeURIComponent(this.config.systemUserId)}/account_data/m.direct`,
				undefined,
				true
			);
			return direct[userId];
		} catch {
			return undefined;
		}
	}

	async createDirectRoom(userId: string): Promise<string> {
		const result = await this.rawRequest<{ room_id: string }>("POST", "/_matrix/client/v3/createRoom", {
			preset: "trusted_private_chat",
			is_direct: true,
			invite: [userId]
		}, true);
		return result.room_id;
	}

	async downloadMedia(contentUri: string): Promise<{ bytes: Buffer; contentType: string }> {
		const match = /^mxc:\/\/([^/]+)\/(.+)$/.exec(contentUri);
		if (!match) throw new Error(`Invalid mxc URI: ${contentUri}`);

		const serverName = match[1] ?? "";
		const mediaId = match[2] ?? "";
		const response = await fetch(`${this.config.homeserverUrl}/_matrix/client/v1/media/download/${encodeURIComponent(serverName)}/${encodeURIComponent(mediaId)}`, {
			headers: this.accessToken ? { authorization: `Bearer ${this.accessToken}` } : undefined
		});

		if (!response.ok) throw new Error(`Media download failed (${response.status}).`);
		return {
			bytes: Buffer.from(await response.arrayBuffer()),
			contentType: response.headers.get("content-type") ?? "application/octet-stream"
		};
	}

	private async rawRequest<T = any>(method: string, pathname: string, body: unknown, authenticated: boolean): Promise<T> {
		let response: Response;

		try {
			response = await fetch(`${this.config.homeserverUrl}${pathname}`, {
				method,
				headers: {
					...(body !== undefined ? { "content-type": "application/json" } : {}),
					...(authenticated && this.accessToken ? { authorization: `Bearer ${this.accessToken}` } : {})
				},
				body: body === undefined ? undefined : JSON.stringify(body)
			});
		} catch (error) {
			throw new Error(
				`Could not reach the Matrix homeserver at ${this.config.homeserverUrl} (${error instanceof Error ? error.message : String(error)}). ` +
				"Is the Server/homeserver running? The default is https://api.<serverName> (production), http://localhost:3073 with CLIENT=dev. " +
				"Override with flow.homeserverUrl in src/secrets.json.",
				{ cause: error }
			);
		}

		const text = await response.text();
		let payload: any = {};
		if (text.trim() !== "") {
			try {
				payload = JSON.parse(text);
			} catch {
				payload = { error: text };
			}
		}

		if (!response.ok) throw new Error(`Matrix request ${method} ${pathname} failed (${response.status}): ${payload.error ?? text}`);
		return payload as T;
	}
}