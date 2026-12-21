import { createHash, createHmac, randomUUID } from "node:crypto";

import type { BridgeConfig } from "../config.ts";

export interface InternalRoomInfo {
	room_id: string;
	encrypted: boolean;
	name: string | null;
	system_user_id: string;
	system_joined: boolean;
	joined_member_count: number;
	membership?: string | null;
	power_level?: number;
}

export type MatrixPresenceState = "online" | "offline" | "unavailable";

export class InternalApiError extends Error {
	readonly status: number;
	readonly payload: unknown;

	constructor(message: string, status: number, payload?: unknown) {
		super(message);
		this.status = status;
		this.payload = payload;
	}
}

// Client for the homeserver loopback API (src/homeserver/lib/internal-api.ts).
// Requests are HMAC-signed exactly like the server expects; media uploads sign an empty body hash because the payload is streamed.
export class InternalClient {
	private readonly baseUrl: string;
	private readonly secret: string;

	constructor(baseUrl: string, secret: string) {
		this.baseUrl = baseUrl;
		this.secret = secret;
	}

	static fromConfig(config: BridgeConfig): InternalClient {
		return new InternalClient(config.internalUrl, config.internalSecret);
	}

	async health(): Promise<boolean> {
		try {
			const response = await fetch(`${this.baseUrl}/internal/health`, { signal: AbortSignal.timeout(5_000) });
			return response.ok;
		} catch {
			return false;
		}
	}

	async ensureSystemUser(systemUserId: string, password: string): Promise<void> {
		await this.request("POST", "/internal/users", {
			localpart: "system",
			kind: "bot",
			display_name: "FLow Bridge",
			password
		});
		void systemUserId;
	}

	async ensureGhost(discordUserId: string, displayName: string | null, avatarUrl: string | null): Promise<string> {
		const result = await this.request<{ user_id: string }>("POST", "/internal/users", {
			localpart: `_discord_${discordUserId}`,
			kind: "ghost",
			display_name: displayName,
			avatar_url: avatarUrl
		});
		return result.user_id;
	}

	async setPresence(userId: string, presence: MatrixPresenceState, statusMessage?: string | null): Promise<void> {
		await this.request("PUT", `/internal/users/${encodeURIComponent(userId)}/presence`, {
			presence,
			status_msg: statusMessage ?? null,
			currently_active: presence === "online"
		});
	}

	async roomInfo(roomId: string, userId?: string): Promise<InternalRoomInfo> {
		const query = userId !== undefined ? `?user_id=${encodeURIComponent(userId)}` : "";
		return this.request<InternalRoomInfo>("GET", `/internal/rooms/${encodeURIComponent(roomId)}/info${query}`);
	}

	async joinRoom(roomId: string, userId: string): Promise<void> {
		await this.request("POST", `/internal/rooms/${encodeURIComponent(roomId)}/join`, { user_id: userId });
	}

	async sendMessage(roomId: string, userId: string, content: Record<string, unknown>, transactionId: string): Promise<string> {
		const result = await this.request<{ event_id: string }>(
			"PUT",
			`/internal/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${encodeURIComponent(transactionId)}`,
			{ user_id: userId, content }
		);
		return result.event_id;
	}

	async setTyping(roomId: string, userId: string, typing: boolean, timeoutMilliseconds?: number): Promise<void> {
		await this.request("PUT", `/internal/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(userId)}`, {
			typing,
			...(timeoutMilliseconds !== undefined ? { timeout: timeoutMilliseconds } : {})
		});
	}

	async sendReceipt(roomId: string, userId: string, eventId: string): Promise<void> {
		await this.request("POST", `/internal/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(eventId)}`, { user_id: userId });
	}

	async redact(roomId: string, eventId: string, userId: string, transactionId: string, reason?: string): Promise<string> {
		const result = await this.request<{ event_id: string }>(
			"PUT",
			`/internal/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(eventId)}/${encodeURIComponent(transactionId)}`,
			{ user_id: userId, reason }
		);
		return result.event_id;
	}

	async setState(roomId: string, type: string, stateKey: string, userId: string, content: Record<string, unknown>): Promise<string> {
		const result = await this.request<{ event_id: string }>(
			"PUT",
			`/internal/rooms/${encodeURIComponent(roomId)}/state/${encodeURIComponent(type)}/${encodeURIComponent(stateKey)}`,
			{ user_id: userId, content }
		);
		return result.event_id;
	}

	async uploadMedia(bytes: Uint8Array, filename: string, contentType: string, uploaderId: string): Promise<{ contentUri: string; contentType: string }> {
		const pathname = "/internal/media";
		const query = `?filename=${encodeURIComponent(filename)}&content_type=${encodeURIComponent(contentType)}&uploader=${encodeURIComponent(uploaderId)}`;
		const headers = this.signHeaders("POST", pathname, Buffer.alloc(0));
		headers.set("content-type", contentType);

		let response: Response;

		try {
			response = await fetch(`${this.baseUrl}${pathname}${query}`, {
				method: "POST",
				headers,
				body: bytes as any,
				signal: AbortSignal.timeout(120_000)
			});
		} catch (error) {
			throw new InternalApiError(`Could not reach the FLow internal API at ${this.baseUrl}. Is the Server/homeserver running?`, 0, error);
		}

		const payload = await InternalClient.readPayload(response);
		if (!response.ok) throw new InternalApiError(`Media upload failed (${response.status}).`, response.status, payload);
		const result = payload as { content_uri: string; content_type?: string };
		return { contentUri: result.content_uri, contentType: result.content_type ?? contentType };
	}

	private async request<T = Record<string, unknown>>(method: string, pathname: string, body?: unknown): Promise<T> {
		const signedPath = pathname.split("?")[0] ?? pathname;
		const payload = body === undefined ? undefined : JSON.stringify(body);
		const headers = this.signHeaders(method, signedPath, payload === undefined ? Buffer.alloc(0) : Buffer.from(payload));
		if (payload !== undefined) headers.set("content-type", "application/json");

		let response: Response;

		try {
			response = await fetch(`${this.baseUrl}${pathname}`, {
				method,
				headers,
				body: payload,
				signal: AbortSignal.timeout(30_000)
			});
		} catch (error) {
			throw new InternalApiError(`Could not reach the FLow internal API at ${this.baseUrl}. Is the Server/homeserver running?`, 0, error);
		}

		const result = await InternalClient.readPayload(response);
		if (!response.ok) {
			const message = typeof result === "object" && result !== null && "error" in result ? String((result as { error: unknown }).error) : `Internal API request failed (${response.status}).`;
			throw new InternalApiError(message, response.status, result);
		}

		return result as T;
	}

	private signHeaders(method: string, pathname: string, body: Buffer): Headers {
		const timestamp = String(Date.now());
		const nonce = randomUUID();
		const bodyHash = createHash("sha256").update(body).digest("hex");
		const signature = createHmac("sha256", this.secret).update(`${method}\n${pathname}\n${timestamp}\n${nonce}\n${bodyHash}`).digest("hex");

		return new Headers({
			"x-flow-timestamp": timestamp,
			"x-flow-nonce": nonce,
			"x-flow-signature": signature
		});
	}

	private static async readPayload(response: Response): Promise<unknown> {
		const text = await response.text();
		if (text.trim() === "") return {};

		try {
			return JSON.parse(text) as unknown;
		} catch {
			return { error: text };
		}
	}
};