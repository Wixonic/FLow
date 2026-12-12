import { isIP } from "node:net";

import { ErrorCode, HTTPCode } from "../../shared/error.ts";
import { resolveInternalKillSwitch, resolveInternalSecret } from "../../shared/secrets-loader.ts";
import {
	INTERNAL_MAX_SKEW_MS,
	INTERNAL_NONCE_HEADER,
	INTERNAL_SIGNATURE_HEADER,
	INTERNAL_TIMESTAMP_HEADER,
	internalBodyHash,
	verifyInternalSignature
} from "../../shared/internal-auth.ts";
import type { Logger } from "../../shared/logger.ts";

import { configuration } from "../config.ts";
import { database } from "../lib/database.ts";
import { hashPassword } from "../lib/password.ts";
import type { Server } from "./server.ts";
import type { HomeserverRequest } from "../lib/request.ts";
import { roomQueue } from "../lib/room-queue.ts";
import { ErrorResponse, type RouteParameters } from "../lib/route.ts";

import { Client } from "./client.ts";
import { Device } from "./device.ts";
import { Event } from "./event.ts";
import { Presence } from "./presence.ts";
import { Room } from "./room.ts";
import { Transaction } from "./transaction.ts";
import { User, type UserKind } from "./user.ts";

// Internal API for trusted local processes (the Discord bridge today).
//
// Security model:
// - Disabled unless a secret of at least 16 characters is configured via
//   FLOW_INTERNAL_SECRET or the `internal.secret` field of
//   `src/secrets.json` (git-ignored). It is resolved on every request so
//   it never lands in the frozen configuration or the repository.
// - Every request carries an HMAC-SHA256 signature (see
//   src/shared/internal-auth.ts) over method, path, timestamp, nonce and
//   the raw body hash. Skew over 60 s and nonce replays are rejected.
// - When the surrounding Server stamps `x-client-ip` (it sanitises the
//   header and fills it from the socket address), non-loopback sources are
//   rejected outright. Direct in-process calls without the header rely on
//   the HMAC alone.
// - FLOW_INTERNAL_KILL_SWITCH=1 or `internal.killSwitch: true` in
//   `src/secrets.json` freezes all writes immediately (503); only the
//   health endpoint keeps answering. Read per request so an operator
//   does not need a restart to pull the switch.
// - Only `ghost` and `bot` users can be provisioned, impersonated or
//   deactivated here. Humans are never touched by this API. Ghost senders
//   are restricted to the `_discord_` namespace and ghosts may not send
//   state events (rooms are shaped by the bot).
// - Every call is audit-logged with action and outcome; bodies and
//   secrets are never logged.

const internalDeviceIdentifier = "internal";

const seenNonces = new Map<string, number>();
let secretWarningEmitted = false;

const readSecret = (): string | undefined => resolveInternalSecret();

const isKillSwitchOn = (): boolean => resolveInternalKillSwitch();

const readField = (body: Record<string, unknown>, field: string): unknown => body[field];

const requireString = (body: Record<string, unknown>, field: string, maximumLength: number = 255): string => {
	const value = body[field];

	if (typeof value !== "string" || value === "" || value.length > maximumLength) throw new ErrorResponse(`The "${field}" field must be a non-empty string.`, {
		errcode: ErrorCode.InvalidParameter
	});

	return value;
};

const optionalString = (body: Record<string, unknown>, field: string, maximumLength: number = 255): string | undefined => {
	const value = body[field];

	if (value === undefined) return undefined;

	if (typeof value !== "string" || value.length > maximumLength) throw new ErrorResponse(`The "${field}" field must be a string.`, {
		errcode: ErrorCode.InvalidParameter
	});

	return value;
};

const isLoopbackAddress = (address: string): boolean => {
	const normalized = address.trim().toLowerCase().replace(/^::ffff:/, "");

	if (normalized === "::1" || normalized === "localhost") return true;

	return normalized.startsWith("127.") && isIP(normalized) !== 0;
};

const pruneNonces = (now: number): void => {
	if (seenNonces.size < 1000) return;

	for (const [nonce, expiresAt] of seenNonces) {
		if (expiresAt <= now) seenNonces.delete(nonce);
	}
};

type InternalHandler = (body: Record<string, unknown>, parameters: RouteParameters) => Promise<Record<string, unknown>> | Record<string, unknown>;

export class InternalHandlers {
	static async handleHealth(logger: Logger, _server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		return InternalHandlers.handle(logger, request, parameters, "health", true, () => ({
			enabled: readSecret() !== undefined,
			kill_switch: isKillSwitchOn()
		}));
	};

	static async handleCreateUser(logger: Logger, _server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		return InternalHandlers.handle(logger, request, parameters, "users.create", false, async (body) => {
			const localpart = requireString(body, "localpart", 64);
			const kindValue = body.kind;

			if (kindValue !== "ghost" && kindValue !== "bot") throw new ErrorResponse("Only ghost and bot users can be provisioned internally.", {
				errcode: ErrorCode.Forbidden
			});

			const kind: UserKind = kindValue;
			const displayName = body.displayname === undefined ? undefined : User.validateDisplayName(body.displayname) ?? undefined;
			const avatarUrl = body.avatar_url === undefined ? undefined : User.validateAvatarUrl(body.avatar_url);

			if (kind === "ghost") {
				if (!localpart.startsWith("_discord_")) throw new ErrorResponse("Ghost localparts must use the \"_discord_\" namespace.", {
					errcode: ErrorCode.InvalidParameter
				});

				if (body.password !== undefined) throw new ErrorResponse("Ghosts cannot have passwords.", {
					errcode: ErrorCode.InvalidParameter
				});
			}

			const existing = User.findByLocalpart(localpart);

			if (existing) {
				if (existing.kind !== kind) throw new ErrorResponse("This localpart already belongs to a user of a different kind.", {
					errcode: ErrorCode.UserInUse
				});

				if (existing.isDeactivated) throw new ErrorResponse("This user is deactivated.", {
					errcode: ErrorCode.Forbidden
				});

				if (displayName !== undefined && displayName !== existing.displayName) User.updateDisplayName(existing.userIdentifier, displayName);
				if (avatarUrl !== undefined && avatarUrl !== existing.avatarUrl) User.updateAvatarUrl(existing.userIdentifier, avatarUrl);

				return {
					user_id: existing.userIdentifier,
					created: false
				};
			}

			let passwordHash: string | null = null;

			if (kind === "bot") {
				const password = User.validatePassword(requireString(body, "password", 512));
				passwordHash = await hashPassword(password);
			}

			const user = User.create({
				localpart,
				kind,
				passwordHash,
				displayName: displayName ?? null,
				allowReservedLocalpart: kind === "ghost"
			});

			if (avatarUrl !== undefined) User.updateAvatarUrl(user.userIdentifier, avatarUrl);

			return {
				user_id: user.userIdentifier,
				created: true
			};
		});
	};

	static async handleUpdateProfile(logger: Logger, _server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		return InternalHandlers.handle(logger, request, parameters, "users.profile", false, (body) => {
			const userIdentifier = parameters.userIdentifier ?? "";
			const user = User.find(userIdentifier);

			if (!user || !user.isLocal || (user.kind !== "ghost" && user.kind !== "bot")) throw new ErrorResponse("User not found.", {
				errcode: ErrorCode.NotFound
			});

			if (user.isDeactivated) throw new ErrorResponse("This user is deactivated.", {
				errcode: ErrorCode.Forbidden
			});

			if (!("displayname" in body) && !("avatar_url" in body)) throw new ErrorResponse("Provide a displayname and/or avatar_url.", {
				errcode: ErrorCode.InvalidParameter
			});

			if ("displayname" in body) User.updateDisplayName(userIdentifier, User.validateDisplayName(body.displayname));
			if ("avatar_url" in body) User.updateAvatarUrl(userIdentifier, User.validateAvatarUrl(body.avatar_url));

			return { user_id: userIdentifier };
		});
	};

	static async handleCreateRoom(logger: Logger, _server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		return InternalHandlers.handle(logger, request, parameters, "rooms.create", false, (body) => {
			const creatorIdentifier = requireString(body, "creator_identifier");
			const creator = User.find(creatorIdentifier);

			if (!creator || !creator.isLocal || creator.kind !== "bot" || creator.isDeactivated) throw new ErrorResponse("Rooms must be created by a local bot user.", {
				errcode: ErrorCode.Forbidden
			});

			const visibilityValue = body.visibility ?? "public";

			if (visibilityValue !== "public" && visibilityValue !== "private") throw new ErrorResponse("Invalid visibility.", {
				errcode: ErrorCode.InvalidParameter
			});

			const aliasLocalpart = body.alias_localpart === undefined ? undefined : Room.validateAliasLocalpart(body.alias_localpart);

			if (aliasLocalpart !== undefined) {
				const existing = Room.findByAlias(Room.buildAlias(aliasLocalpart));

				if (existing) return {
					room_id: existing.roomIdentifier,
					created: false
				};
			}

			const type = optionalString(body, "type", 255);

			if (type !== undefined && type !== "m.space") throw new ErrorResponse("Only m.space rooms can be created internally.", {
				errcode: ErrorCode.InvalidParameter
			});

			const invite: string[] = [];

			if (body.invite !== undefined) {
				if (!Array.isArray(body.invite) || body.invite.length > 100) throw new ErrorResponse("Invalid invite list.", {
					errcode: ErrorCode.InvalidParameter
				});

				for (const entry of body.invite) {
					if (typeof entry !== "string") throw new ErrorResponse("Invalid invite list.", {
						errcode: ErrorCode.InvalidParameter
					});

					invite.push(entry);
				}
			}

			const initialState: Array<{ type: string; stateKey: string; content: Record<string, unknown> }> = [];

			if (body.initial_state !== undefined) {
				if (!Array.isArray(body.initial_state) || body.initial_state.length > 50) throw new ErrorResponse("Invalid initial_state.", {
					errcode: ErrorCode.InvalidParameter
				});

				for (const entry of body.initial_state) {
					if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new ErrorResponse("Invalid initial_state entry.", {
						errcode: ErrorCode.InvalidParameter
					});

					const record = entry as Record<string, unknown>;
					const stateKey = record.state_key ?? "";

					if (typeof stateKey !== "string" || stateKey.length > 255) throw new ErrorResponse("Invalid initial_state entry.", {
						errcode: ErrorCode.InvalidParameter
					});

					if (typeof record.content !== "object" || record.content === null || Array.isArray(record.content)) throw new ErrorResponse("Invalid initial_state entry.", {
						errcode: ErrorCode.InvalidParameter
					});

					initialState.push({
						type: Event.validateEventType(record.type),
						stateKey,
						content: record.content as Record<string, unknown>
					});
				}
			}

			const room = Room.create({
				creatorIdentifier,
				visibility: visibilityValue,
				preset: visibilityValue === "public" ? "public_chat" : "private_chat",
				aliasLocalpart,
				name: optionalString(body, "name", configuration.room.maximumNameLength),
				topic: optionalString(body, "topic", configuration.room.maximumTopicLength),
				invite,
				initialState,
				creationContent: type === undefined ? {} : { type },
				isDirect: false
			});

			return {
				room_id: room.roomIdentifier,
				created: true
			};
		});
	};

	static async handleJoinRoom(logger: Logger, _server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		return InternalHandlers.handle(logger, request, parameters, "rooms.join", false, async (body) => {
			const roomIdentifier = parameters.roomIdentifier ?? "";
			const room = Room.require(roomIdentifier);
			const userIdentifier = requireString(body, "user_id");
			const user = User.find(userIdentifier);

			if (!user || !user.isLocal || (user.kind !== "ghost" && user.kind !== "bot") || user.isDeactivated) throw new ErrorResponse("User not found.", {
				errcode: ErrorCode.NotFound
			});

			const outcome = await roomQueue.run(roomIdentifier, () => {
				const membership = Room.membership(roomIdentifier, userIdentifier);

				if (membership?.membership === "join") return "already-joined";

				if (membership?.membership !== "invite") Room.invite(room, room.creator, userIdentifier);

				Room.join(room, userIdentifier);

				return "joined";
			});

			return {
				room_id: roomIdentifier,
				user_id: userIdentifier,
				joined: outcome === "joined"
			};
		});
	};

	static async handleSendEvent(logger: Logger, _server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		return InternalHandlers.handle(logger, request, parameters, "rooms.send", false, async (body) => {
			const roomIdentifier = parameters.roomIdentifier ?? "";
			const room = Room.require(roomIdentifier);
			const eventType = Event.validateEventType(parameters.eventType ?? "");
			const transactionIdentifier = Event.validateTransactionIdentifier(parameters.transactionIdentifier ?? "");
			const sender = requireString(body, "sender");
			const senderUser = User.find(sender);

			if (!senderUser || !senderUser.isLocal || (senderUser.kind !== "ghost" && senderUser.kind !== "bot") || senderUser.isDeactivated) throw new ErrorResponse("Invalid internal sender.", {
				errcode: ErrorCode.Forbidden
			});

			if (senderUser.kind === "ghost" && !senderUser.localpart.startsWith("_discord_")) throw new ErrorResponse("Ghost senders must use the \"_discord_\" namespace.", {
				errcode: ErrorCode.Forbidden
			});

			const content = body.content;

			if (typeof content !== "object" || content === null || Array.isArray(content)) throw new ErrorResponse("The event content must be an object.", {
				errcode: ErrorCode.InvalidParameter
			});

			const isStateEvent = Event.isStateEventType(eventType);
			const stateKeyValue = readField(body, "state_key");
			let stateKey: string | null = null;

			if (isStateEvent) {
				if (senderUser.kind !== "bot") throw new ErrorResponse("Ghosts cannot send state events.", {
					errcode: ErrorCode.Forbidden
				});

				if (typeof stateKeyValue !== "string" || stateKeyValue.length > configuration.event.maximumStateKeyLength) throw new ErrorResponse("State events require a state_key string.", {
					errcode: ErrorCode.InvalidParameter
				});

				stateKey = stateKeyValue;
			} else if (stateKeyValue !== undefined && stateKeyValue !== null) {
				throw new ErrorResponse("Non-state events must not carry a state_key.", {
					errcode: ErrorCode.InvalidParameter
				});
			}

			const redactsValue = readField(body, "redacts") ?? (content as Record<string, unknown>).redacts;
			let redacts: string | null = null;

			if (redactsValue !== undefined && redactsValue !== null) {
				if (typeof redactsValue !== "string" || redactsValue === "") throw new ErrorResponse("Invalid redacts target.", {
					errcode: ErrorCode.InvalidParameter
				});

				redacts = redactsValue;
			}

			if (eventType === "m.room.redaction" && redacts === null) throw new ErrorResponse("Redactions require a target event.", {
				errcode: ErrorCode.InvalidParameter
			});

			if (eventType !== "m.room.redaction" && redacts !== null) throw new ErrorResponse("Only redactions may carry a target event.", {
				errcode: ErrorCode.InvalidParameter
			});

			// Transactions foreign-key into devices, so the internal
			// pseudo-device must exist before Transaction.save. It never
			// holds an access token (ghosts cannot log in at all, and no
			// token is ever issued for the bot on this device), and it is
			// cascade-deleted with the user on deactivation.
			Device.upsert(sender, internalDeviceIdentifier, "Internal API", Date.now());

			const eventIdentifier = await roomQueue.run(room.roomIdentifier, () => database.transaction(() => {
				const existing = Transaction.find(sender, internalDeviceIdentifier, transactionIdentifier);

				if (existing?.event_identifier) return existing.event_identifier;

				const membership = Room.membership(roomIdentifier, sender);

				if (membership?.membership !== "join") throw new ErrorResponse("The sender is not joined to the room.", {
					errcode: ErrorCode.Forbidden
				});

				const event = Event.create({
					roomIdentifier,
					sender,
					type: eventType,
					stateKey,
					content: content as Record<string, unknown>,
					redacts
				});

				Transaction.save(sender, internalDeviceIdentifier, transactionIdentifier, event.eventIdentifier, {
					event_id: event.eventIdentifier
				});

				return event.eventIdentifier;
			}));

			return { event_id: eventIdentifier };
		});
	};

	static async handleDeactivate(logger: Logger, _server: Server, request: HomeserverRequest, parameters: RouteParameters): Promise<Response> {
		return InternalHandlers.handle(logger, request, parameters, "users.deactivate", false, (body) => {
			const userIdentifier = requireString(body, "user_id");
			const user = User.find(userIdentifier);

			if (!user || !user.isLocal || (user.kind !== "ghost" && user.kind !== "bot")) throw new ErrorResponse("User not found.", {
				errcode: ErrorCode.NotFound
			});

			if (!user.isDeactivated) {
				Presence.set(userIdentifier, "offline", null, false);
				User.deactivate(userIdentifier);
				Client.revokeAll(userIdentifier);
			}

			return {
				user_id: userIdentifier,
				deactivated: true
			};
		});
	};

	private static async handle(
		logger: Logger,
		request: HomeserverRequest,
		parameters: RouteParameters,
		action: string,
		allowWhenKilled: boolean,
		handler: InternalHandler
	): Promise<Response> {
		try {
			const secret = readSecret();

			if (secret === undefined) {
				if (!secretWarningEmitted) {
					secretWarningEmitted = true;
					logger.warn("[Internal] Internal API calls rejected: no internal secret configured (set internal.secret in src/secrets.json or FLOW_INTERNAL_SECRET).");
				}

				throw new ErrorResponse("Internal API is disabled.", {
					errcode: ErrorCode.Forbidden,
					extra: { reason: "disabled" }
				});
			}

			const rawBody = await request.text();

			if (Buffer.byteLength(rawBody, "utf8") > configuration.request.maximumBodyBytes) throw new ErrorResponse("Request body is too large.", {
				errcode: ErrorCode.TooLarge
			});

			// The surrounding Server stamps x-client-ip from the socket
			// address after deleting any client-supplied value. When the
			// header is present we can enforce loopback-only access on top
			// of the HMAC; in-process calls simply have no header.
			const clientAddress = request.headers.get("x-client-ip");

			if (clientAddress !== null && !isLoopbackAddress(clientAddress)) throw new ErrorResponse("Internal API is only available from loopback.", {
				errcode: ErrorCode.Forbidden,
				extra: { reason: "non-loopback" }
			});

			const verification = verifyInternalSignature(secret, {
				method: request.method,
				path: request.path,
				timestamp: Number(request.headers.get(INTERNAL_TIMESTAMP_HEADER) ?? ""),
				nonce: request.headers.get(INTERNAL_NONCE_HEADER) ?? "",
				bodyHash: internalBodyHash(rawBody),
				signature: request.headers.get(INTERNAL_SIGNATURE_HEADER)
			});

			if (!verification.ok) throw new ErrorResponse("Invalid internal signature.", {
				errcode: ErrorCode.Forbidden,
				status: HTTPCode.Unauthorized.Status,
				extra: { reason: verification.reason }
			});

			// The signature is valid, so the nonce is authenticated data:
			// recording it here rejects any replay of this exact request.
			const nonce = request.headers.get(INTERNAL_NONCE_HEADER) ?? "";
			const now = Date.now();
			pruneNonces(now);

			if (seenNonces.has(nonce)) throw new ErrorResponse("Internal nonce replay detected.", {
				errcode: ErrorCode.Forbidden,
				status: HTTPCode.Unauthorized.Status,
				extra: { reason: "nonce-replay" }
			});

			seenNonces.set(nonce, now + INTERNAL_MAX_SKEW_MS * 2);

			if (!allowWhenKilled && isKillSwitchOn()) throw new ErrorResponse("Internal API is frozen by the kill switch.", {
				errcode: ErrorCode.Forbidden,
				status: HTTPCode.ServiceUnavailable.Status,
				extra: { reason: "kill-switch" }
			});

			let body: Record<string, unknown> = {};

			if (rawBody.trim() !== "") {
				const parsed: unknown = JSON.parse(rawBody);

				if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ErrorResponse("Request body must be a JSON object.", {
					errcode: ErrorCode.BadJson
				});

				body = parsed as Record<string, unknown>;
			}

			const result = await handler(body, parameters);

			logger.info(`[Internal] ${action} accepted.`);

			return Response.json(result);
		} catch (error) {
			const reason = error instanceof ErrorResponse
				? `${error.errcode}${typeof error.extra.reason === "string" ? `:${error.extra.reason}` : ""}`
				: "internal-error";

			logger.warn(`[Internal] ${action} rejected (${reason}).`);

			throw error;
		}
	};
}
