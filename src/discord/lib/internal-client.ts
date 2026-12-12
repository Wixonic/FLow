import { createInternalHeaders } from "../../shared/internal-auth.ts";

// HTTP client for the homeserver internal API (see
// src/homeserver/components/internal.ts). Every request is HMAC-signed;
// failures throw with the HTTP status and Matrix errcode so the outbox
// worker can back off and dead-letter with a usable error message.

export interface InternalCreateUserInput {
	localpart: string;
	kind: "ghost" | "bot";
	displayname?: string | null;
	password?: string;
	avatar_url?: string | null;
};

export interface InternalCreateRoomInput {
	creator_identifier: string;
	name?: string;
	topic?: string;
	alias_localpart?: string;
	visibility?: "public" | "private";
	type?: string;
	invite?: string[];
	initial_state?: Array<{ type: string; state_key: string; content: Record<string, unknown> }>;
};

export class InternalApiError extends Error {
	readonly status: number;
	readonly errcode: string | undefined;
	readonly reason: string | undefined;

	constructor(status: number, message: string, errcode?: string, reason?: string) {
		super(message);
		this.name = "InternalApiError";
		this.status = status;
		this.errcode = errcode;
		this.reason = reason;
	};
};

export class InternalClient {
	private readonly baseUrl: string;
	private readonly secret: string;

	constructor(baseUrl: string, secret: string) {
		this.baseUrl = baseUrl.replace(/\/+$/, "");
		this.secret = secret;
	};

	async health(): Promise<{ enabled: boolean; kill_switch: boolean }> {
		return this.request<{ enabled: boolean; kill_switch: boolean }>("GET", "/_internal/health");
	};

	async createUser(input: InternalCreateUserInput): Promise<{ user_id: string; created: boolean }> {
		return this.request("POST", "/_internal/users", input);
	};

	async updateProfile(userId: string, profile: { displayname?: string | null; avatar_url?: string | null }): Promise<{ user_id: string }> {
		return this.request("PUT", `/_internal/users/${encodeURIComponent(userId)}/profile`, profile);
	};

	async createRoom(input: InternalCreateRoomInput): Promise<{ room_id: string; created: boolean }> {
		return this.request("POST", "/_internal/rooms", input);
	};

	async joinRoom(roomId: string, userId: string): Promise<{ room_id: string; user_id: string; joined: boolean }> {
		return this.request("POST", `/_internal/rooms/${encodeURIComponent(roomId)}/join`, { user_id: userId });
	};

	async sendEvent(
		roomId: string,
		sender: string,
		eventType: string,
		transactionId: string,
		content: Record<string, unknown>,
		options: { stateKey?: string; redacts?: string } = {}
	): Promise<{ event_id: string }> {
		const body: Record<string, unknown> = { sender, content };

		if (options.stateKey !== undefined) body.state_key = options.stateKey;
		if (options.redacts !== undefined) body.redacts = options.redacts;

		return this.request(
			"PUT",
			`/_internal/rooms/${encodeURIComponent(roomId)}/send/${encodeURIComponent(eventType)}/${encodeURIComponent(transactionId)}`,
			body
		);
	};

	async deactivate(userId: string): Promise<{ user_id: string; deactivated: boolean }> {
		return this.request("POST", "/_internal/deactivate", { user_id: userId });
	};

	private async request<T>(method: string, path: string, body?: object): Promise<T> {
		const rawBody = body === undefined ? "" : JSON.stringify(body);

		let response: Response;

		try {
			response = await fetch(`${this.baseUrl}${path}`, {
				method,
				headers: {
					"content-type": "application/json",
					...createInternalHeaders(this.secret, method, path, rawBody)
				},
				body: rawBody === "" ? undefined : rawBody
			});
		} catch (error) {
			throw new InternalApiError(0, `Internal API unreachable at ${this.baseUrl}: ${error instanceof Error ? error.message : String(error)}`);
		}

		let parsed: Record<string, unknown> = {};

		try {
			parsed = await response.json() as Record<string, unknown>;
		} catch {
			// Non-JSON error bodies (proxy errors) still surface by status.
		}

		if (!response.ok) {
			throw new InternalApiError(
				response.status,
				`Internal API ${method} ${path} failed (${response.status}): ${String(parsed.error ?? parsed.errcode ?? "unknown error")}`,
				typeof parsed.errcode === "string" ? parsed.errcode : undefined,
				typeof parsed.reason === "string" ? parsed.reason : undefined
			);
		}

		return parsed as T;
	};
};
