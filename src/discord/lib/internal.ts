import { InternalApiClient } from "../../shared/internal-client.ts";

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
export type FlowPresenceStatus = "online" | "idle" | "dnd";

export class InternalClient extends InternalApiClient {
	static fromConfig(config: BridgeConfig): InternalClient {
		return new InternalClient(config.internalUrl, config.internalSecret);
	}

	async ensureSystemUser(systemUserId: string, password: string, signal?: AbortSignal): Promise<void> {
		await this.request("POST", "/internal/users", {
			localpart: "system",
			kind: "bot",
			display_name: "FLow Bridge",
			password
		}, signal);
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

	async setPresence(userId: string, presence: MatrixPresenceState, statusMessage?: string | null, flowStatus?: FlowPresenceStatus | null, signal?: AbortSignal): Promise<void> {
		await this.request("PUT", `/internal/users/${encodeURIComponent(userId)}/presence`, {
			presence,
			status_msg: statusMessage ?? null,
			"fr.wixonic.flow.status": flowStatus ?? null,
			currently_active: presence === "online"
		}, signal);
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
		const result = await this.upload<{ content_uri: string; content_type?: string }>(`${pathname}${query}`, bytes, contentType);
		return { contentUri: result.content_uri, contentType: result.content_type ?? contentType };
	}
};
