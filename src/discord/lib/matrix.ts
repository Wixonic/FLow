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

// Minimal Matrix client for the @system bot: login, long-poll /sync, join on invite and media download. All mirrored message writes go through the internal API instead, and pairing replies are posted directly in the room chat (no DMs).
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
		// The homeserver may hold the request for the full long-poll
		// window, so the client timeout must exceed it.
		return this.rawRequest<MatrixSync>("GET", `/_matrix/client/v3/sync?${query.toString()}`, undefined, true, timeoutMilliseconds + 15_000);
	}

	async joinRoom(roomId: string): Promise<void> {
		await this.rawRequest("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/join`, {}, true);
	}

	async resolveRoomAlias(alias: string): Promise<string | undefined> {
		const result = await this.rawRequest<{ room_id?: unknown }>("GET", `/_matrix/client/v3/directory/room/${encodeURIComponent(alias)}`, undefined, true);
		return typeof result.room_id === "string" ? result.room_id : undefined;
	}

	async fetchProfile(userId: string): Promise<MatrixProfile> {
		return this.rawRequest<MatrixProfile>("GET", `/_matrix/client/v3/profile/${encodeURIComponent(userId)}`, undefined, true);
	}

	async downloadMedia(contentUri: string): Promise<{ bytes: Buffer; contentType: string }> {
		const match = /^mxc:\/\/([^/]+)\/(.+)$/.exec(contentUri);
		if (!match) throw new Error(`Invalid mxc URI: ${contentUri}`);

		const serverName = match[1] ?? "";
		const mediaId = match[2] ?? "";
		const response = await fetch(`${this.config.homeserverUrl}/_matrix/client/v1/media/download/${encodeURIComponent(serverName)}/${encodeURIComponent(mediaId)}`, {
			headers: this.accessToken ? { authorization: `Bearer ${this.accessToken}` } : undefined,
			signal: AbortSignal.timeout(120_000)
		});

		if (!response.ok) throw new Error(`Media download failed (${response.status}).`);
		return {
			bytes: Buffer.from(await response.arrayBuffer()),
			contentType: response.headers.get("content-type") ?? "application/octet-stream"
		};
	}

	private async rawRequest<T = any>(method: string, pathname: string, body: unknown, authenticated: boolean, timeoutMilliseconds: number = 30_000): Promise<T> {
		let response: Response;

		try {
			response = await fetch(`${this.config.homeserverUrl}${pathname}`, {
				method,
				headers: {
					...(body !== undefined ? { "content-type": "application/json" } : {}),
					...(authenticated && this.accessToken ? { authorization: `Bearer ${this.accessToken}` } : {})
				},
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.timeout(timeoutMilliseconds)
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

		if (!response.ok) throw new Error(`Matrix request ${method} ${pathname} failed (${response.status})${payload.errcode ? ` ${payload.errcode}` : ""}: ${payload.error ?? text}`);
		return payload as T;
	}
}