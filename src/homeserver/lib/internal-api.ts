import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";

import { logger } from "../../shared/logger.ts";
import { Secrets } from "../../shared/secrets.ts";

import { configuration } from "../config.ts";
import { Media } from "../components/media.ts";
import { Presence } from "../components/presence.ts";
import { Receipt } from "../components/receipt.ts";
import { typing } from "../components/typing.ts";
import { Device } from "../components/device.ts";
import { Event } from "../components/event.ts";
import { Room } from "../components/room.ts";
import { Transaction } from "../components/transaction.ts";
import { User } from "../components/user.ts";
import { changeNotifier } from "./change-notifier.ts";
import { database } from "./database.ts";
import { hashPassword } from "./password.ts";
import { ErrorResponse } from "./route.ts";
import { roomQueue } from "./room-queue.ts";
import { ErrorCode } from "../../shared/error.ts";

// Loopback-only internal API used by the Discord bridge (src/discord/).
// It is never mounted on the public router: it listens on 127.0.0.1 and every request must carry a valid HMAC signature. Ghost writes are restricted to @_discord_* users plus the @system bot, mirror rooms must stay unencrypted, and a kill switch (secrets.json internal.killSwitch) rejects every write.

const bridgeDeviceIdentifier = "__bridge__";
const maximumBodyBytes = 2 * 1024 * 1024;
const clockSkewMilliseconds = 60_000;

interface InternalSettings {
	secret: string | undefined;
	killSwitch: boolean;
	port: number;
}

interface InternalSignatureHeaders {
	timestamp: string;
	nonce: string;
	signature: string;
}

const internalLogger = logger.clone("[Internal]");

class InternalError extends Error {
	readonly status: number;

	constructor(message: string, status: number) {
		super(message);
		this.status = status;
	}
}

const loadSettings = (overrides: InternalSettingsOverrides = {}): InternalSettings => {
	const file = Secrets.read();

	return {
		secret: overrides.secret ?? file.internal?.secret,
		killSwitch: overrides.killSwitch ?? (configuration.internal.killSwitch || file.internal?.killSwitch === true),
		port: overrides.port ?? file.internal?.port ?? configuration.internal.port
	};
};

export interface InternalSettingsOverrides {
	secret?: string;
	killSwitch?: boolean;
	port?: number;
}

export class InternalApi {
	private static server: Server | undefined;

	private static settings: InternalSettings | undefined;

	private static nonces = new Map<string, number>();

	static get port(): number | undefined {
		const address = InternalApi.server?.address();
		return typeof address === "object" && address !== null ? address.port : InternalApi.settings?.port;
	}

	static get enabled(): boolean {
		return InternalApi.settings !== undefined && InternalApi.settings.secret !== undefined && !InternalApi.settings.killSwitch;
	}

	static async start(overrides: InternalSettingsOverrides = {}): Promise<void> {
		if (InternalApi.server) return;

		const settings = loadSettings(overrides);
		InternalApi.settings = settings;

		if (!settings.secret) {
			internalLogger.warn("Internal API disabled: no secret configured (set internal.secret in src/secrets.json).");
			return;
		}

		const server = createServer((request, response) => {
			void InternalApi.handle(request, response).catch((error) => {
				internalLogger.error("Unhandled internal API error:", error);
				if (!response.headersSent) InternalApi.sendJson(response, 500, { errcode: ErrorCode.Unknown, error: "Internal error." });
			});
		});

		InternalApi.server = server;

		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(settings.port, configuration.internal.host, () => {
					server.off("error", reject);
					resolve();
				});
			});
		} catch (error) {
			InternalApi.server = undefined;
			throw error;
		}

		server.on("error", (error) => internalLogger.error("Internal API server failed:", error));

		internalLogger.info(`Internal API listening on ${configuration.internal.host}:${InternalApi.port}${settings.killSwitch ? " (kill switch ON: writes rejected)" : ""}.`);
	}

	static async stop(): Promise<void> {
		const server = InternalApi.server;
		InternalApi.server = undefined;
		InternalApi.nonces.clear();

		if (!server) return;

		await new Promise<void>((resolve) => server.close(() => resolve()));
	}

	private static async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const settings = InternalApi.settings;
		if (!settings) return InternalApi.sendJson(response, 500, { error: "Internal API not started." });

		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		const segments = url.pathname.split("/").filter((segment) => segment !== "").map((segment) => decodeURIComponent(segment));
		const method = request.method ?? "GET";

		const isHealth = method === "GET" && segments.length === 2 && segments[0] === "internal" && segments[1] === "health";
		if (isHealth) return InternalApi.sendJson(response, 200, { ok: true, killSwitch: settings.killSwitch });

		try {
			const signedPath = `${url.pathname}${url.search}`;
			const isMediaUpload = method === "POST" && url.pathname === "/internal/media";

			if (isMediaUpload) {
				// Media uploads are streamed into Media.upload, so the body hash is only known once
				// written: verify headers/nonce now, then the signature inside the upload hook.
				const verified = InternalApi.verifySignatureHeaders(settings, request.headers);
				if (settings.killSwitch) throw new InternalError("Bridge kill switch is enabled.", 503);
				await InternalApi.route(method, segments, url.searchParams, Buffer.alloc(0), request, response, verified, signedPath);
				return;
			}

			const rawBody = method === "GET" || method === "HEAD" ? Buffer.alloc(0) : await InternalApi.readBody(request);
			InternalApi.verifySignature(settings, method, signedPath, rawBody, request.headers);

			if (settings.killSwitch) throw new InternalError("Bridge kill switch is enabled.", 503);

			await InternalApi.route(method, segments, url.searchParams, rawBody, request, response);
		} catch (error) {
			if (error instanceof InternalError) {
				internalLogger.warn(`${method} ${url.pathname} rejected (${error.status}): ${error.message}`);
				return InternalApi.sendJson(response, error.status, { error: error.message });
			}

			if (error instanceof ErrorResponse) {
				internalLogger.debug(`${method} ${url.pathname} rejected with ${error.errcode}: ${error.message}`);
				return InternalApi.sendJson(response, error.status, error.content);
			}

			throw error;
		}
	}

	private static async route(method: string, segments: string[], searchParams: URLSearchParams, rawBody: Buffer, request: IncomingMessage, response: ServerResponse, verified?: InternalSignatureHeaders, signedPath?: string): Promise<void> {
		if (segments[0] !== "internal") throw new InternalError("Not found.", 404);

		// POST /internal/users
		if (method === "POST" && segments.length === 2 && segments[1] === "users") {
			const body = InternalApi.parseJson(rawBody);
			const result = await InternalApi.handleUpsertUser(body);
			internalLogger.info(`Upserted user ${result.user_id} (${result.kind}).`);
			return InternalApi.sendJson(response, 200, result);
		}

		// POST /internal/id/users
		if (method === "POST" && segments.length === 3 && segments[1] === "id" && segments[2] === "users") {
			const body = InternalApi.parseJson(rawBody);
			const result = InternalApi.handleIdUserProvision(body);
			internalLogger.info(`Provisioned FLow ID Matrix user ${result.user_id}.`);
			return InternalApi.sendJson(response, 200, result);
		}

		// PUT /internal/users/:userId/presence
		if (method === "PUT" && segments.length === 4 && segments[1] === "users" && segments[3] === "presence") {
			const body = InternalApi.parseJson(rawBody);
			const result = InternalApi.handlePresence(segments[2] ?? "", body);
			internalLogger.debug(`Set presence of ${result.user_id} to ${result.presence}.`);
			return InternalApi.sendJson(response, 200, result);
		}

		// POST /internal/media?filename=&content_type=&uploader=
		if (method === "POST" && segments.length === 2 && segments[1] === "media") {
			if (!verified || !signedPath) throw new InternalError("Missing internal signature headers.", 401);
			const result = await InternalApi.handleMediaUpload(searchParams, request, verified, signedPath);
			return InternalApi.sendJson(response, 200, result);
		}

		// GET /internal/rooms/:roomId/info?user_id=
		if (method === "GET" && segments.length === 4 && segments[1] === "rooms" && segments[3] === "info") {
			return InternalApi.sendJson(response, 200, InternalApi.roomInfo(segments[2] ?? "", searchParams.get("user_id") ?? undefined));
		}

		// POST /internal/rooms/:roomId/join
		if (method === "POST" && segments.length === 4 && segments[1] === "rooms" && segments[3] === "join") {
			const body = InternalApi.parseJson(rawBody);
			const userId = InternalApi.requireString(body.user_id, "user_id");
			const roomId = segments[2] ?? "";
			await InternalApi.ensureJoined(roomId, userId);
			internalLogger.info(`Joined ${userId} to ${roomId}.`);
			return InternalApi.sendJson(response, 200, { joined: true });
		}

		// PUT /internal/rooms/:roomId/typing/:userId
		if (method === "PUT" && segments.length === 5 && segments[1] === "rooms" && segments[3] === "typing") {
			const body = InternalApi.parseJson(rawBody);
			const result = InternalApi.handleTyping(segments[2] ?? "", segments[4] ?? "", body);
			internalLogger.debug(`Set typing of ${result.user_id} in ${segments[2] ?? ""} to ${result.typing}.`);
			return InternalApi.sendJson(response, 200, result);
		}

		// POST /internal/rooms/:roomId/receipt/:receiptType/:eventId
		if (method === "POST" && segments.length === 6 && segments[1] === "rooms" && segments[3] === "receipt") {
			const body = InternalApi.parseJson(rawBody);
			const result = InternalApi.handleReceipt(segments[2] ?? "", segments[4] ?? "", segments[5] ?? "", body);
			internalLogger.debug(`Set receipt (${result.receipt_type}) of ${result.user_id} in ${segments[2] ?? ""} to ${result.event_id}.`);
			return InternalApi.sendJson(response, 200, result);
		}

		// PUT /internal/rooms/:roomId/send/:type/:txnId
		if (method === "PUT" && segments.length === 6 && segments[1] === "rooms" && segments[3] === "send") {
			const body = InternalApi.parseJson(rawBody);
			const result = await InternalApi.handleSend(segments[2] ?? "", segments[4] ?? "", segments[5] ?? "", body);
			return InternalApi.sendJson(response, 200, result);
		}

		// PUT /internal/rooms/:roomId/redact/:eventId/:txnId
		if (method === "PUT" && segments.length === 6 && segments[1] === "rooms" && segments[3] === "redact") {
			const body = InternalApi.parseJson(rawBody);
			const result = await InternalApi.handleRedact(segments[2] ?? "", segments[4] ?? "", segments[5] ?? "", body);
			return InternalApi.sendJson(response, 200, result);
		}

		// PUT /internal/rooms/:roomId/state/:type/:stateKey
		if (method === "PUT" && segments.length === 6 && segments[1] === "rooms" && segments[3] === "state") {
			const body = InternalApi.parseJson(rawBody);
			const result = await InternalApi.handleState(segments[2] ?? "", segments[4] ?? "", segments[5] ?? "", body);
			return InternalApi.sendJson(response, 200, result);
		}

		throw new InternalError("Not found.", 404);
	}

	private static async handleUpsertUser(body: Record<string, unknown>): Promise<{ user_id: string; kind: string }> {
		const localpart = InternalApi.requireString(body.localpart, "localpart").toLowerCase();
		const kind = InternalApi.requireString(body.kind, "kind");
		const displayName = typeof body.display_name === "string" ? body.display_name : null;
		const avatarUrl = typeof body.avatar_url === "string" ? body.avatar_url : null;

		if (localpart === "system") {
			if (kind !== "bot") throw new InternalError("The system user must be a bot.", 400);

			const user = User.ensureSystem(displayName ?? "FLow Bridge", avatarUrl);
			Room.updateMemberProfile(user);

			if (typeof body.password === "string") {
				User.validatePassword(body.password);
				User.updatePassword(user.userIdentifier, await hashPassword(body.password));
			}

			return { user_id: user.userIdentifier, kind: user.kind };
		}

		if (!/^_discord_\d{1,32}$/.test(localpart) || kind !== "ghost") throw new InternalError("Only the system bot and @_discord_* ghosts can be provisioned.", 403);

		const user = User.ensureGhost(localpart, displayName, avatarUrl);
		Room.updateMemberProfile(user);
		return { user_id: user.userIdentifier, kind: user.kind };
	}

	private static handleIdUserProvision(body: Record<string, unknown>): { user_id: string; created: boolean } {
		const localpart = InternalApi.requireString(body.localpart, "localpart").toLowerCase();
		if (!/^[a-z][a-z0-9_]{2,29}$/.test(localpart)) throw new InternalError("Invalid FLow ID handle.", 400);
		const requestedDisplayName = typeof body.display_name === "string" ? body.display_name.trim().slice(0, configuration.profile.maximumDisplayNameLength) : null;
		const displayName = requestedDisplayName && requestedDisplayName !== "" ? requestedDisplayName : localpart;

		const existing = User.findByLocalpart(localpart);
		if (existing) {
			if (existing.kind !== "human" || existing.isDeactivated) throw new InternalError("This localpart belongs to a different kind of user.", 409);
			// A pre-existing human account with a Matrix password was not created by FLow ID (whose accounts are passwordless): refuse instead of claiming or renaming it.
			if (existing.passwordHash !== null && existing.passwordHash !== "") throw new InternalError("This localpart already belongs to a Matrix account that FLow ID did not create.", 409);
			if (existing.displayName !== displayName) {
				User.updateDisplayName(existing.userIdentifier, displayName);
				const updated = User.require(existing.userIdentifier);
				Room.updateMemberProfile(updated);
				return { user_id: updated.userIdentifier, created: false };
			}
			return { user_id: existing.userIdentifier, created: false };
		}

		const user = User.create({
			localpart,
			kind: "human",
			passwordHash: null,
			displayName
		});
		Room.updateMemberProfile(user);
		return { user_id: user.userIdentifier, created: true };
	}

	private static handlePresence(userIdentifier: string, body: Record<string, unknown>): { user_id: string; presence: string } {
		const user = InternalApi.requireBridgeUser(userIdentifier);
		const presence = Presence.validateState(body.presence);
		const statusMessage = body.status_msg === undefined || body.status_msg === null
			? null
			: typeof body.status_msg === "string"
				? body.status_msg.slice(0, 255)
				: undefined;

		if (statusMessage === undefined) throw new InternalError("The status_msg field must be a string or null.", 400);

		const flowStatus = Presence.validateFlowStatus(body["fr.wixonic.flow.status"]);
		const currentlyActive = typeof body.currently_active === "boolean" ? body.currently_active : presence === "online";
		const row = Presence.set(user.userIdentifier, presence, statusMessage, currentlyActive, true, flowStatus);
		return { user_id: user.userIdentifier, presence: row.presence };
	}

	private static async handleMediaUpload(searchParams: URLSearchParams, request: IncomingMessage, verified: InternalSignatureHeaders, signedPath: string): Promise<{ content_uri: string; content_type: string }> {
		const uploaderId = searchParams.get("uploader") ?? "";
		const user = User.find(uploaderId);

		if (!user || (!user.isGhost && !(user.isBot && user.localpart === "system"))) throw new InternalError("Media uploader must be a ghost or the system bot.", 403);

		const declaredLength = request.headers["content-length"] ? Number(request.headers["content-length"]) : undefined;
		if (declaredLength !== undefined && Number.isInteger(declaredLength) && declaredLength > configuration.media.maximumUploadBytes) throw new InternalError("The media file is too large.", 413);

		const filename = searchParams.get("filename");
		const settings = InternalApi.settings;
		if (!settings) throw new InternalError("Internal API not started.", 500);
		const result = await Media.upload({
			uploader: user.userIdentifier,
			filename: filename ? Media.validateFilename(filename) : null,
			declaredContentType: Media.validateDeclaredContentType(searchParams.get("content_type") ?? request.headers["content-type"] ?? null),
			declaredLength: declaredLength !== undefined && Number.isInteger(declaredLength) && declaredLength >= 0 ? declaredLength : undefined,
			body: Readable.toWeb(request) as ReadableStream<Uint8Array>,
			// Reject (and discard the temporary file) unless the HMAC covers this exact body and query string.
			onBodyWritten: (bodySha256Hex) => {
				InternalApi.assertSignature(settings, "POST", signedPath, verified, bodySha256Hex);
			}
		});

		internalLogger.info(`Uploaded media ${result.contentUri} as ${user.userIdentifier}.`);
		return { content_uri: result.contentUri, content_type: result.contentType };
	}

	private static roomInfo(roomIdentifier: string, userIdentifier?: string): Record<string, unknown> {
		const room = Room.require(roomIdentifier);
		const state = Event.state(roomIdentifier);
		const createEvent = state.get(Event.stateIdentifier("m.room.create", ""));
		const encrypted = state.has(Event.stateIdentifier("m.room.encryption", ""));
		const nameEvent = state.get(Event.stateIdentifier("m.room.name", ""));
		const systemUserId = User.buildIdentifier("system");
		const info: Record<string, unknown> = {
			room_id: roomIdentifier,
			encrypted,
			name: typeof nameEvent?.content.name === "string" ? nameEvent.content.name : null,
			system_user_id: systemUserId,
			system_joined: Room.membership(roomIdentifier, systemUserId)?.membership === "join",
			joined_member_count: Room.joinedMemberCount(roomIdentifier)
		};

		if (userIdentifier !== undefined) {
			const membership = Room.membership(roomIdentifier, userIdentifier);
			info.membership = membership?.membership ?? null;

			if (createEvent) {
				const powerLevels = Event.getPowerLevels(state, room.creator);
				info.power_level = Event.effectivePowerLevel(powerLevels, createEvent, userIdentifier, room.roomVersion);
			}
		}

		return info;
	}

	private static assertUnencrypted(roomIdentifier: string): void {
		const state = Event.state(roomIdentifier);
		if (state.has(Event.stateIdentifier("m.room.encryption", ""))) throw new InternalError("Encrypted rooms cannot be mirrored.", 403);
	}

	private static requireBridgeUser(userIdentifier: string): User {
		const user = User.find(userIdentifier);

		if (!user || user.isDeactivated) throw new InternalError("User not found.", 404);

		const isSystem = user.isBot && user.localpart === "system";
		if (!user.isGhost && !isSystem) throw new InternalError("Only ghosts and the system bot may be impersonated by the bridge.", 403);

		return user;
	}

	private static joinIfNeeded(roomIdentifier: string, user: User): void {
		// Ghosts have no device of their own; the bridge device exists so idempotency transactions satisfy their foreign key.
		if (!Device.find(user.userIdentifier, bridgeDeviceIdentifier)) Device.upsert(user.userIdentifier, bridgeDeviceIdentifier, "FLow Bridge", Date.now());

		const membership = Room.membership(roomIdentifier, user.userIdentifier);

		if (membership?.membership === "join") {
			// Repair stale ghost membership profiles (e.g. avatars changed before
			// profile updates were propagated to existing m.room.member events).
			if (membership.display_name !== user.displayName || membership.avatar_url !== user.avatarUrl) {
				Event.create({
					roomIdentifier,
					sender: user.userIdentifier,
					type: "m.room.member",
					stateKey: user.userIdentifier,
					content: InternalApi.membershipContent(user),
					bypassAuth: true
				});
			}

			return;
		}

		Event.create({
			roomIdentifier,
			sender: user.userIdentifier,
			type: "m.room.member",
			stateKey: user.userIdentifier,
			content: InternalApi.membershipContent(user),
			bypassAuth: true
		});
	}

	private static membershipContent(user: User): Record<string, unknown> {
		const content: Record<string, unknown> = { membership: "join" };
		if (user.displayName !== null) content.displayname = user.displayName;
		if (user.avatarUrl !== null) content.avatar_url = user.avatarUrl;
		return content;
	}

	private static async ensureJoined(roomIdentifier: string, userIdentifier: string): Promise<void> {
		Room.require(roomIdentifier);
		InternalApi.assertUnencrypted(roomIdentifier);
		const user = InternalApi.requireBridgeUser(userIdentifier);

		if (Room.membership(roomIdentifier, user.userIdentifier)?.membership === "join") return;

		await roomQueue.run(roomIdentifier, () => database.transaction(() => {
			InternalApi.joinIfNeeded(roomIdentifier, user);
		}));
	}

	private static requireJoined(roomIdentifier: string, userIdentifier: string): void {
		if (Room.membership(roomIdentifier, userIdentifier)?.membership !== "join") throw new InternalError("User is not joined to this room.", 403);
	}

	private static handleTyping(roomIdentifier: string, userIdentifier: string, body: Record<string, unknown>): { user_id: string; typing: boolean } {
		Room.require(roomIdentifier);
		InternalApi.assertUnencrypted(roomIdentifier);

		const user = InternalApi.requireBridgeUser(userIdentifier);
		InternalApi.requireJoined(roomIdentifier, user.userIdentifier);

		if (typeof body.typing !== "boolean") throw new InternalError("The typing field must be a boolean.", 400);

		const timeoutMilliseconds = typeof body.timeout === "number" && Number.isFinite(body.timeout) ? Math.floor(body.timeout) : undefined;
		typing.set(roomIdentifier, user.userIdentifier, body.typing, timeoutMilliseconds);
		Presence.markActive(user.userIdentifier);

		return { user_id: user.userIdentifier, typing: body.typing };
	}

	private static handleReceipt(roomIdentifier: string, receiptType: string, eventIdentifier: string, body: Record<string, unknown>): { user_id: string; receipt_type: string; event_id: string } {
		if (receiptType !== "m.read") throw new InternalError("Only m.read receipts may be set through this endpoint.", 400);

		Room.require(roomIdentifier);
		InternalApi.assertUnencrypted(roomIdentifier);

		const user = InternalApi.requireBridgeUser(InternalApi.requireString(body.user_id, "user_id"));
		InternalApi.requireJoined(roomIdentifier, user.userIdentifier);

		Receipt.set(roomIdentifier, user.userIdentifier, receiptType, eventIdentifier);
		Presence.markActive(user.userIdentifier);

		return { user_id: user.userIdentifier, receipt_type: receiptType, event_id: eventIdentifier };
	}

	private static async handleSend(roomIdentifier: string, type: string, transactionIdentifier: string, body: Record<string, unknown>): Promise<{ event_id: string }> {
		if (type !== "m.room.message") throw new InternalError("Only m.room.message may be sent through this endpoint.", 400);

		Room.require(roomIdentifier);
		InternalApi.assertUnencrypted(roomIdentifier);

		const user = InternalApi.requireBridgeUser(InternalApi.requireString(body.user_id, "user_id"));
		const content = InternalApi.requireObject(body.content, "content");
		const txnId = Event.validateTransactionIdentifier(transactionIdentifier);

		const existing = Transaction.find(user.userIdentifier, bridgeDeviceIdentifier, txnId);
		if (existing?.event_identifier) return { event_id: existing.event_identifier };

		const eventIdentifier = await roomQueue.run(roomIdentifier, () => database.transaction(() => {
			const seen = Transaction.find(user.userIdentifier, bridgeDeviceIdentifier, txnId);
			if (seen?.event_identifier) return seen.event_identifier;

			InternalApi.joinIfNeeded(roomIdentifier, user);

			const event = Event.create({
				roomIdentifier,
				sender: user.userIdentifier,
				type,
				stateKey: null,
				content,
				bypassAuth: true
			});

			Transaction.save(user.userIdentifier, bridgeDeviceIdentifier, txnId, event.eventIdentifier, { event_id: event.eventIdentifier });
			return event.eventIdentifier;
		}));

		changeNotifier.notify();
		internalLogger.info(`Sent ${type} as ${user.userIdentifier} in ${roomIdentifier} (${eventIdentifier}).`);
		return { event_id: eventIdentifier };
	}

	private static async handleRedact(roomIdentifier: string, targetEventIdentifier: string, transactionIdentifier: string, body: Record<string, unknown>): Promise<{ event_id: string }> {
		Room.require(roomIdentifier);
		InternalApi.assertUnencrypted(roomIdentifier);

		const user = InternalApi.requireBridgeUser(typeof body.user_id === "string" ? body.user_id : User.buildIdentifier("system"));
		const txnId = Event.validateTransactionIdentifier(transactionIdentifier);

		const existing = Transaction.find(user.userIdentifier, bridgeDeviceIdentifier, txnId);
		if (existing?.event_identifier) return { event_id: existing.event_identifier };

		const room = Room.require(roomIdentifier);
		const content: Record<string, unknown> = {};
		if (typeof body.reason === "string" && body.reason !== "") content.reason = body.reason.slice(0, 1024);
		if (room.roomVersion === "11" || room.roomVersion === "12") content.redacts = targetEventIdentifier;

		const eventIdentifier = await roomQueue.run(roomIdentifier, () => database.transaction(() => {
			const seen = Transaction.find(user.userIdentifier, bridgeDeviceIdentifier, txnId);
			if (seen?.event_identifier) return seen.event_identifier;

			InternalApi.joinIfNeeded(roomIdentifier, user);

			const event = Event.create({
				roomIdentifier,
				sender: user.userIdentifier,
				type: "m.room.redaction",
				stateKey: null,
				content,
				redacts: targetEventIdentifier,
				bypassAuth: true
			});

			Transaction.save(user.userIdentifier, bridgeDeviceIdentifier, txnId, event.eventIdentifier, { event_id: event.eventIdentifier });
			return event.eventIdentifier;
		}));

		changeNotifier.notify();
		internalLogger.info(`Redacted ${targetEventIdentifier} in ${roomIdentifier} as ${user.userIdentifier}.`);
		return { event_id: eventIdentifier };
	}

	private static async handleState(roomIdentifier: string, type: string, stateKey: string, body: Record<string, unknown>): Promise<{ event_id: string }> {
		const allowedTypes = new Set(["m.room.pinned_events", "m.room.name", "m.room.topic"]);
		if (!allowedTypes.has(type)) throw new InternalError("This state type may not be set through the internal API.", 403);

		Room.require(roomIdentifier);
		InternalApi.assertUnencrypted(roomIdentifier);

		const user = InternalApi.requireBridgeUser(typeof body.user_id === "string" ? body.user_id : User.buildIdentifier("system"));
		const content = InternalApi.requireObject(body.content, "content");

		if (type === "m.room.pinned_events" && !Array.isArray(content.pinned)) throw new InternalError("pinned_events content must contain a pinned array.", 400);
		if (type === "m.room.name" && (typeof content.name !== "string" || content.name === "")) throw new InternalError("name content must be a non-empty string.", 400);
		if (type === "m.room.topic" && typeof content.topic !== "string") throw new InternalError("topic content must be a string.", 400);

		const eventIdentifier = await roomQueue.run(roomIdentifier, () => database.transaction(() => {
			InternalApi.joinIfNeeded(roomIdentifier, user);

			const event = Event.create({
				roomIdentifier,
				sender: user.userIdentifier,
				type,
				stateKey,
				content,
				bypassAuth: true
			});

			return event.eventIdentifier;
		}));

		changeNotifier.notify();
		internalLogger.info(`Set state ${type} in ${roomIdentifier} as ${user.userIdentifier}.`);
		return { event_id: eventIdentifier };
	}

	private static verifySignatureHeaders(settings: InternalSettings, headers: IncomingMessage["headers"]): InternalSignatureHeaders {
		const timestamp = headers["x-flow-timestamp"];
		const nonce = headers["x-flow-nonce"];
		const signature = headers["x-flow-signature"];

		if (typeof timestamp !== "string" || typeof nonce !== "string" || typeof signature !== "string") throw new InternalError("Missing internal signature headers.", 401);
		if (!settings.secret) throw new InternalError("Internal API secret is not configured.", 401);

		const timestampValue = Number(timestamp);
		if (!Number.isInteger(timestampValue) || Math.abs(Date.now() - timestampValue) > clockSkewMilliseconds) throw new InternalError("Internal request timestamp is outside the allowed window.", 401);

		InternalApi.pruneNonces();
		if (InternalApi.nonces.has(nonce)) throw new InternalError("Internal request nonce has already been used.", 401);
		InternalApi.nonces.set(nonce, Date.now() + clockSkewMilliseconds * 2);

		return { timestamp, nonce, signature };
	}

	private static assertSignature(settings: InternalSettings, method: string, signedPath: string, verified: InternalSignatureHeaders, bodyHashHex: string): void {
		if (!settings.secret) throw new InternalError("Internal API secret is not configured.", 401);
		const expected = createHmac("sha256", settings.secret).update(`${method}\n${signedPath}\n${verified.timestamp}\n${verified.nonce}\n${bodyHashHex}`).digest("hex");
		const expectedBuffer = Buffer.from(expected, "utf8");
		const signatureBuffer = Buffer.from(verified.signature, "utf8");

		if (expectedBuffer.length !== signatureBuffer.length || !timingSafeEqual(expectedBuffer, signatureBuffer)) throw new InternalError("Invalid internal signature.", 401);
	}

	private static verifySignature(settings: InternalSettings, method: string, signedPath: string, rawBody: Buffer, headers: IncomingMessage["headers"]): void {
		const verified = InternalApi.verifySignatureHeaders(settings, headers);
		const bodyHash = createHash("sha256").update(rawBody).digest("hex");
		InternalApi.assertSignature(settings, method, signedPath, verified, bodyHash);
	}

	private static pruneNonces(): void {
		const now = Date.now();
		for (const [nonce, expiresAt] of InternalApi.nonces) {
			if (expiresAt <= now) InternalApi.nonces.delete(nonce);
		}
	}

	private static readBody(request: IncomingMessage): Promise<Buffer> {
		return new Promise((resolve, reject) => {
			const chunks: Buffer[] = [];
			let size = 0;

			request.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > maximumBodyBytes) {
					reject(new InternalError("Request body is too large.", 413));
					request.destroy();
					return;
				}
				chunks.push(chunk);
			});
			request.on("end", () => resolve(Buffer.concat(chunks)));
			request.on("error", reject);
		});
	}

	private static parseJson(rawBody: Buffer): Record<string, unknown> {
		if (rawBody.length === 0) return {};

		let parsed: unknown;
		try {
			parsed = JSON.parse(rawBody.toString("utf8"));
		} catch {
			throw new InternalError("Request body must be valid JSON.", 400);
		}

		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new InternalError("Request body must be a JSON object.", 400);
		return parsed as Record<string, unknown>;
	}

	private static requireString(value: unknown, name: string): string {
		if (typeof value !== "string" || value === "") throw new InternalError(`Missing or invalid ${name}.`, 400);
		return value;
	}

	private static requireObject(value: unknown, name: string): Record<string, unknown> {
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw new InternalError(`Missing or invalid ${name}.`, 400);
		return value as Record<string, unknown>;
	}

	private static sendJson(response: ServerResponse, status: number, body: unknown): void {
		const payload = JSON.stringify(body);
		response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
		response.end(payload);
	}
}

export const newInternalNonce = (): string => randomUUID();
