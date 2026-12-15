import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Logger, LoggerOptions } from "../../shared/logger.ts";

const temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), "flow-homeserver-test-"));

process.env.FLOW_STORAGE_DIRECTORY = temporaryDirectory;
process.env.FLOW_SERVER_NAME = "flow.test";
process.env.FLOW_REGISTRATION_ENABLED = "true";
process.env.CLIENT = "test";

const silentLogger: Logger = {
	displayDate: false,
	displayLevel: false,
	prefix: undefined,
	debug: () => undefined,
	error: () => undefined,
	info: () => undefined,
	warn: () => undefined,
	clone: () => silentLogger,
	jump: () => undefined
} satisfies Logger;

export { silentLogger, temporaryDirectory };

export const { configuration } = await import("../config.ts");
export const { database } = await import("../lib/database.ts");
export const { Server } = await import("../components/server.ts");
export const { User } = await import("../components/user.ts");
export const { Room } = await import("../components/room.ts");
export const { Event } = await import("../components/event.ts");
export const { Encryption } = await import("../components/encryption.ts");
export const { Media } = await import("../components/media.ts");
export const { FederationHandlers, FederationOutboxWorker } = await import("../components/federation.ts");
export const { Signing } = await import("../lib/signing.ts");
export const { Federation } = await import("../lib/federation.ts");
export const { FederationOutbox } = await import("../lib/federation-outbox.ts");
export const { StateResolution } = await import("../lib/state-resolution.ts");
export const { Network } = await import("../lib/network.ts");
export const { Identifiers } = await import("../lib/identifiers.ts");
export const { ErrorResponse } = await import("../lib/route.ts");
export const { stream } = await import("../lib/stream.ts");

export const server = new Server(silentLogger);

export type JsonObject = Record<string, any>;

export interface TestSession {
	userId: string;
	localpart: string;
	password: string;
	deviceId: string;
	accessToken: string;
}

export interface RequestOptions {
	token?: string;
	ip?: string | null;
	headers?: Record<string, string>;
	body?: unknown;
	rawBody?: RequestInit["body"];
}

export interface JsonResult<T = JsonObject> {
	status: number;
	headers: Headers;
	body: T;
}

let clientAddressCounter = 0;
let localpartCounter = 0;

export const DEFAULT_PASSWORD = "correct horse battery staple";

export function nextClientAddress(): string {
	clientAddressCounter++;

	const high = Math.floor(clientAddressCounter / 65536) % 256;
	const middle = Math.floor(clientAddressCounter / 256) % 256;
	const low = clientAddressCounter % 256;

	return `198.18.${high}.${middle}.${low}`;
};

export async function request(method: string, requestPath: string, options: RequestOptions = {}): Promise<Response> {
	const headers = new Headers(options.headers);

	if (options.token !== undefined) headers.set("authorization", `Bearer ${options.token}`);

	const address = options.ip === undefined ? nextClientAddress() : options.ip;

	if (address !== null && !headers.has("x-client-ip")) headers.set("x-client-ip", address);

	let body: RequestInit["body"] | undefined = options.rawBody;

	if (options.body !== undefined) {
		if (!headers.has("content-type")) headers.set("content-type", "application/json");

		body = JSON.stringify(options.body);
	}

	const url = `https://${configuration.server.name}${requestPath}`;
	const rawRequest = new Request(url, {
		method,
		headers,
		body: method === "GET" || method === "HEAD" ? undefined : body
	});

	return server.handle(silentLogger, rawRequest);
};

export async function requestJson<T = JsonObject>(method: string, requestPath: string, options: RequestOptions = {}): Promise<JsonResult<T>> {
	const response = await request(method, requestPath, options);
	const text = await response.text();
	let body: unknown = undefined;

	if (text.trim() !== "") {
		try {
			body = JSON.parse(text);
		} catch {
			body = text;
		}
	}

	return {
		status: response.status,
		headers: response.headers,
		body: body as T
	};
};

export async function registerUser(prefix: string = "user", extra: JsonObject = {}): Promise<TestSession> {
	localpartCounter++;

	const localpart = `${prefix}${localpartCounter}`;
	const password = typeof extra.password === "string" ? extra.password : DEFAULT_PASSWORD;
	const result = await requestJson("POST", "/_matrix/client/v3/register", {
		body: {
			username: localpart,
			password,
			auth: {
				type: "m.login.dummy"
			},
			...extra
		}
	});

	if (result.status !== 200) {
		throw new Error(`Registration failed (${result.status}): ${JSON.stringify(result.body)}`);
	}

	return {
		userId: result.body.user_id,
		localpart,
		password,
		deviceId: result.body.device_id,
		accessToken: result.body.access_token
	};
};

export async function loginUser(userId: string, password: string, extra: JsonObject = {}): Promise<TestSession> {
	const result = await requestJson("POST", "/_matrix/client/v3/login", {
		body: {
			type: "m.login.password",
			identifier: {
				type: "m.id.user",
				user: userId
			},
			password,
			...extra
		}
	});

	if (result.status !== 200) {
		throw new Error(`Login failed (${result.status}): ${JSON.stringify(result.body)}`);
	}

	return {
		userId: result.body.user_id,
		localpart: userId.slice(1, userId.indexOf(":")),
		password,
		deviceId: result.body.device_id,
		accessToken: result.body.access_token
	};
};

export async function createRoom(session: TestSession, body: JsonObject = {}): Promise<string> {
	const result = await requestJson("POST", "/_matrix/client/v3/createRoom", {
		token: session.accessToken,
		body
	});

	if (result.status !== 200) {
		throw new Error(`Room creation failed (${result.status}): ${JSON.stringify(result.body)}`);
	}

	return result.body.room_id as string;
};

export async function sendEvent(session: TestSession, roomId: string, eventType: string, content: JsonObject, transactionId: string): Promise<string> {
	const result = await requestJson("PUT", `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/send/${eventType}/${encodeURIComponent(transactionId)}`, {
		token: session.accessToken,
		body: content
	});

	if (result.status !== 200) {
		throw new Error(`Sending event failed (${result.status}): ${JSON.stringify(result.body)}`);
	}

	return result.body.event_id as string;
};

export async function sync(session: TestSession, query: string = ""): Promise<JsonObject> {
	const result = await requestJson("GET", `/_matrix/client/v3/sync${query}`, {
		token: session.accessToken
	});

	if (result.status !== 200) {
		throw new Error(`Sync failed (${result.status}): ${JSON.stringify(result.body)}`);
	}

	return result.body;
};

export function assertError(result: JsonResult, status: number, errcode: string): void {
	if (result.status !== status || result.body.errcode !== errcode) {
		throw new Error(`Expected ${status} ${errcode}, got ${result.status} ${JSON.stringify(result.body)}`);
	}
};

export async function closeHomeserver(): Promise<void> {
	try {
		database.close();
	} catch {
		// The database may already be closed when teardown runs twice.
	}

	try {
		rmSync(temporaryDirectory, {
			recursive: true,
			force: true
		});
	} catch {
		// Best-effort temporary directory cleanup.
	}
};

export type { Logger, LoggerOptions };
