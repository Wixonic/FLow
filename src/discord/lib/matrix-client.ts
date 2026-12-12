// The bridge bot's own Matrix client surface, over the public Client-Server
// API with plain fetch: password login (once, token cached in the bridge
// database) and media upload. Everything else the bridge does as ghosts
// goes through the internal API; the bot only exists to create rooms,
// upload bytes (avatars, attachments) and hold power levels.

export interface MatrixBotSession {
	accessToken: string;
	deviceId: string;
};

export class MatrixBotClient {
	private readonly baseUrl: string;

	constructor(baseUrl: string) {
		this.baseUrl = baseUrl.replace(/\/+$/, "");
	};

	async login(userId: string, password: string, deviceId: string = "FLOWBRIDGE"): Promise<MatrixBotSession> {
		const response = await fetch(`${this.baseUrl}/_matrix/client/v3/login`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				type: "m.login.password",
				identifier: { type: "m.id.user", user: userId },
				password,
				device_id: deviceId,
				initial_device_display_name: "FLow Bridge"
			})
		});

		const parsed = await response.json().catch(() => ({})) as Record<string, unknown>;

		if (!response.ok || typeof parsed.access_token !== "string") {
			throw new Error(`Bot login failed (${response.status}): ${String(parsed.error ?? "unknown error")}`);
		}

		return {
			accessToken: parsed.access_token,
			deviceId: typeof parsed.device_id === "string" ? parsed.device_id : deviceId
		};
	};

	async whoami(accessToken: string): Promise<boolean> {
		try {
			const response = await fetch(`${this.baseUrl}/_matrix/client/v3/account/whoami`, {
				headers: { authorization: `Bearer ${accessToken}` }
			});

			return response.ok;
		} catch {
			return false;
		}
	};

	// Joined members of a room from the bot's point of view, or null when
	// the bot is not joined (403) — the distinction the admin check needs.
	async getJoinedMemberIds(accessToken: string, roomId: string): Promise<string[] | null> {
		const response = await fetch(`${this.baseUrl}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/joined_members`, {
			headers: { authorization: `Bearer ${accessToken}` }
		});

		if (response.status === 403) return null;

		const parsed = await response.json().catch(() => ({})) as Record<string, unknown>;

		if (!response.ok) {
			throw new Error(`Joined members lookup failed (${response.status}): ${String(parsed.error ?? "unknown error")}`);
		}

		const joined = parsed.joined;

		return typeof joined === "object" && joined !== null ? Object.keys(joined) : [];
	};

	// One state event's content, or null when absent/forbidden (404/403).
	async getRoomStateEvent(accessToken: string, roomId: string, type: string, stateKey: string): Promise<Record<string, unknown> | null> {
		const response = await fetch(`${this.baseUrl}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/state/${encodeURIComponent(type)}/${encodeURIComponent(stateKey)}`, {
			headers: { authorization: `Bearer ${accessToken}` }
		});

		if (response.status === 403 || response.status === 404) return null;

		const parsed = await response.json().catch(() => ({})) as Record<string, unknown>;

		if (!response.ok) {
			throw new Error(`State lookup failed (${response.status}): ${String(parsed.error ?? "unknown error")}`);
		}

		return parsed;
	};

	// Resolve a room alias (#alias:server) to a room ID, or null when it
	// does not (yet) exist or the bot may not look it up (404/403).
	async getRoomIdByAlias(accessToken: string, alias: string): Promise<string | null> {
		const response = await fetch(`${this.baseUrl}/_matrix/client/v3/directory/room/${encodeURIComponent(alias)}`, {
			headers: { authorization: `Bearer ${accessToken}` }
		});

		if (response.status === 403 || response.status === 404) return null;

		const parsed = await response.json().catch(() => ({})) as Record<string, unknown>;

		if (!response.ok) {
			throw new Error(`Alias lookup failed (${response.status}): ${String(parsed.error ?? "unknown error")}`);
		}

		return typeof parsed.room_id === "string" ? parsed.room_id : null;
	};

	async upload(accessToken: string, bytes: Uint8Array, filename: string, contentType: string): Promise<string> {
		const response = await fetch(`${this.baseUrl}/_matrix/media/v3/upload?filename=${encodeURIComponent(filename)}`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${accessToken}`,
				"content-type": contentType
			},
			body: bytes
		});

		const parsed = await response.json().catch(() => ({})) as Record<string, unknown>;

		if (!response.ok || typeof parsed.content_uri !== "string") {
			throw new Error(`Media upload failed (${response.status}): ${String(parsed.error ?? "unknown error")}`);
		}

		return parsed.content_uri;
	};
};
