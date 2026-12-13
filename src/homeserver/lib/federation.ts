import { randomBytes } from "node:crypto";

import { ErrorCode, HTTPCode } from "../../shared/error.ts";
import { logger } from "../../shared/logger.ts";

import { configuration } from "../config.ts";
import { Event } from "../components/event.ts";
import { Media } from "../components/media.ts";
import { Room } from "../components/room.ts";
import { User } from "../components/user.ts";

import { database } from "./database.ts";
import { FederationOutbox } from "./federation-outbox.ts";
import { Identifiers } from "./identifiers.ts";
import { Network } from "./network.ts";
import { ErrorResponse } from "./route.ts";
import { Signing } from "./signing.ts";
import { stream } from "./stream.ts";

interface RemoteKeyRow {
	server_name: string;
	key_identifier: string;
	public_key: string;
	valid_until_ts: number;
	fetched_at: number;
};

interface CachedBaseUrl {
	baseUrl: string;
	expiresAt: number;
	allowInsecure: boolean;
};

interface CachedKeyEntry {
	publicKey: string;
	validUntilTs: number;
};

interface CachedServerKeys {
	verifyKeys: Map<string, CachedKeyEntry>;
	oldVerifyKeys: Map<string, CachedKeyEntry>;
	expiresAt: number;
};

export interface FederationRequestOptions {
	timeoutMilliseconds?: number;
	headers?: Readonly<Record<string, string>>;
};

export interface JoinRoomResult {
	roomIdentifier: string;
	eventIdentifier: string;
};

const federationLogger = logger.clone("[Federation]");
const baseUrlLifetimeMilliseconds = 60 * 60 * 1_000;
const strippedStateTypes = new Set([
	"m.room.create",
	"m.room.name",
	"m.room.topic",
	"m.room.avatar",
	"m.room.canonical_alias",
	"m.room.join_rules",
	"m.room.encryption",
	"m.room.member"
]);

export class Federation {
	private static readonly baseUrlCache = new Map<string, CachedBaseUrl>();

	private static readonly keyCache = new Map<string, CachedServerKeys>();

	private static readonly transactionQueues = new Map<string, Promise<void>>();

	static requireEnabled(): void {
		if (!configuration.federation.enabled) throw new ErrorResponse("Federation is disabled on this homeserver.", {
			errcode: ErrorCode.Forbidden
		});
	};

	static async resolveBaseUrl(serverName: string): Promise<string> {
		const resolved = await Federation.resolveTarget(serverName);

		return resolved.baseUrl;
	};

	static async getServerKeys(serverName: string, forceRefresh: boolean = false): Promise<CachedServerKeys> {
		const normalized = Identifiers.validateServerName(serverName);

		if (FederationOutbox.isBlockedServer(normalized)) throw new ErrorResponse("This server is blocked.", {
			errcode: ErrorCode.Forbidden
		});

		const now = Date.now();

		if (!forceRefresh) {
			const cached = Federation.keyCache.get(normalized);

			if (cached && cached.expiresAt > now) return cached;

			const rows = database.connection.prepare(`
				SELECT server_name, key_identifier, public_key, valid_until_ts, fetched_at
				FROM remote_server_keys
				WHERE server_name = ?
			`).all(normalized) as unknown as RemoteKeyRow[];

			const verifyKeys = new Map<string, CachedKeyEntry>();
			const oldVerifyKeys = new Map<string, CachedKeyEntry>();
			let maximumValidUntil = 0;

			for (const row of rows) {
				const validUntilTs = Number(row.valid_until_ts);

				if (validUntilTs > now + 60_000) {
					verifyKeys.set(row.key_identifier, {
						publicKey: row.public_key,
						validUntilTs
					});
					maximumValidUntil = Math.max(maximumValidUntil, validUntilTs);
				} else oldVerifyKeys.set(row.key_identifier, {
					publicKey: row.public_key,
					validUntilTs
				});
			}

			if (verifyKeys.size > 0) {
				const cachedEntry: CachedServerKeys = {
					verifyKeys,
					oldVerifyKeys,
					expiresAt: maximumValidUntil
				};

				Federation.keyCache.set(normalized, cachedEntry);

				return cachedEntry;
			}
		}

		const target = await Federation.resolveTarget(normalized);
		const url = new URL(`${target.baseUrl}/_matrix/key/v2/server`);

		await Federation.assertTargetAllowed(url, target.allowInsecure);

		let response: Response;

		try {
			response = await fetch(url, {
				headers: {
					"Accept": "application/json"
				},
				redirect: "error",
				signal: AbortSignal.timeout(configuration.federation.requestTimeoutMilliseconds)
			});
		} catch (error) {
			throw new ErrorResponse(`Could not reach the key server of "${normalized}".`, {
				errcode: ErrorCode.Unknown,
				status: HTTPCode.InternalServerError.Status,
				cause: error
			});
		}

		if (!response.ok) throw new ErrorResponse(`The key server of "${normalized}" answered ${response.status}.`, {
			errcode: ErrorCode.Unknown,
			status: HTTPCode.InternalServerError.Status
		});

		const body: unknown = await response.json();

		if (typeof body !== "object" || body === null || Array.isArray(body)) throw new ErrorResponse(`The key server of "${normalized}" returned invalid data.`, {
			errcode: ErrorCode.Unknown
		});

		const keyResponse = body as Record<string, unknown>;

		if (typeof keyResponse.server_name !== "string" || Identifiers.normalizeServerName(keyResponse.server_name) !== normalized) throw new ErrorResponse(`The key server of "${normalized}" returned a mismatched server_name.`, {
			errcode: ErrorCode.Forbidden
		});

		if (typeof keyResponse.valid_until_ts !== "number" || !Number.isFinite(keyResponse.valid_until_ts) || keyResponse.valid_until_ts <= now) throw new ErrorResponse(`The key response of "${normalized}" is expired or invalid.`, {
			errcode: ErrorCode.Forbidden
		});

		const verifyKeys = new Map<string, CachedKeyEntry>();
		const oldVerifyKeys = new Map<string, CachedKeyEntry>();
		const validUntil = Math.min(keyResponse.valid_until_ts, now + configuration.federation.keyValidityMilliseconds);
		const rawVerifyKeys = keyResponse.verify_keys;

		if (typeof rawVerifyKeys === "object" && rawVerifyKeys !== null && !Array.isArray(rawVerifyKeys)) {
			for (const [keyIdentifier, keyValue] of Object.entries(rawVerifyKeys as Record<string, unknown>)) {
				if (typeof keyValue !== "object" || keyValue === null || Array.isArray(keyValue)) continue;

				const key = (keyValue as Record<string, unknown>).key;

				if (typeof key === "string") verifyKeys.set(keyIdentifier, {
					publicKey: key,
					validUntilTs: validUntil
				});
			}
		}

		if (verifyKeys.size === 0) throw new ErrorResponse(`The key server of "${normalized}" returned no active keys.`, {
			errcode: ErrorCode.Unknown
		});

		let verified = false;

		for (const [keyIdentifier, entry] of verifyKeys) {
			if (Signing.verify(normalized, keyIdentifier, entry.publicKey, keyResponse)) {
				verified = true;
				break;
			}
		}

		if (!verified) throw new ErrorResponse(`The key response of "${normalized}" is not correctly signed.`, {
			errcode: ErrorCode.Forbidden
		});

		const rawOldKeys = keyResponse.old_verify_keys;

		if (typeof rawOldKeys === "object" && rawOldKeys !== null && !Array.isArray(rawOldKeys)) {
			for (const [keyIdentifier, keyValue] of Object.entries(rawOldKeys as Record<string, unknown>)) {
				if (verifyKeys.has(keyIdentifier)) continue;
				if (typeof keyValue !== "object" || keyValue === null || Array.isArray(keyValue)) continue;

				const record = keyValue as Record<string, unknown>;
				const key = record.key;
				const expiredTimestamp = record.expired_ts;

				if (typeof key === "string" && typeof expiredTimestamp === "number" && Number.isSafeInteger(expiredTimestamp) && expiredTimestamp > 0) oldVerifyKeys.set(keyIdentifier, {
					publicKey: key,
					validUntilTs: expiredTimestamp
				});
			}
		}

		database.transaction(() => {
			database.connection.prepare("DELETE FROM remote_server_keys WHERE server_name = ?").run(normalized);

			const statement = database.connection.prepare(`
				INSERT INTO remote_server_keys (server_name, key_identifier, public_key, valid_until_ts, fetched_at)
				VALUES (?, ?, ?, ?, ?)
			`);

			for (const [keyIdentifier, entry] of verifyKeys) statement.run(normalized, keyIdentifier, entry.publicKey, entry.validUntilTs, now);
			for (const [keyIdentifier, entry] of oldVerifyKeys) statement.run(normalized, keyIdentifier, entry.publicKey, entry.validUntilTs, now);
		});

		const result: CachedServerKeys = {
			verifyKeys,
			oldVerifyKeys,
			expiresAt: validUntil
		};

		Federation.keyCache.set(normalized, result);

		return result;
	};

	static async verifyEvent(event: Record<string, unknown>, eventIdentifier?: string, roomVersion?: string, roomIdentifier?: string): Promise<void> {
		Federation.requireEnabled();

		if (typeof event.sender !== "string") throw new ErrorResponse("The event has no sender.", {
			errcode: ErrorCode.BadJson
		});

		const sender = Identifiers.parseUserIdentifier(event.sender);

		if (!sender) throw new ErrorResponse("Invalid event sender.", {
			errcode: ErrorCode.BadJson
		});

		if (FederationOutbox.isBlockedServer(sender.serverName)) throw new ErrorResponse("The sender's server is blocked.", {
			errcode: ErrorCode.Forbidden
		});

		const effectiveRoomIdentifier = typeof event.room_id === "string" ? event.room_id : roomIdentifier;

		if (effectiveRoomIdentifier !== undefined && !FederationOutbox.isDestinationAllowed(effectiveRoomIdentifier, sender.serverName)) throw new ErrorResponse("The sender's server is not allowed by the room ACL.", {
			errcode: ErrorCode.Forbidden
		});

		const computed = Event.computeReferenceHash(event, roomVersion);

		if (eventIdentifier !== undefined && eventIdentifier !== computed) throw new ErrorResponse("The event identifier does not match the event.", {
			errcode: ErrorCode.BadJson
		});

		if (!Event.verifyContentHash(event)) throw new ErrorResponse("The event content hash is invalid.", {
			errcode: ErrorCode.BadJson
		});

		const signatures = Signing.readSignatures(event);
		const serverSignatures = signatures[sender.serverName];

		if (!serverSignatures || Object.keys(serverSignatures).length === 0) throw new ErrorResponse("The event is not signed by its sender's server.", {
			errcode: ErrorCode.Forbidden
		});

		if (Identifiers.isLocalServer(sender.serverName)) {
			const key = Signing.currentKey();

			if (!Event.verifySignature(sender.serverName, key.key_identifier, key.public_key, event, roomVersion)) throw new ErrorResponse("The local event signature is invalid.", {
				errcode: ErrorCode.Forbidden
			});

			return;
		}

		const keys = await Federation.getServerKeys(sender.serverName);

		if (Federation.verifyEventWithKeys(event, sender.serverName, serverSignatures, keys, roomVersion)) return;

		// A remote server may have rotated its key since the last fetch.
		const refreshed = await Federation.getServerKeys(sender.serverName, true);

		if (Federation.verifyEventWithKeys(event, sender.serverName, serverSignatures, refreshed, roomVersion)) return;

		throw new ErrorResponse("The event signature is invalid.", {
			errcode: ErrorCode.Forbidden
		});
	};

	static async broadcastDeviceListUpdate(userIdentifier: string, deviceIdentifier: string, streamIdentifier: number, keys?: Record<string, unknown>, deleted: boolean = false): Promise<void> {
		const content: Record<string, unknown> = {
			user_id: userIdentifier,
			device_id: deviceIdentifier,
			stream_id: streamIdentifier,
			prev_id: [],
			deleted
		};

		if (keys !== undefined) content.keys = keys;

		const edu = {
			edu_type: "m.device_list_update",
			content
		};

		const destinations = FederationOutbox.destinationsForUser(userIdentifier).filter((destination) => !FederationOutbox.isBlockedServer(destination));

		await Promise.allSettled(destinations.map(async (destination) => {
			try {
				await Federation.sendEduWithRetry(destination, [edu], 2);
			} catch (error) {
				federationLogger.debug(`Could not deliver a device list update to "${destination}":`, error);
			}
		}));
	};

	static async sendPresence(userIdentifier: string, content: Record<string, unknown>): Promise<void> {
		if (!configuration.presence.federate) return;

		const edu = {
			edu_type: "m.presence",
			content
		};

		const destinations = FederationOutbox.destinationsForUser(userIdentifier).filter((destination) => !FederationOutbox.isBlockedServer(destination));

		await Promise.allSettled(destinations.map(async (destination) => {
			try {
				await Federation.sendTransaction(destination, [], [edu]);
			} catch (error) {
				federationLogger.debug(`Could not deliver presence to "${destination}":`, error);
			}
		}));
	};

	static async ingestPdu(origin: string, pdu: Record<string, unknown>, eventIdentifier?: string): Promise<Event> {
		const roomIdentifier = Federation.inferPduRoomIdentifier(pdu, eventIdentifier);

		if (!roomIdentifier) throw new ErrorResponse("The event has no room identifier.", {
			errcode: ErrorCode.BadJson
		});

		const initialRoomVersion = Federation.eventRoomVersion(pdu, Room.find(roomIdentifier)?.roomVersion);

		await Federation.verifyEvent(pdu, eventIdentifier, initialRoomVersion, roomIdentifier);

		if (Federation.missingEventIdentifiers(pdu).length > 0) await Federation.repairMissingEvents(origin, roomIdentifier, pdu, initialRoomVersion);

		const roomVersion = Federation.eventRoomVersion(pdu, Room.find(roomIdentifier)?.roomVersion) ?? initialRoomVersion;

		try {
			return Event.ingest(pdu, {
				eventIdentifier,
				roomIdentifier,
				roomVersion,
				origin,
				relay: true,
				useAuthEvents: true,
				allowMissingRedactionTarget: true
			});
		} catch (error) {
			const identifier = eventIdentifier ?? Event.computeReferenceHash(pdu, roomVersion);
			const message = error instanceof Error ? error.message : String(error);
			const transient = Federation.missingEventIdentifiers(pdu).length > 0
				|| message.includes("room does not exist")
				|| message.includes("has no create event")
				|| message.includes("missing auth events")
				|| message.includes("sender is not joined");

			if (!transient) throw error;

			FederationOutbox.storePending(origin, roomIdentifier, identifier, pdu, error);

			throw new ErrorResponse("The event has missing ancestors and was queued for later.", {
				errcode: ErrorCode.Unknown,
				cause: error
			});
		}
	};

	static async processPendingEvents(): Promise<number> {
		const rows = FederationOutbox.pendingEvents(Date.now(), 50);
		let processed = 0;

		for (const row of rows) {
			let pdu: Record<string, unknown>;

			try {
				const parsed: unknown = JSON.parse(row.pdu);

				if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
					FederationOutbox.deletePending(row.event_identifier);

					continue;
				}

				pdu = parsed as Record<string, unknown>;
			} catch {
				FederationOutbox.deletePending(row.event_identifier);

				continue;
			}

			try {
				await Federation.ingestPdu(row.origin, pdu, row.event_identifier);
				FederationOutbox.deletePending(row.event_identifier);
				processed++;
			} catch (error) {
				FederationOutbox.markPendingFailed(row, error, Date.now());
			}
		}

		return processed;
	};

	static async backfill(roomIdentifier: string, fromEventIdentifier: string | undefined, limit: number = configuration.federation.backfillLimit): Promise<number> {
		const room = Room.find(roomIdentifier);

		if (!room || !room.isRemote) return 0;

		const state = FederationOutbox.backfill(roomIdentifier);

		if (state?.complete === 1) return 0;

		const boundary = fromEventIdentifier ?? Event.getOldest(roomIdentifier)?.eventIdentifier;

		if (!boundary) return 0;

		const destinations = [room.serverName, ...FederationOutbox.destinations(roomIdentifier).filter((serverName) => serverName !== room.serverName)]
			.filter((serverName) => FederationOutbox.isDestinationAllowed(roomIdentifier, serverName));
		let pdus: Record<string, unknown>[] = [];
		let fetched = false;

		for (const destination of destinations) {
			try {
				const response = await Federation.request(destination, "GET", `/_matrix/federation/v1/backfill/${encodeURIComponent(roomIdentifier)}?v=${encodeURIComponent(boundary)}&limit=${limit}`);
				pdus = Federation.readPduArray(response.pdus);
				fetched = true;

				break;
			} catch (error) {
				federationLogger.debug(`Could not backfill "${roomIdentifier}" from "${destination}":`, error);
			}
		}

		if (!fetched) return 0;

		if (pdus.length === 0) {
			FederationOutbox.setBackfill(roomIdentifier, boundary, true);

			return 0;
		}

		const sortedDescending = [...pdus].sort((left, right) => {
			const leftDepth = typeof left.depth === "number" ? left.depth : 0;
			const rightDepth = typeof right.depth === "number" ? right.depth : 0;

			if (leftDepth !== rightDepth) return rightDepth - leftDepth;

			return String(right.event_id ?? right.origin_server_ts ?? "").localeCompare(String(left.event_id ?? left.origin_server_ts ?? ""));
		});

		const streamOrderings = new Map<string, number>();

		for (const pdu of sortedDescending) {
			const identifier = typeof pdu.event_id === "string" ? pdu.event_id : Event.computeReferenceHash(pdu, room.roomVersion);

			if (!Event.findAny(identifier) && !streamOrderings.has(identifier)) streamOrderings.set(identifier, stream.historyNext());
		}

		await Federation.ensureAuthEvents(destinations, roomIdentifier, sortedDescending, room.roomVersion);

		const sortedAscending = Federation.topologicalSort(sortedDescending, room.roomVersion);

		let ingested = 0;
		let oldestIdentifier = boundary;

		for (const pdu of sortedAscending) {
			const identifier = typeof pdu.event_id === "string" ? pdu.event_id : Event.computeReferenceHash(pdu, room.roomVersion);

			if (Event.findAny(identifier) || !Federation.belongsToRoom(pdu, roomIdentifier, room.roomVersion)) continue;

			try {
				await Federation.verifyEvent(pdu, identifier, room.roomVersion, roomIdentifier);
				Event.ingest(pdu, {
					eventIdentifier: identifier,
					roomIdentifier,
					roomVersion: room.roomVersion,
					useAuthEvents: true,
					allowMissingRedactionTarget: true,
					relay: false,
					origin: room.serverName,
					streamOrdering: streamOrderings.get(identifier) ?? stream.historyNext()
				});

				ingested++;
			} catch (error) {
				federationLogger.debug(`Ignoring a backfilled event from "${roomIdentifier}":`, error);
			}
		}

		const lastPdu = sortedDescending[sortedDescending.length - 1];

		if (lastPdu !== undefined) oldestIdentifier = typeof lastPdu.event_id === "string" ? lastPdu.event_id : Event.computeReferenceHash(lastPdu, room.roomVersion);

		FederationOutbox.setBackfill(roomIdentifier, oldestIdentifier, pdus.length < limit);

		return ingested;
	};

	static missingEventIdentifiers(event: Record<string, unknown>): string[] {
		const identifiers = [
			...Federation.readStringArray(event.prev_events),
			...Federation.readStringArray(event.auth_events)
		];
		const missing = new Set<string>();

		for (const identifier of identifiers) {
			if (!Event.findAny(identifier)) missing.add(identifier);
		}

		return [...missing];
	};

	static async repairMissingEvents(origin: string, roomIdentifier: string, pdu: Record<string, unknown>, roomVersion?: string): Promise<void> {
		const missing = Federation.missingEventIdentifiers(pdu);

		if (missing.length === 0) return;

		const room = Room.find(roomIdentifier);
		const resolvedRoomVersion = roomVersion ?? room?.roomVersion;
		const eventIdentifier = typeof pdu.event_id === "string" ? pdu.event_id : Event.computeReferenceHash(pdu, resolvedRoomVersion);
		const known = [...Federation.readStringArray(pdu.prev_events), ...Federation.readStringArray(pdu.auth_events)].filter((identifier) => Event.findAny(identifier));
		const destinations = [origin, room?.serverName].filter((destination): destination is string => typeof destination === "string");
		let fetched: Record<string, unknown>[] = [];

		for (const destination of destinations) {
			try {
				fetched = await Federation.fetchMissingEvents(destination, roomIdentifier, known, [eventIdentifier], configuration.federation.maximumMissingEvents);

				if (fetched.length > 0) break;
			} catch (error) {
				federationLogger.debug(`Could not fetch missing events for "${roomIdentifier}" from "${destination}":`, error);
			}
		}

		const sorted = Federation.topologicalSort(fetched, resolvedRoomVersion);

		for (const event of sorted) {
			const currentRoomVersion = Federation.eventRoomVersion(event, resolvedRoomVersion ?? Room.find(roomIdentifier)?.roomVersion);
			const identifier = typeof event.event_id === "string" ? event.event_id : Event.computeReferenceHash(event, currentRoomVersion);

			if (Event.findAny(identifier)) continue;
			if (!Federation.belongsToRoom(event, roomIdentifier, currentRoomVersion)) continue;

			try {
				await Federation.verifyEvent(event, identifier, currentRoomVersion, roomIdentifier);
				Event.ingest(event, {
					eventIdentifier: identifier,
					roomIdentifier,
					roomVersion: currentRoomVersion,
					useAuthEvents: true,
					allowMissingRedactionTarget: true,
					relay: false,
					origin
				});
			} catch (error) {
				federationLogger.debug(`Could not repair a missing event for "${roomIdentifier}":`, error);
			}
		}
	};

	static async requestRaw(
		destination: string,
		method: "GET" | "POST" | "PUT" | "DELETE",
		path: string,
		body?: Record<string, unknown>,
		options: FederationRequestOptions = {}
	): Promise<Response> {
		Federation.requireEnabled();

		if (FederationOutbox.isBlockedServer(destination)) throw new ErrorResponse("This server is blocked.", {
			errcode: ErrorCode.Forbidden
		});

		const resolved = await Federation.resolveTarget(destination);
		const target = new URL(`${resolved.baseUrl}${path}`);

		await Federation.assertTargetAllowed(target, resolved.allowInsecure);

		const uri = `${target.pathname}${target.search}`;
		const headers = new Headers({
			"Accept": "application/json"
		});
		const signable: Record<string, unknown> = {
			method,
			uri,
			origin: configuration.server.name,
			destination: Identifiers.normalizeServerName(destination)
		};

		if (body !== undefined) {
			headers.set("Content-Type", "application/json");
			signable.content = body;
		}

		if (options.headers !== undefined) {
			for (const [name, value] of Object.entries(options.headers)) headers.set(name, value);
		}

		const signatures = Signing.sign(signable, configuration.server.name);
		const key = Signing.currentKey();
		const signature = signatures[configuration.server.name]?.[key.key_identifier];

		if (!signature) throw new Error("The request could not be signed.");

		headers.set("Authorization", `X-Matrix origin="${configuration.server.name}",destination="${Identifiers.normalizeServerName(destination)}",key="${key.key_identifier}",sig="${signature}"`);

		return fetch(target, {
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
			redirect: "error",
			signal: AbortSignal.timeout(options.timeoutMilliseconds ?? configuration.federation.requestTimeoutMilliseconds)
		});
	};

	static async request<T extends Record<string, unknown>>(
		destination: string,
		method: "GET" | "POST" | "PUT" | "DELETE",
		path: string,
		body?: Record<string, unknown>,
		options: FederationRequestOptions = {}
	): Promise<T> {
		let response: Response;

		try {
			response = await Federation.requestRaw(destination, method, path, body, options);
		} catch (error) {
			throw new ErrorResponse(`Could not reach "${destination}".`, {
				errcode: ErrorCode.Unknown,
				status: HTTPCode.InternalServerError.Status,
				cause: error
			});
		}

		const text = await response.text();

		if (!response.ok) {
			let message = `"${destination}" answered ${response.status}.`;
			let errcode: ErrorCode = ErrorCode.Unknown;

			try {
				const parsed: unknown = JSON.parse(text);

				if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
					const record = parsed as Record<string, unknown>;

					if (typeof record.error === "string") message = record.error;
					if (typeof record.errcode === "string") errcode = record.errcode as ErrorCode;
				}
			} catch {
				// Keep the generic message.
			}

			throw new ErrorResponse(message, {
				errcode,
				status: response.status
			});
		}

		if (text.trim() === "") return {} as T;

		let parsed: unknown;

		try {
			parsed = JSON.parse(text);
		} catch (error) {
			throw new ErrorResponse(`"${destination}" returned invalid JSON.`, {
				errcode: ErrorCode.Unknown,
				cause: error
			});
		}

		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new ErrorResponse(`"${destination}" returned invalid JSON.`, {
			errcode: ErrorCode.Unknown
		});

		return parsed as T;
	};

	static async verifyRequest(request: Request, bodyText?: string): Promise<string> {
		Federation.requireEnabled();

		const header = request.headers.get("authorization");

		if (header === null || !header.startsWith("X-Matrix ")) throw new ErrorResponse("Missing federation authorization.", {
			errcode: ErrorCode.MissingToken,
			status: HTTPCode.Unauthorized.Status,
			statusText: HTTPCode.Unauthorized.StatusText
		});

		const parameters: Record<string, string> = {};

		for (const match of header.slice("X-Matrix ".length).matchAll(/([A-Za-z_]+)="([^"]*)"/g)) {
			const name = match[1];
			const value = match[2];

			if (name !== undefined && value !== undefined) parameters[name.toLowerCase()] = value;
		}

		const origin = parameters.origin;
		const destination = parameters.destination;
		const keyIdentifier = parameters.key;
		const signature = parameters.sig;

		if (!origin || !destination || !keyIdentifier || !signature) throw new ErrorResponse("Incomplete federation authorization.", {
			errcode: ErrorCode.Forbidden
		});

		if (!Identifiers.isLocalServer(destination)) throw new ErrorResponse("The federation request is addressed to another server.", {
			errcode: ErrorCode.Forbidden
		});

		if (Identifiers.isLocalServer(origin)) throw new ErrorResponse("A server cannot federate with itself.", {
			errcode: ErrorCode.Forbidden
		});

		const normalizedOrigin = Identifiers.normalizeServerName(origin);

		if (FederationOutbox.isBlockedServer(normalizedOrigin)) throw new ErrorResponse("This server is blocked.", {
			errcode: ErrorCode.Forbidden
		});

		const uri = `${new URL(request.url).pathname}${new URL(request.url).search}`;
		const signable: Record<string, unknown> = {
			method: request.method.toUpperCase(),
			uri,
			origin: normalizedOrigin,
			destination: Identifiers.normalizeServerName(destination)
		};

		if (bodyText !== undefined && bodyText.trim() !== "") {
			try {
				signable.content = JSON.parse(bodyText);
			} catch (error) {
				throw new ErrorResponse("The request body is not valid JSON.", {
					errcode: ErrorCode.NotJson,
					cause: error
				});
			}
		}

		const verifyWith = async (forceRefresh: boolean): Promise<boolean> => {
			const keys = await Federation.getServerKeys(normalizedOrigin, forceRefresh);
			const entry = keys.verifyKeys.get(keyIdentifier);
			const now = Date.now();

			if (!entry || entry.validUntilTs <= now) return false;

			// The signature lives in the Authorization header, not in the signed
			// object, so it has to be injected before verification.
			return Signing.verify(normalizedOrigin, keyIdentifier, entry.publicKey, {
				...signable,
				signatures: {
					[normalizedOrigin]: {
						[keyIdentifier]: signature
					}
				}
			});
		};

		if (await verifyWith(false)) return normalizedOrigin;
		if (await verifyWith(true)) return normalizedOrigin;

		throw new ErrorResponse("Invalid federation signature.", {
			errcode: ErrorCode.Forbidden
		});
	};

	static async sendTransaction(destination: string, pdus: readonly Record<string, unknown>[], edus: readonly Record<string, unknown>[]): Promise<void> {
		const normalized = Identifiers.normalizeServerName(destination);
		const previous = Federation.transactionQueues.get(normalized) ?? Promise.resolve();
		const next = previous.catch(() => undefined).then(async () => {
			const transactionIdentifier = `${Date.now()}-${randomBytes(8).toString("hex")}`;

			await Federation.request(normalized, "PUT", `/_matrix/federation/v1/send/${transactionIdentifier}`, {
				origin: configuration.server.name,
				origin_server_ts: Date.now(),
				pdus,
				edus
			});
		});

		Federation.transactionQueues.set(normalized, next);

		try {
			await next;
		} finally {
			if (Federation.transactionQueues.get(normalized) === next) Federation.transactionQueues.delete(normalized);
		}
	};

	private static async sendEduWithRetry(destination: string, edus: readonly Record<string, unknown>[], maximumAttempts: number): Promise<void> {
		let lastError: unknown;

		for (let attempt = 0; attempt < Math.max(1, maximumAttempts); attempt++) {
			try {
				await Federation.sendTransaction(destination, [], edus);

				return;
			} catch (error) {
				lastError = error;

				if (attempt + 1 < maximumAttempts) await new Promise((resolve) => setTimeout(resolve, 1_000 * (attempt + 1)));
			}
		}

		throw lastError instanceof Error ? lastError : new Error("Federation EDU delivery failed.");
	};

	static async sendInvite(destination: string, roomVersion: string, event: Record<string, unknown>, inviteRoomState: readonly Record<string, unknown>[], explicitRoomIdentifier?: string): Promise<void> {
		const roomIdentifier = typeof event.room_id === "string" ? event.room_id : explicitRoomIdentifier;
		const eventIdentifier = Event.computeReferenceHash(event, roomVersion);

		if (typeof roomIdentifier !== "string") throw new Error("The invite event has no room identifier.");

		await Federation.request(destination, "PUT", `/_matrix/federation/v2/invite/${encodeURIComponent(roomIdentifier)}/${encodeURIComponent(eventIdentifier)}`, {
			room_version: roomVersion,
			event,
			invite_room_state: inviteRoomState
		});
	};

	static async broadcastEdu(roomIdentifier: string, eventType: string, content: Record<string, unknown>, excludedServers: readonly string[] = []): Promise<void> {
		if (!configuration.federation.enabled) return;

		const excluded = new Set(excludedServers.map((serverName) => Identifiers.normalizeServerName(serverName)));
		const edu = {
			edu_type: eventType,
			content
		};

		const destinations = FederationOutbox.destinations(roomIdentifier, true).filter((destination) => !excluded.has(destination) && FederationOutbox.isDestinationAllowed(roomIdentifier, destination));

		// Receipts reference PDUs that may still be queued in the outbox; retry so
		// a receipt sent before its PDU lands is not rejected and lost by the peer.
		const attempts = eventType === "m.receipt" ? 3 : 1;

		await Promise.allSettled(destinations.map(async (destination) => {
			try {
				await Federation.sendEduWithRetry(destination, [edu], attempts);
			} catch (error) {
				federationLogger.debug(`Could not deliver "${eventType}" EDU to "${destination}":`, error);
			}
		}));
	};

	static async sendToDevice(destination: string, sender: string, eventType: string, messages: Record<string, unknown>): Promise<void> {
		const messageIdentifier = `${Date.now()}-${randomBytes(8).toString("hex")}`;

		// Room keys and other to-device material are single-shot by nature; retry
		// transient failures reusing the same message_id so peers can deduplicate.
		await Federation.sendEduWithRetry(destination, [
			{
				edu_type: "m.direct_to_device",
				content: {
					sender,
					type: eventType,
					message_id: messageIdentifier,
					messages
				}
			}
		], 3);
	};

	static async queryKeys(requestedUsers: Record<string, unknown>): Promise<Record<string, unknown>> {
		return Federation.queryServers("user/keys/query", requestedUsers);
	};

	static async claimKeys(requestedKeys: Record<string, unknown>): Promise<Record<string, unknown>> {
		return Federation.queryServers("user/keys/claim", requestedKeys);
	};

	static async fetchProfile(userIdentifier: string): Promise<User> {
		const parsed = Identifiers.parseUserIdentifier(userIdentifier);

		if (!parsed) throw new ErrorResponse("Invalid user identifier.", {
			errcode: ErrorCode.InvalidParameter
		});

		if (Identifiers.isLocalServer(parsed.serverName)) {
			const localUser = User.resolve(userIdentifier);

			if (!localUser) throw new ErrorResponse("User not found.", {
				errcode: ErrorCode.NotFound
			});

			return localUser;
		}

		const user = User.ensureRemote(userIdentifier);

		const response = await Federation.request(parsed.serverName, "GET", `/_matrix/federation/v1/query/profile?user_id=${encodeURIComponent(userIdentifier)}`);
		const displayName = typeof response.displayname === "string" ? response.displayname : null;
		const avatarUrl = typeof response.avatar_url === "string" ? response.avatar_url : null;

		User.updateProfile(user.userIdentifier, displayName, avatarUrl);

		return User.require(user.userIdentifier);
	};

	static async queryDirectory(roomAlias: string): Promise<{ roomIdentifier: string; servers: string[] }> {
		const parsed = Identifiers.parseAlias(roomAlias);

		if (!parsed) throw new ErrorResponse("Invalid room alias.", {
			errcode: ErrorCode.InvalidParameter
		});

		const response = await Federation.request(parsed.serverName, "GET", `/_matrix/federation/v1/query/directory?room_alias=${encodeURIComponent(roomAlias)}`);

		if (typeof response.room_id !== "string") throw new ErrorResponse("The remote directory returned no room identifier.", {
			errcode: ErrorCode.Unknown
		});

		return {
			roomIdentifier: response.room_id,
			servers: Array.isArray(response.servers) ? response.servers.filter((server): server is string => typeof server === "string") : [parsed.serverName]
		};
	};

	static async joinRemoteRoom(identifierOrAlias: string, userIdentifier: string, viaServers: readonly string[] = []): Promise<JoinRoomResult> {
		const user = User.require(userIdentifier);

		let roomIdentifier = identifierOrAlias.trim();
		const directoryServers: string[] = [];

		if (roomIdentifier.startsWith("#")) {
			const directory = await Federation.queryDirectory(roomIdentifier);

			roomIdentifier = directory.roomIdentifier;
			directoryServers.push(...directory.servers);
		}

		const parsed = Identifiers.parseRoomIdentifier(roomIdentifier);

		if (!parsed) throw new ErrorResponse("Invalid room identifier.", {
			errcode: ErrorCode.InvalidParameter
		});

		if (parsed.serverName !== undefined && Identifiers.isLocalServer(parsed.serverName)) throw new ErrorResponse("This room belongs to the local server.", {
			errcode: ErrorCode.Forbidden
		});

		const existingRoom = Room.find(roomIdentifier);
		const candidateServers = [...new Set([
			parsed.serverName,
			...viaServers,
			...directoryServers,
			existingRoom?.serverName
		].filter((serverName): serverName is string => typeof serverName === "string" && serverName !== "" && !Identifiers.isLocalServer(serverName)))];

		if (candidateServers.length === 0) throw new ErrorResponse("No remote server available to join this room.", {
			errcode: ErrorCode.InvalidParameter
		});

		const supportedVersionsQuery = Object.keys(configuration.room.availableVersions)
			.map((version) => `ver=${encodeURIComponent(version)}`)
			.join("&");

		let targetServer: string | undefined;
		let makeJoin: Record<string, unknown> | undefined;
		let lastError: unknown;

		for (const candidate of candidateServers) {
			try {
				makeJoin = await Federation.request(candidate, "GET", `/_matrix/federation/v1/make_join/${encodeURIComponent(roomIdentifier)}/${encodeURIComponent(user.userIdentifier)}?${supportedVersionsQuery}`);
				targetServer = candidate;
				break;
			} catch (error) {
				lastError = error;
			}
		}

		if (!targetServer || !makeJoin) {
			if (lastError instanceof ErrorResponse) throw lastError;

			throw new ErrorResponse("Could not join remote room.", {
				errcode: ErrorCode.Unknown,
				cause: lastError
			});
		}

		const roomVersion = typeof makeJoin.room_version === "string" ? makeJoin.room_version : "1";

		if (!Event.isSupportedRoomVersion(roomVersion)) throw new ErrorResponse("Unsupported remote room version.", {
			errcode: ErrorCode.Forbidden
		});

		const template = makeJoin.event;

		if (typeof template !== "object" || template === null || Array.isArray(template)) throw new ErrorResponse("The remote server returned an invalid join event.", {
			errcode: ErrorCode.Unknown
		});

		if (!existingRoom) Room.createRemote(roomIdentifier, user.userIdentifier, roomVersion, Date.now(), targetServer);

		const event = Federation.completeJoinEvent(template as Record<string, unknown>, roomIdentifier, user.userIdentifier, roomVersion);
		const eventIdentifier = Event.computeReferenceHash(event, roomVersion);
		const sendJoin = await Federation.request(targetServer, "PUT", `/_matrix/federation/v2/send_join/${encodeURIComponent(roomIdentifier)}/${encodeURIComponent(eventIdentifier)}?omit_members=false`, event);

		await Federation.ingestJoinResponse(targetServer, roomIdentifier, sendJoin, event, roomVersion);
		FederationOutbox.deleteInviteState(roomIdentifier, user.userIdentifier);

		return {
			roomIdentifier,
			eventIdentifier
		};
	};

	static async fetchMedia(serverName: string, mediaIdentifier: string, fileName: string | undefined, thumbnail: { width: number; height: number; method: string } | undefined, rangeHeader?: string | null): Promise<Response> {
		if (thumbnail === undefined) {
			Federation.requireEnabled();

			// mxc identifiers are immutable, so a cached copy stays valid.
			// Range requests are served from the cache file when present.
			const cached = await Media.remoteCachedResponse(serverName, mediaIdentifier, rangeHeader, fileName);

			if (cached) return cached;
		}

		const basePath = thumbnail === undefined
			? `/_matrix/federation/v1/media/download/${encodeURIComponent(mediaIdentifier)}`
			: `/_matrix/federation/v1/media/thumbnail/${encodeURIComponent(mediaIdentifier)}?width=${thumbnail.width}&height=${thumbnail.height}&method=${encodeURIComponent(thumbnail.method)}`;

		const response = await Federation.requestRaw(serverName, "GET", basePath, undefined, {
			timeoutMilliseconds: configuration.federation.mediaTimeoutMilliseconds
		});

		if (!response.ok) {
			await response.body?.cancel();

			throw new ErrorResponse("Remote media not found.", {
				status: response.status === 416 ? 416 : undefined,
				errcode: response.status === 416 ? ErrorCode.InvalidParameter : ErrorCode.NotFound,
				headers: response.status === 416 && response.headers.get("content-range") ? {
					"Content-Range": response.headers.get("content-range") as string
				} : undefined
			});
		}

		const contentType = response.headers.get("content-type") ?? "";
		const unwrapped = /^multipart\/mixed\b/i.test(contentType)
			? await Federation.unwrapMultipartMedia(response, mediaIdentifier, fileName)
			: response;

		// Only full downloads populate the cache; a 206 carries a slice.
		if (thumbnail === undefined && !rangeHeader && unwrapped.status === 200) return Media.cacheRemoteMedia(serverName, mediaIdentifier, unwrapped);

		return unwrapped;
	};

	static async fetchMissingEvents(serverName: string, roomIdentifier: string, earliestEvents: readonly string[], latestEvents: readonly string[], limit: number): Promise<Record<string, unknown>[]> {
		const response = await Federation.request(serverName, "POST", `/_matrix/federation/v1/get_missing_events/${encodeURIComponent(roomIdentifier)}`, {
			earliest_events: earliestEvents,
			latest_events: latestEvents,
			limit,
			min_depth: 0
		});

		return Federation.readPduArray(response.events);
	};

	static inviteRoomState(roomIdentifier: string): Array<Record<string, unknown>> {
		return Event.currentState(roomIdentifier)
			.filter((event) => strippedStateTypes.has(event.type))
			.map((event) => event.toStrippedState());
	};

	static readPduArray(value: unknown): Record<string, unknown>[] {
		if (!Array.isArray(value)) return [];

		return value.filter((event): event is Record<string, unknown> => typeof event === "object" && event !== null && !Array.isArray(event));
	};

	static readStringArray(value: unknown): string[] {
		if (!Array.isArray(value)) return [];

		return value.filter((item): item is string => typeof item === "string");
	};

	private static verifyEventWithKeys(event: Record<string, unknown>, serverName: string, serverSignatures: Record<string, string>, keys: CachedServerKeys, roomVersion?: string): boolean {
		const now = Date.now();
		const originServerTs = typeof event.origin_server_ts === "number" ? event.origin_server_ts : now;

		for (const [keyIdentifier, entry] of keys.verifyKeys) {
			if (!serverSignatures[keyIdentifier]) continue;
			if (entry.validUntilTs <= now && originServerTs > entry.validUntilTs) continue;
			if (Event.verifySignature(serverName, keyIdentifier, entry.publicKey, event, roomVersion)) return true;
		}

		for (const [keyIdentifier, entry] of keys.oldVerifyKeys) {
			if (!serverSignatures[keyIdentifier]) continue;
			if (originServerTs > entry.validUntilTs) continue;
			if (Event.verifySignature(serverName, keyIdentifier, entry.publicKey, event, roomVersion)) return true;
		}

		return false;
	};

	private static cacheRemoteDeviceKeys(result: Record<string, unknown>): void {
		const deviceKeys = result.device_keys;

		if (typeof deviceKeys !== "object" || deviceKeys === null || Array.isArray(deviceKeys)) return;

		database.transaction(() => {
			for (const [userIdentifier, devices] of Object.entries(deviceKeys as Record<string, unknown>)) {
				if (typeof devices !== "object" || devices === null || Array.isArray(devices)) continue;

				const parsed = Identifiers.parseUserIdentifier(userIdentifier);

				if (!parsed || Identifiers.isLocalServer(parsed.serverName)) continue;

				User.ensureRemote(userIdentifier);

				for (const [deviceIdentifier, content] of Object.entries(devices as Record<string, unknown>)) {
					if (typeof content !== "object" || content === null || Array.isArray(content)) continue;

					database.connection.prepare(`
						INSERT INTO e2ee_remote_device_keys (user_identifier, device_identifier, content, stream_ordering, updated_at)
						VALUES (?, ?, ?, ?, ?)
						ON CONFLICT (user_identifier, device_identifier) DO UPDATE SET
							content = excluded.content,
							stream_ordering = excluded.stream_ordering,
							updated_at = excluded.updated_at
					`).run(userIdentifier, deviceIdentifier, JSON.stringify(content), stream.next(), Date.now());
				}
			}
		});
	};

	private static cachedRemoteDeviceKeys(requested: Record<string, unknown>, path: string): Record<string, unknown> | undefined {
		if (path.endsWith("claim")) return undefined;

		const deviceKeys: Record<string, Record<string, unknown>> = {};

		for (const userIdentifier of Object.keys(requested)) {
			const rows = database.connection.prepare(`
				SELECT device_identifier, content
				FROM e2ee_remote_device_keys
				WHERE user_identifier = ?
			`).all(userIdentifier) as unknown as Array<{ device_identifier: string; content: string }>;

			if (rows.length === 0) continue;

			const devices: Record<string, unknown> = {};

			for (const row of rows) {
				try {
					devices[row.device_identifier] = JSON.parse(row.content) as unknown;
				} catch {
					// Ignore corrupt cached keys.
				}
			}

			if (Object.keys(devices).length > 0) deviceKeys[userIdentifier] = devices;
		}

		if (Object.keys(deviceKeys).length === 0) return undefined;

		return {
			device_keys: deviceKeys,
			failures: {}
		};
	};

	private static async queryServers(path: string, requested: Record<string, unknown>): Promise<Record<string, unknown>> {
		const byServer = new Map<string, Record<string, unknown>>();

		for (const [userIdentifier, value] of Object.entries(requested)) {
			const parsed = Identifiers.parseUserIdentifier(userIdentifier);

			if (!parsed || Identifiers.isLocalServer(parsed.serverName)) continue;

			const serverRequested = byServer.get(parsed.serverName) ?? {};

			serverRequested[userIdentifier] = value;
			byServer.set(parsed.serverName, serverRequested);
		}

		const results: Record<string, unknown>[] = [];
		const failures: Record<string, unknown> = {};

		for (const [serverName, serverRequested] of byServer) {
			try {
				const field = path.endsWith("claim") ? "one_time_keys" : "device_keys";

				const result = await Federation.request(serverName, "POST", `/_matrix/federation/v1/${path}`, {
					[field]: serverRequested
				});

				results.push(result);

				if (!path.endsWith("claim")) try {
					Federation.cacheRemoteDeviceKeys(result);
				} catch (error) {
					federationLogger.debug(`Could not cache remote device keys from "${serverName}":`, error);
				}
			} catch (error) {
				federationLogger.debug(`Could not query E2EE keys from "${serverName}":`, error);

				const cached = Federation.cachedRemoteDeviceKeys(serverRequested, path);

				if (cached !== undefined) results.push(cached);
				else failures[serverName] = {
					errcode: error instanceof ErrorResponse ? error.errcode : ErrorCode.Unknown,
					error: error instanceof Error ? error.message : String(error)
				};
			}
		}

		const merged: Record<string, unknown> = {};

		for (const result of results) {
			for (const [key, value] of Object.entries(result)) {
				if (key === "failures") {
					if (typeof value === "object" && value !== null && !Array.isArray(value)) Object.assign(failures, value as Record<string, unknown>);

					continue;
				}

				if (typeof value === "object" && value !== null && !Array.isArray(value)) merged[key] = {
					...(typeof merged[key] === "object" && merged[key] !== null && !Array.isArray(merged[key]) ? merged[key] as Record<string, unknown> : {}),
					...value as Record<string, unknown>
				};
				else merged[key] = value;
			}
		}

		merged.failures = failures;

		return merged;
	};

	private static completeJoinEvent(template: Record<string, unknown>, roomIdentifier: string, userIdentifier: string, roomVersion: string): Record<string, unknown> {
		if (template.type !== "m.room.member") throw new ErrorResponse("The remote server returned an invalid join event.", {
			errcode: ErrorCode.Unknown
		});

		if (template.room_id !== roomIdentifier || template.sender !== userIdentifier || template.state_key !== userIdentifier) throw new ErrorResponse("The remote join template does not match the request.", {
			errcode: ErrorCode.Unknown
		});

		const content = template.content;

		if (typeof content !== "object" || content === null || Array.isArray(content) || (content as Record<string, unknown>).membership !== "join") throw new ErrorResponse("The remote join template is invalid.", {
			errcode: ErrorCode.Unknown
		});

		const event: Record<string, unknown> = {
			...template,
			room_id: roomIdentifier,
			sender: userIdentifier,
			state_key: userIdentifier,
			origin_server_ts: typeof template.origin_server_ts === "number" ? template.origin_server_ts : Date.now(),
			depth: typeof template.depth === "number" ? template.depth : 1,
			prev_events: Array.isArray(template.prev_events) ? template.prev_events : [],
			auth_events: Array.isArray(template.auth_events) ? template.auth_events : [],
			unsigned: {},
			signatures: {}
		};

		event.hashes = {
			sha256: Event.computeContentHash(event)
		};
		event.signatures = Event.sign(event, configuration.server.name, roomVersion);

		return event;
	};

	private static async ingestJoinResponse(serverName: string, roomIdentifier: string, response: Record<string, unknown>, joinEvent: Record<string, unknown>, roomVersion: string): Promise<void> {
		const authChain = Federation.readPduArray(response.auth_chain);
		const state = Federation.readPduArray(response.state);
		let returnedEvent = typeof response.event === "object" && response.event !== null && !Array.isArray(response.event) ? response.event as Record<string, unknown> : joinEvent;

		const ingestBatch = async (events: Record<string, unknown>[]): Promise<void> => {
			const sorted = Federation.topologicalSort(events, roomVersion);

			for (const event of sorted) {
				if (!Federation.belongsToRoom(event, roomIdentifier, roomVersion)) continue;

				try {
					await Federation.verifyEvent(event, typeof event.event_id === "string" ? event.event_id : undefined, roomVersion, roomIdentifier);
					Event.ingest(event, {
						roomIdentifier,
						roomVersion,
						useAuthEvents: true,
						allowMissingRedactionTarget: true,
						relay: false,
						origin: serverName
					});
				} catch (error) {
					federationLogger.warn(`Ignoring an event from the join response of "${roomIdentifier}":`, error);
				}
			}
		};

		await ingestBatch(authChain);
		await ingestBatch(state);

		if (!Event.state(roomIdentifier).has(Event.stateIdentifier("m.room.create", ""))) throw new ErrorResponse("The remote join response is missing the room create event.", {
			errcode: ErrorCode.Forbidden
		});

		const validReturnedShape = returnedEvent.room_id === roomIdentifier
			&& returnedEvent.type === "m.room.member"
			&& returnedEvent.sender === joinEvent.sender
			&& returnedEvent.state_key === joinEvent.state_key
			&& typeof returnedEvent.content === "object"
			&& returnedEvent.content !== null
			&& !Array.isArray(returnedEvent.content)
			&& (returnedEvent.content as Record<string, unknown>).membership === "join";

		if (!validReturnedShape) returnedEvent = joinEvent;
		else {
			try {
				await Federation.verifyEvent(returnedEvent, typeof returnedEvent.event_id === "string" ? returnedEvent.event_id : undefined, roomVersion, roomIdentifier);
			} catch (error) {
				federationLogger.debug("The remote join response event could not be verified, using the locally signed copy:", error);

				returnedEvent = joinEvent;
			}
		}

		Event.ingest(returnedEvent, {
			roomIdentifier,
			roomVersion,
			useAuthEvents: true,
			allowMissingRedactionTarget: true,
			relay: false,
			origin: serverName
		});
	};

	private static async resolveTarget(serverName: string): Promise<CachedBaseUrl> {
		Federation.requireEnabled();

		const normalized = Identifiers.validateServerName(serverName);
		const cached = Federation.baseUrlCache.get(normalized);

		if (cached && cached.expiresAt > Date.now()) return cached;

		const { host, port } = Federation.splitServerName(normalized);
		const allowInsecure = Federation.isInsecureHost(host);

		if (!allowInsecure) await Network.assertPublicHost(host, "federation");

		const scheme = allowInsecure ? "http" : "https";
		let baseUrl: string;

		if (port !== undefined) baseUrl = `${scheme}://${normalized}`;
		else {
			baseUrl = `${scheme}://${normalized}:${configuration.federation.port}`;

			if (!allowInsecure) {
				const delegated = await Federation.fetchWellKnownServer(normalized);

				if (delegated !== undefined) baseUrl = `https://${delegated}`;
			}
		}

		const resolved: CachedBaseUrl = {
			baseUrl,
			expiresAt: Date.now() + baseUrlLifetimeMilliseconds,
			allowInsecure
		};

		Federation.baseUrlCache.set(normalized, resolved);

		return resolved;
	};

	private static async fetchWellKnownServer(serverName: string): Promise<string | undefined> {
		let url = new URL(`https://${serverName}/.well-known/matrix/server`);

		for (let redirectCount = 0; redirectCount <= 3; redirectCount++) {
			if (url.protocol !== "https:") throw new ErrorResponse("Invalid .well-known redirect protocol.", {
				errcode: ErrorCode.Forbidden
			});

			const hostname = Network.normalizeHostname(url.hostname);

			if (Federation.isInsecureHost(hostname)) throw new ErrorResponse("Local .well-known targets are not allowed.", {
				errcode: ErrorCode.Forbidden
			});

			await Network.assertPublicHost(hostname, "federation");

			let response: Response;

			try {
				response = await fetch(url, {
					headers: {
						"Accept": "application/json"
					},
					redirect: "manual",
					signal: AbortSignal.timeout(configuration.federation.discoveryTimeoutMilliseconds)
				});
			} catch (error) {
				federationLogger.debug(`No .well-known/matrix/server for "${serverName}":`, error);

				return undefined;
			}

			if ([301, 302, 303, 307, 308].includes(response.status)) {
				const location = response.headers.get("location");

				await response.body?.cancel();

				if (!location) return undefined;

				url = new URL(location, url);
				continue;
			}

			if (!response.ok) {
				await response.body?.cancel();

				return undefined;
			}

			const body: unknown = await response.json();

			if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;

			const advertised = (body as Record<string, unknown>)["m.server"];

			if (typeof advertised !== "string") return undefined;

			const valid = Identifiers.validateServerName(advertised);
			const advertisedHost = Federation.splitServerName(valid).host;

			if (Federation.isInsecureHost(advertisedHost)) throw new ErrorResponse("Local .well-known delegation is not allowed.", {
				errcode: ErrorCode.Forbidden
			});

			await Network.assertPublicHost(advertisedHost, "federation");

			return valid;
		}

		return undefined;
	};

	private static async assertTargetAllowed(url: URL, allowInsecure: boolean): Promise<void> {
		const hostname = Network.normalizeHostname(url.hostname);

		if (allowInsecure && Federation.isInsecureHost(hostname)) return;

		if (url.protocol !== "https:") throw new ErrorResponse("Federation requests require HTTPS.", {
			errcode: ErrorCode.Forbidden
		});

		await Network.assertPublicHost(hostname, "federation");
	};

	private static topologicalSort(events: readonly Record<string, unknown>[], roomVersion?: string): Record<string, unknown>[] {
		const byIdentifier = new Map<string, Record<string, unknown>>();

		for (const event of events) {
			const identifier = typeof event.event_id === "string" ? event.event_id : Event.computeReferenceHash(event, Federation.eventRoomVersion(event, roomVersion));

			if (!byIdentifier.has(identifier)) byIdentifier.set(identifier, event);
		}

		const inDegree = new Map<string, number>();
		const dependents = new Map<string, string[]>();

		for (const [identifier, event] of byIdentifier) {
			const dependencies = new Set([
				...Federation.readStringArray(event.prev_events),
				...Federation.readStringArray(event.auth_events)
			]);
			let count = 0;

			for (const dependency of dependencies) {
				if (dependency === identifier || !byIdentifier.has(dependency)) continue;

				count++;

				const list = dependents.get(dependency) ?? [];

				list.push(identifier);
				dependents.set(dependency, list);
			}

			inDegree.set(identifier, count);
		}

		const compare = (leftIdentifier: string, rightIdentifier: string): number => {
			const left = byIdentifier.get(leftIdentifier);
			const right = byIdentifier.get(rightIdentifier);
			const leftDepth = typeof left?.depth === "number" ? left.depth : 0;
			const rightDepth = typeof right?.depth === "number" ? right.depth : 0;

			if (leftDepth !== rightDepth) return leftDepth - rightDepth;

			const leftTimestamp = typeof left?.origin_server_ts === "number" ? left.origin_server_ts : 0;
			const rightTimestamp = typeof right?.origin_server_ts === "number" ? right.origin_server_ts : 0;

			if (leftTimestamp !== rightTimestamp) return leftTimestamp - rightTimestamp;

			return leftIdentifier < rightIdentifier ? -1 : leftIdentifier > rightIdentifier ? 1 : 0;
		};

		const ready: string[] = [];

		for (const [identifier, degree] of inDegree) {
			if (degree === 0) ready.push(identifier);
		}

		const ordered: Record<string, unknown>[] = [];

		while (ready.length > 0) {
			ready.sort(compare);

			const identifier = ready.shift();

			if (identifier === undefined) continue;

			const event = byIdentifier.get(identifier);

			if (event) ordered.push(event);

			for (const dependent of dependents.get(identifier) ?? []) {
				const nextDegree = (inDegree.get(dependent) ?? 0) - 1;

				inDegree.set(dependent, nextDegree);

				if (nextDegree === 0) ready.push(dependent);
			}
		}

		if (ordered.length < byIdentifier.size) {
			const seen = new Set(ordered.map((event) => typeof event.event_id === "string" ? event.event_id : Event.computeReferenceHash(event, Federation.eventRoomVersion(event, roomVersion))));
			const leftovers = [...byIdentifier.keys()].filter((identifier) => !seen.has(identifier)).sort(compare);

			for (const identifier of leftovers) {
				const event = byIdentifier.get(identifier);

				if (event) ordered.push(event);
			}
		}

		return ordered;
	};

	private static async ensureAuthEvents(destinations: readonly string[], roomIdentifier: string, events: readonly Record<string, unknown>[], roomVersion?: string): Promise<void> {
		const resolvedRoomVersion = roomVersion ?? Room.find(roomIdentifier)?.roomVersion;
		const presentInBatch = new Set<string>();

		for (const event of events) {
			const identifier = typeof event.event_id === "string" ? event.event_id : Event.computeReferenceHash(event, Federation.eventRoomVersion(event, resolvedRoomVersion));

			presentInBatch.add(identifier);
		}

		const queue: string[] = [];

		for (const event of events) {
			for (const authIdentifier of Federation.readStringArray(event.auth_events)) {
				if (!presentInBatch.has(authIdentifier) && !Event.findAny(authIdentifier)) queue.push(authIdentifier);
			}
		}

		if (queue.length === 0) return;

		const fetched = new Map<string, Record<string, unknown>>();
		const seen = new Set<string>();
		const maximumAuthEvents = 100;

		while (queue.length > 0 && fetched.size < maximumAuthEvents) {
			const identifier = queue.shift();

			if (identifier === undefined || seen.has(identifier) || presentInBatch.has(identifier) || Event.findAny(identifier)) continue;

			seen.add(identifier);

			for (const destination of destinations) {
				try {
					const response = await Federation.request(destination, "GET", `/_matrix/federation/v1/event/${encodeURIComponent(identifier)}`);
					const pdus = Federation.readPduArray(response.pdus);
					const pdu = pdus[0];

					if (!pdu || !Federation.belongsToRoom(pdu, roomIdentifier, resolvedRoomVersion)) continue;

					fetched.set(identifier, pdu);

					for (const parentAuth of Federation.readStringArray(pdu.auth_events)) {
						if (!seen.has(parentAuth) && !presentInBatch.has(parentAuth) && !Event.findAny(parentAuth)) queue.push(parentAuth);
					}

					break;
				} catch {
					// Try the next destination.
				}
			}
		}

		if (fetched.size === 0) return;

		const sorted = Federation.topologicalSort([...fetched.values()], resolvedRoomVersion);
		const orderings = new Map<string, number>();

		for (const event of [...sorted].reverse()) {
			const identifier = typeof event.event_id === "string" ? event.event_id : Event.computeReferenceHash(event, Federation.eventRoomVersion(event, resolvedRoomVersion));

			orderings.set(identifier, stream.historyNext());
		}

		for (const event of sorted) {
			const currentRoomVersion = Federation.eventRoomVersion(event, resolvedRoomVersion);
			const identifier = typeof event.event_id === "string" ? event.event_id : Event.computeReferenceHash(event, currentRoomVersion);

			if (Event.findAny(identifier)) continue;

			try {
				await Federation.verifyEvent(event, identifier, currentRoomVersion, roomIdentifier);
				Event.ingest(event, {
					eventIdentifier: identifier,
					roomIdentifier,
					roomVersion: currentRoomVersion,
					useAuthEvents: true,
					allowMissingRedactionTarget: true,
					relay: false,
					streamOrdering: orderings.get(identifier) ?? stream.historyNext()
				});
			} catch (error) {
				federationLogger.debug(`Ignoring fetched auth event "${identifier}" for "${roomIdentifier}":`, error);
			}
		}
	};

	private static inferPduRoomIdentifier(pdu: Record<string, unknown>, eventIdentifier?: string): string | undefined {
		if (typeof pdu.room_id === "string") return pdu.room_id;

		const content = typeof pdu.content === "object" && pdu.content !== null && !Array.isArray(pdu.content)
			? pdu.content as Record<string, unknown>
			: undefined;

		if (pdu.type === "m.room.create" && content?.room_version === "12") {
			const referenceHash = eventIdentifier ?? Event.computeReferenceHash(pdu, "12");

			return `!${referenceHash.slice(1)}`;
		}

		for (const candidateIdentifier of [
			...Federation.readStringArray(pdu.prev_events),
			...Federation.readStringArray(pdu.auth_events)
		]) {
			const known = Event.findAny(candidateIdentifier);

			if (known) return known.roomIdentifier;
		}

		return undefined;
	};

	private static eventRoomVersion(event: Record<string, unknown>, fallbackRoomVersion?: string): string | undefined {
		if (event.type === "m.room.create") {
			const content = typeof event.content === "object" && event.content !== null && !Array.isArray(event.content)
				? event.content as Record<string, unknown>
				: undefined;

			return typeof content?.room_version === "string" ? content.room_version : "1";
		}

		return fallbackRoomVersion;
	};

	private static belongsToRoom(event: Record<string, unknown>, roomIdentifier: string, roomVersion?: string): boolean {
		if (event.room_id === roomIdentifier) return true;

		const effectiveVersion = Federation.eventRoomVersion(event, roomVersion);

		return effectiveVersion === "12"
			&& event.type === "m.room.create"
			&& event.room_id === undefined
			&& Event.computeReferenceHash(event, "12") === `$${roomIdentifier.slice(1)}`;
	};

	private static splitServerName(serverName: string): { host: string; port: string | undefined } {
		const match = /^(?:\[([^\]]+)\]|([^:]+))(?::([0-9]{1,5}))?$/.exec(serverName);

		if (!match) throw new ErrorResponse("Invalid server name.", {
			errcode: ErrorCode.InvalidParameter
		});

		return {
			host: (match[1] ?? match[2] ?? "").toLowerCase(),
			port: match[3]
		};
	};

	private static isInsecureHost(host: string): boolean {
		return configuration.federation.insecureHosts.some((allowed) => allowed.toLowerCase() === host.toLowerCase());
	};

	private static async unwrapMultipartMedia(response: Response, mediaIdentifier: string, fileName: string | undefined): Promise<Response> {
		const contentTypeHeader = response.headers.get("content-type") ?? "";
		const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentTypeHeader);
		const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];

		if (!boundary || !response.body) {
			await response.body?.cancel();

			throw new ErrorResponse("Invalid multipart media response.", {
				errcode: ErrorCode.Unknown
			});
		}

		const maximumBytes = configuration.media.maximumUploadBytes + 1024 * 1024;
		const reader = response.body.getReader();
		const chunks: Uint8Array[] = [];
		let totalBytes = 0;

		try {
			while (true) {
				const result = await reader.read();

				if (result.done) break;

				totalBytes += result.value.length;

				if (totalBytes > maximumBytes) throw new ErrorResponse("Remote media is too large.", {
					errcode: ErrorCode.TooLarge
				});

				chunks.push(result.value);
			}
		} finally {
			await reader.cancel().catch(() => undefined);
		}

		const buffer = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
		const marker = Buffer.from(`--${boundary}`);
		const parts: Array<{ headers: Headers; body: Buffer }> = [];

		let searchFrom = 0;

		while (true) {
			const boundaryIndex = buffer.indexOf(marker, searchFrom);

			if (boundaryIndex === -1) break;

			let afterMarker = boundaryIndex + marker.length;

			if (buffer.subarray(afterMarker, afterMarker + 2).toString("ascii") === "--") break;
			if (buffer[afterMarker] === 0x0d && buffer[afterMarker + 1] === 0x0a) afterMarker += 2;
			else if (buffer[afterMarker] === 0x0a) afterMarker += 1;
			else {
				searchFrom = afterMarker;
				continue;
			}

			const nextBoundaryIndex = buffer.indexOf(marker, afterMarker);

			if (nextBoundaryIndex === -1) break;

			let partEnd = nextBoundaryIndex;

			if (partEnd >= 2 && buffer[partEnd - 2] === 0x0d && buffer[partEnd - 1] === 0x0a) partEnd -= 2;
			else if (partEnd >= 1 && buffer[partEnd - 1] === 0x0a) partEnd -= 1;

			const partBuffer = buffer.subarray(afterMarker, partEnd);
			const headerResult = Federation.splitMultipartHeaders(partBuffer);

			if (headerResult) parts.push(headerResult);

			searchFrom = nextBoundaryIndex;
		}

		const contentPart = parts[1] ?? parts.find((part) => !(part.headers.get("content-type") ?? "").toLowerCase().includes("application/json"));

		if (!contentPart) throw new ErrorResponse("Remote media response contained no media part.", {
			errcode: ErrorCode.NotFound
		});

		const location = contentPart.headers.get("location");

		if (location) return Federation.fetchRedirectedMedia(location);

		const headers = new Headers();
		const partContentType = contentPart.headers.get("content-type") ?? "application/octet-stream";
		const partContentDisposition = contentPart.headers.get("content-disposition");

		headers.set("Content-Type", partContentType);
		headers.set("Content-Length", String(contentPart.body.length));

		if (partContentDisposition) headers.set("Content-Disposition", partContentDisposition);
		else if (fileName !== undefined) headers.set("Content-Disposition", `inline; filename="${fileName.replace(/["\\]/g, "_")}"`);
		else headers.set("Content-Disposition", `inline; filename="${mediaIdentifier}"`);

		return new Response(new Uint8Array(contentPart.body), {
			status: 200,
			headers
		});
	};

	private static splitMultipartHeaders(part: Buffer): { headers: Headers; body: Buffer } | undefined {
		const crlfSeparator = Buffer.from("\r\n\r\n");
		const lfSeparator = Buffer.from("\n\n");
		const crlfIndex = part.indexOf(crlfSeparator);
		const lfIndex = part.indexOf(lfSeparator);

		let separatorIndex = -1;
		let separatorLength = 0;

		if (crlfIndex !== -1 && (lfIndex === -1 || crlfIndex < lfIndex)) {
			separatorIndex = crlfIndex;
			separatorLength = 4;
		} else if (lfIndex !== -1) {
			separatorIndex = lfIndex;
			separatorLength = 2;
		}

		if (separatorIndex === -1) return undefined;

		const headersText = part.subarray(0, separatorIndex).toString("utf8");
		const headers = new Headers();

		for (const line of headersText.split(/\r?\n/)) {
			const colon = line.indexOf(":");

			if (colon <= 0) continue;

			const name = line.slice(0, colon).trim();
			const value = line.slice(colon + 1).trim();

			if (name !== "") headers.set(name, value);
		}

		return {
			headers,
			body: part.subarray(separatorIndex + separatorLength)
		};
	};

	private static async fetchRedirectedMedia(location: string): Promise<Response> {
		let url = new URL(location);

		for (let redirectCount = 0; redirectCount <= 3; redirectCount++) {
			const hostname = Network.normalizeHostname(url.hostname);
			const allowInsecure = Federation.isInsecureHost(hostname);

			await Federation.assertTargetAllowed(url, allowInsecure);

			const response = await fetch(url, {
				redirect: "manual",
				signal: AbortSignal.timeout(configuration.federation.mediaTimeoutMilliseconds)
			});

			if ([301, 302, 303, 307, 308].includes(response.status)) {
				const nextLocation = response.headers.get("location");

				await response.body?.cancel();

				if (!nextLocation) throw new ErrorResponse("Remote media redirect had no target.", {
					errcode: ErrorCode.NotFound
				});

				url = new URL(nextLocation, url);
				continue;
			}

			if (!response.ok) {
				await response.body?.cancel();

				throw new ErrorResponse("Remote media not found.", {
					errcode: ErrorCode.NotFound
				});
			}

			return response;
		}

		throw new ErrorResponse("Too many remote media redirects.", {
			errcode: ErrorCode.NotFound
		});
	};
};