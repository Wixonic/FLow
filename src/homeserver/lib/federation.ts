import { randomBytes } from "node:crypto";
import { resolveSrv } from "node:dns/promises";
import { isIP } from "node:net";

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
// Dead/404 key servers are retried at most once per TTL instead of on every
// PDU or request, which previously serialised whole transactions behind
// repeated discovery + TCP timeouts.
const keyFailureLifetimeMilliseconds = 2 * 60_000;
const keyFetchTimeoutMilliseconds = 10_000;
// Signature verification is network-bound (key fetches) and CPU-bound, so it
// can safely run ahead of the strictly-ordered ingest step.
const verificationConcurrency = 10;
const pendingEventConcurrency = 5;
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

	private static readonly keyFetches = new Map<string, Promise<CachedServerKeys>>();

	private static readonly keyFailures = new Map<string, { expiresAt: number; error: unknown }>();

	private static pendingProcessing = false;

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
		const now = Date.now();

		if (!forceRefresh) {
			const failure = Federation.keyFailures.get(normalized);

			if (failure && failure.expiresAt > now) throw failure.error;

			if (failure) Federation.keyFailures.delete(normalized);
		}

		// Concurrent callers for the same server share a single discovery +
		// key fetch instead of stampeding a slow or dead server.
		const inFlight = Federation.keyFetches.get(normalized);

		if (inFlight) return inFlight;

		let promise!: Promise<CachedServerKeys>;

		promise = Federation.fetchServerKeys(normalized, forceRefresh)
			.then((result) => {
				Federation.keyFailures.delete(normalized);

				return result;
			})
			.catch((error: unknown) => {
				// Only cache failures of regular (cache-miss) fetches: a failed
				// forced refresh must not shadow previously stored keys.
				if (!forceRefresh) Federation.keyFailures.set(normalized, {
					expiresAt: Date.now() + keyFailureLifetimeMilliseconds,
					error
				});

				throw error;
			})
			.finally(() => {
				if (Federation.keyFetches.get(normalized) === promise) Federation.keyFetches.delete(normalized);
			});

		Federation.keyFetches.set(normalized, promise);

		return promise;
	};

	private static async fetchServerKeys(serverName: string, forceRefresh: boolean = false): Promise<CachedServerKeys> {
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
				signal: AbortSignal.timeout(Math.min(configuration.federation.requestTimeoutMilliseconds, keyFetchTimeoutMilliseconds))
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

	private static async runWithConcurrency<T>(items: readonly T[], concurrency: number, task: (item: T) => Promise<void>): Promise<void> {
		let nextIndex = 0;
		const workerCount = Math.max(1, Math.min(concurrency, items.length));

		await Promise.all(Array.from({ length: workerCount }, async () => {
			while (nextIndex < items.length) {
				const index = nextIndex++;

				const item = items[index];

				if (item !== undefined) await task(item);
			}
		}));
	};

	// Verifies a batch concurrently but ingests nothing: callers ingest the
	// returned subset sequentially so prev/auth ordering is preserved.
	private static async verifyEventsInParallel(
		events: readonly Record<string, unknown>[],
		verify: (event: Record<string, unknown>) => Promise<void>
	): Promise<boolean[]> {
		const results = events.map(() => false);

		await Federation.runWithConcurrency(events.map((_, index) => index), verificationConcurrency, async (index) => {
			const event = events[index];

			if (event === undefined) return;

			try {
				await verify(event);
				results[index] = true;
			} catch {
				results[index] = false;
			}
		});

		return results;
	};

	private static eventIdentifierOf(event: Record<string, unknown>, roomVersion?: string): string {
		return typeof event.event_id === "string"
			? event.event_id
			: Event.computeReferenceHash(event, Federation.eventRoomVersion(event, roomVersion));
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

		if (!await Federation.verifyEventServerSignature(event, sender.serverName, roomVersion)) throw new ErrorResponse("The event is not correctly signed by its sender's server.", {
			errcode: ErrorCode.Forbidden
		});

		// Restricted joins additionally need a signature from the server of the
		// authorising user, otherwise any server could forge an authorisation.
		if (event.type === "m.room.member" && typeof event.content === "object" && event.content !== null && !Array.isArray(event.content)) {
			const content = event.content as Record<string, unknown>;
			const authorisingUser = content.membership === "join" ? content.join_authorised_via_users_server : undefined;

			if (typeof authorisingUser === "string") {
				const parsedAuthorisingUser = Identifiers.parseUserIdentifier(authorisingUser);

				if (!parsedAuthorisingUser) throw new ErrorResponse("Invalid restricted join authoriser.", {
					errcode: ErrorCode.BadJson
				});

				if (parsedAuthorisingUser.serverName !== sender.serverName) {
					if (effectiveRoomIdentifier !== undefined && !FederationOutbox.isDestinationAllowed(effectiveRoomIdentifier, parsedAuthorisingUser.serverName)) throw new ErrorResponse("The authorising server is not allowed by the room ACL.", {
						errcode: ErrorCode.Forbidden
					});

					if (!await Federation.verifyEventServerSignature(event, parsedAuthorisingUser.serverName, roomVersion)) throw new ErrorResponse("The restricted join is not signed by the authorising user's server.", {
						errcode: ErrorCode.Forbidden
					});
				}
			}
		}
	};

	static async verifyEventServerSignature(event: Record<string, unknown>, serverName: string, roomVersion?: string): Promise<boolean> {
		const signatures = Signing.readSignatures(event);
		const serverSignatures = signatures[serverName];

		if (!serverSignatures || Object.keys(serverSignatures).length === 0) return false;

		if (Identifiers.isLocalServer(serverName)) {
			const key = Signing.currentKey();

			return Event.verifySignature(serverName, key.key_identifier, key.public_key, event, roomVersion);
		}

		const keys = await Federation.getServerKeys(serverName);

		if (Federation.verifyEventWithKeys(event, serverName, serverSignatures, keys, roomVersion)) return true;

		// A remote server may have rotated its key since the last fetch.
		const refreshed = await Federation.getServerKeys(serverName, true);

		return Federation.verifyEventWithKeys(event, serverName, serverSignatures, refreshed, roomVersion);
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

		// Without a local room row only a create event can bootstrap it.
		// Fetching 50 ancestors here could never ingest (Event.ingest rejects
		// every non-create event with "The room does not exist."), so skip the
		// repair round-trip and let the pending queue retry once a join or a
		// create event has materialised the room.
		const roomKnown = Room.find(roomIdentifier) !== undefined || pdu.type === "m.room.create";

		if (roomKnown && Federation.missingEventIdentifiers(pdu).length > 0) await Federation.repairMissingEvents(origin, roomIdentifier, pdu, initialRoomVersion);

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
		// The outbox worker fires this without holding its own lock (see
		// FederationOutboxWorker), so overlapping ticks must not double-process
		// the same rows.
		if (Federation.pendingProcessing) return 0;

		Federation.pendingProcessing = true;

		try {
			const rows = FederationOutbox.pendingEvents(Date.now(), 50);
			const byRoom = new Map<string, typeof rows>();

			for (const row of rows) {
				const group = byRoom.get(row.room_identifier) ?? [];

				group.push(row);
				byRoom.set(row.room_identifier, group);
			}

			let processed = 0;

			// Events of one room stay sequential (ancestry order matters);
			// different rooms proceed concurrently so one stuck room
			// (e.g. waiting on a missing create event) cannot stall the rest.
			await Federation.runWithConcurrency([...byRoom.values()], pendingEventConcurrency, async (group) => {
				for (const row of group) {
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
			});

			return processed;
		} finally {
			Federation.pendingProcessing = false;
		}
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

		const candidates = sortedAscending.filter((pdu) => {
			const identifier = Federation.eventIdentifierOf(pdu, room.roomVersion);

			return !Event.findAny(identifier) && Federation.belongsToRoom(pdu, roomIdentifier, room.roomVersion);
		});
		const verified = await Federation.verifyEventsInParallel(candidates, async (pdu) => {
			try {
				await Federation.verifyEvent(pdu, Federation.eventIdentifierOf(pdu, room.roomVersion), room.roomVersion, roomIdentifier);
			} catch (error) {
				federationLogger.debug(`Ignoring a backfilled event from "${roomIdentifier}":`, error);

				throw error;
			}
		});

		for (const [index, pdu] of candidates.entries()) {
			if (!verified[index]) continue;

			const identifier = Federation.eventIdentifierOf(pdu, room.roomVersion);

			if (Event.findAny(identifier)) continue;

			try {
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

		// Without a local room and without a create event in the fetched set,
		// no fetched event could ever ingest. Bail out with a single line
		// instead of logging one failure per event on every retry.
		if (!Room.find(roomIdentifier) && !sorted.some((event) => event.type === "m.room.create")) {
			federationLogger.debug(`Skipping missing-event repair for unknown room "${roomIdentifier}": no create event among ${sorted.length} fetched event(s).`);

			return;
		}

		const candidates = sorted
			.map((event) => {
				const currentRoomVersion = Federation.eventRoomVersion(event, resolvedRoomVersion ?? Room.find(roomIdentifier)?.roomVersion);
				const identifier = Federation.eventIdentifierOf(event, currentRoomVersion);

				return { event, currentRoomVersion, identifier };
			})
			.filter((candidate) => !Event.findAny(candidate.identifier) && Federation.belongsToRoom(candidate.event, roomIdentifier, candidate.currentRoomVersion));
		const verified = await Federation.verifyEventsInParallel(candidates.map((candidate) => candidate.event), async (event) => {
			const candidate = candidates.find((entry) => entry.event === event);

			if (!candidate) throw new Error("Unknown candidate event.");

			try {
				await Federation.verifyEvent(event, candidate.identifier, candidate.currentRoomVersion, roomIdentifier);
			} catch (error) {
				federationLogger.debug(`Could not repair a missing event for "${roomIdentifier}":`, error);

				throw error;
			}
		});

		for (const [index, candidate] of candidates.entries()) {
			if (!verified[index] || Event.findAny(candidate.identifier)) continue;

			try {
				Event.ingest(candidate.event, {
					eventIdentifier: candidate.identifier,
					roomIdentifier,
					roomVersion: candidate.currentRoomVersion,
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

		try {
			Identifiers.validateServerName(origin);
			Identifiers.validateServerName(destination);
		} catch (error) {
			throw new ErrorResponse("Invalid federation server name.", {
				errcode: ErrorCode.InvalidParameter,
				cause: error
			});
		}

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

		// A failed key fetch (dead/404 server, now negatively cached) must not
		// fall through to an immediate forced re-fetch: that doubled the wait
		// and surfaced as a 500 instead of a plain authentication failure.
		let keyFetchFailed = false;

		try {
			if (await verifyWith(false)) return normalizedOrigin;
		} catch (error) {
			keyFetchFailed = true;
			federationLogger.debug(`Could not fetch keys of "${normalizedOrigin}" to authenticate a request:`, error);
		}

		if (!keyFetchFailed) {
			try {
				if (await verifyWith(true)) return normalizedOrigin;
			} catch (error) {
				federationLogger.debug(`Could not refresh keys of "${normalizedOrigin}" to authenticate a request:`, error);
			}
		}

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

	static async sendInvite(destination: string, roomVersion: string, event: Record<string, unknown>, inviteRoomState: readonly Record<string, unknown>[], explicitRoomIdentifier?: string): Promise<Record<string, unknown> | undefined> {
		const normalizedDestination = Identifiers.normalizeServerName(destination);
		const roomIdentifier = typeof event.room_id === "string" ? event.room_id : explicitRoomIdentifier;
		const eventIdentifier = Event.computeReferenceHash(event, roomVersion);

		if (typeof roomIdentifier !== "string") throw new Error("The invite event has no room identifier.");

		const response = await Federation.request(normalizedDestination, "PUT", `/_matrix/federation/v2/invite/${encodeURIComponent(roomIdentifier)}/${encodeURIComponent(eventIdentifier)}`, {
			room_version: roomVersion,
			event,
			invite_room_state: inviteRoomState
		});

		const rawEvent = response.event;

		if (typeof rawEvent !== "object" || rawEvent === null || Array.isArray(rawEvent)) return undefined;

		const signedEvent = rawEvent as Record<string, unknown>;
		const remoteSignatures = Signing.readSignatures(signedEvent)[normalizedDestination];

		if (!remoteSignatures || Object.keys(remoteSignatures).length === 0) return undefined;

		// Verify the invitee server's signature against our own event bytes so a
		// tampered response can never corrupt the stored event or its relay.
		const candidate: Record<string, unknown> = {
			...event,
			signatures: {
				...Signing.readSignatures(event),
				[normalizedDestination]: remoteSignatures
			}
		};

		let verified = false;

		try {
			verified = await Federation.verifyEventServerSignature(candidate, normalizedDestination, roomVersion);
		} catch (error) {
			federationLogger.debug(`Could not verify the invite counter-signature from "${normalizedDestination}" for "${eventIdentifier}":`, error);
		}

		if (!verified) {
			federationLogger.warn(`Ignoring invalid invite counter-signature from "${normalizedDestination}" for "${eventIdentifier}".`);

			return undefined;
		}

		return candidate;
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

		// Race the candidates: awaiting them one by one meant a single dead
		// via server (up to the 30s request timeout) delayed the whole join
		// even when another server answered instantly.
		try {
			const result = await Promise.any(candidateServers.map(async (candidate) => ({
				targetServer: candidate,
				makeJoin: await Federation.request(candidate, "GET", `/_matrix/federation/v1/make_join/${encodeURIComponent(roomIdentifier)}/${encodeURIComponent(user.userIdentifier)}?${supportedVersionsQuery}`)
			})));

			targetServer = result.targetServer;
			makeJoin = result.makeJoin;
		} catch (error) {
			lastError = error instanceof AggregateError ? error.errors.find((entry) => entry instanceof ErrorResponse) ?? error.errors[0] : error;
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

		const event = Federation.completeJoinEvent(template as Record<string, unknown>, roomIdentifier, user.userIdentifier, roomVersion);
		const eventIdentifier = Event.computeReferenceHash(event, roomVersion);
		// omit_members=true keeps responses for huge rooms manageable: with
		// every member event included, a room such as #community:matrix.org
		// (~37k members) makes the client wait on tens of thousands of
		// signature checks and ingests before the join even answers. The
		// missing state is backfilled in the background instead (see
		// ingestJoinResponse).
		const sendJoin = await Federation.request(targetServer, "PUT", `/_matrix/federation/v2/send_join/${encodeURIComponent(roomIdentifier)}/${encodeURIComponent(eventIdentifier)}?omit_members=true`, event);

		// Only persist the remote room once the resident server accepted the join.
		if (!existingRoom) Room.createRemote(roomIdentifier, user.userIdentifier, roomVersion, Date.now(), targetServer);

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
		let safeFileName: string | undefined;

		if (fileName !== undefined) {
			try {
				safeFileName = Media.validateFilename(fileName) ?? undefined;
			} catch {
				safeFileName = undefined;
			}
		}

		const response = await Federation.requestRaw(serverName, "GET", basePath, undefined, {
			timeoutMilliseconds: configuration.federation.mediaTimeoutMilliseconds,
			headers: rangeHeader ? {
				Range: rangeHeader
			} : undefined
		});

		if (!response.ok) {
			await response.body?.cancel();

			if (response.status === 416) throw new ErrorResponse("Range not satisfiable.", {
				status: 416,
				statusText: "Range Not Satisfiable",
				errcode: ErrorCode.InvalidParameter,
				headers: response.headers.get("content-range") ? {
					"Content-Range": response.headers.get("content-range") as string
				} : undefined
			});

			if (response.status === 429) throw new ErrorResponse("Remote media server is rate limiting requests.", {
				status: 429,
				statusText: "Too Many Requests",
				errcode: ErrorCode.LimitExceeded
			});

			if (response.status >= 500) throw new ErrorResponse("Remote media server failed.", {
				status: 502,
				statusText: "Bad Gateway",
				errcode: ErrorCode.Unknown
			});

			throw new ErrorResponse("Remote media not found.", {
				errcode: ErrorCode.NotFound
			});
		}

		const contentType = response.headers.get("content-type") ?? "";
		const unwrapped = /^multipart\/mixed\b/i.test(contentType)
			? await Federation.unwrapMultipartMedia(response, mediaIdentifier, safeFileName)
			: Media.sanitizeRemoteResponse(response, safeFileName ?? mediaIdentifier);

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

	private static cacheRemoteDeviceKeys(serverName: string, requested: Record<string, unknown>, result: Record<string, unknown>): void {
		const deviceKeys = result.device_keys;
		const returnedUsers = typeof deviceKeys === "object" && deviceKeys !== null && !Array.isArray(deviceKeys)
			? deviceKeys as Record<string, unknown>
			: {};
		const users = Object.keys(requested).filter((userIdentifier) => {
			const parsed = Identifiers.parseUserIdentifier(userIdentifier);

			return parsed !== undefined && parsed.serverName === serverName && !Identifiers.isLocalServer(parsed.serverName);
		});

		database.transaction(() => {
			for (const userIdentifier of users) {
				const devices = returnedUsers[userIdentifier];

				if (devices !== undefined && (typeof devices !== "object" || devices === null || Array.isArray(devices))) continue;

				User.ensureRemote(userIdentifier);

				const existingRows = database.connection.prepare(`
					SELECT device_identifier, content
					FROM e2ee_remote_device_keys
					WHERE user_identifier = ?
				`).all(userIdentifier) as unknown as Array<{ device_identifier: string; content: string }>;
				const existing = new Map(existingRows.map((row) => [row.device_identifier, row.content]));
				const returned = new Set<string>();
				let changed = false;

				for (const [deviceIdentifier, content] of Object.entries((devices ?? {}) as Record<string, unknown>)) {
					if (typeof content !== "object" || content === null || Array.isArray(content)) continue;

					const record = content as Record<string, unknown>;

					if (record.user_id !== userIdentifier || record.device_id !== deviceIdentifier) continue;

					const serialized = JSON.stringify(record);

					returned.add(deviceIdentifier);

					if (existing.get(deviceIdentifier) === serialized) continue;

					database.connection.prepare(`
						INSERT INTO e2ee_remote_device_keys (user_identifier, device_identifier, content, stream_ordering, updated_at)
						VALUES (?, ?, ?, ?, ?)
						ON CONFLICT (user_identifier, device_identifier) DO UPDATE SET
							content = excluded.content,
							stream_ordering = excluded.stream_ordering,
							updated_at = excluded.updated_at
					`).run(userIdentifier, deviceIdentifier, serialized, stream.next(), Date.now());
					changed = true;
				}

				for (const deviceIdentifier of existing.keys()) {
					if (returned.has(deviceIdentifier)) continue;

					database.connection.prepare("DELETE FROM e2ee_remote_device_keys WHERE user_identifier = ? AND device_identifier = ?").run(userIdentifier, deviceIdentifier);
					changed = true;
				}

				if (changed) database.connection.prepare("INSERT INTO device_list_changes (user_identifier, stream_ordering) VALUES (?, ?)").run(userIdentifier, stream.next());
			}
		});
	};

	private static filterRemoteKeyResponse(serverName: string, requested: Record<string, unknown>, path: string, result: Record<string, unknown>): Record<string, unknown> {
		const allowedUsers = new Set<string>();

		for (const userIdentifier of Object.keys(requested)) {
			const parsed = Identifiers.parseUserIdentifier(userIdentifier);

			if (parsed && parsed.serverName === serverName && !Identifiers.isLocalServer(parsed.serverName)) allowedUsers.add(userIdentifier);
		}

		const filtered: Record<string, unknown> = { failures: {} };

		if (path.endsWith("claim")) {
			const oneTimeKeys = result.one_time_keys;

			if (typeof oneTimeKeys === "object" && oneTimeKeys !== null && !Array.isArray(oneTimeKeys)) {
				const output: Record<string, Record<string, unknown>> = {};

				for (const [userIdentifier, devices] of Object.entries(oneTimeKeys as Record<string, unknown>)) {
					if (!allowedUsers.has(userIdentifier) || typeof devices !== "object" || devices === null || Array.isArray(devices)) continue;

					const requestedDevices = typeof requested[userIdentifier] === "object" && requested[userIdentifier] !== null && !Array.isArray(requested[userIdentifier])
						? requested[userIdentifier] as Record<string, unknown>
						: {};
					const outputDevices: Record<string, unknown> = {};

					for (const [deviceIdentifier, keys] of Object.entries(devices as Record<string, unknown>)) {
						const requestedAlgorithm = requestedDevices[deviceIdentifier];

						if (typeof requestedAlgorithm !== "string") continue;
						if (typeof keys !== "object" || keys === null || Array.isArray(keys)) continue;

						const outputKeys: Record<string, unknown> = {};

						for (const [keyIdentifier, keyContent] of Object.entries(keys as Record<string, unknown>)) {
							if (!keyIdentifier.startsWith(`${requestedAlgorithm}:`)) continue;
							if (typeof keyContent !== "object" || keyContent === null || Array.isArray(keyContent)) continue;

							outputKeys[keyIdentifier] = keyContent;
						}

						if (Object.keys(outputKeys).length > 0) outputDevices[deviceIdentifier] = outputKeys;
					}

					if (Object.keys(outputDevices).length > 0) output[userIdentifier] = outputDevices;
				}

				filtered.one_time_keys = output;
			}

			return filtered;
		}

		const deviceKeys = result.device_keys;

		if (typeof deviceKeys === "object" && deviceKeys !== null && !Array.isArray(deviceKeys)) {
			const output: Record<string, Record<string, unknown>> = {};

			for (const [userIdentifier, devices] of Object.entries(deviceKeys as Record<string, unknown>)) {
				if (!allowedUsers.has(userIdentifier) || typeof devices !== "object" || devices === null || Array.isArray(devices)) continue;

				const requestedDevices = Array.isArray(requested[userIdentifier]) ? new Set((requested[userIdentifier] as unknown[]).filter((item): item is string => typeof item === "string")) : undefined;
				const outputDevices: Record<string, unknown> = {};

				for (const [deviceIdentifier, content] of Object.entries(devices as Record<string, unknown>)) {
					if (requestedDevices !== undefined && requestedDevices.size > 0 && !requestedDevices.has(deviceIdentifier)) continue;
					if (typeof content !== "object" || content === null || Array.isArray(content)) continue;

					const record = content as Record<string, unknown>;

					if (record.user_id !== userIdentifier || record.device_id !== deviceIdentifier) continue;

					outputDevices[deviceIdentifier] = record;
				}

				if (Object.keys(outputDevices).length > 0) output[userIdentifier] = outputDevices;
			}

			filtered.device_keys = output;
		}

		for (const field of ["master_keys", "self_signing_keys", "user_signing_keys"]) {
			const value = result[field];

			if (typeof value !== "object" || value === null || Array.isArray(value)) continue;

			const output: Record<string, unknown> = {};

			for (const [userIdentifier, content] of Object.entries(value as Record<string, unknown>)) {
				if (!allowedUsers.has(userIdentifier) || typeof content !== "object" || content === null || Array.isArray(content)) continue;

				const record = content as Record<string, unknown>;

				if (record.user_id !== undefined && record.user_id !== userIdentifier) continue;

				output[userIdentifier] = record;
			}

			if (Object.keys(output).length > 0) filtered[field] = output;
		}

		return filtered;
	};

	private static cachedRemoteDeviceKeys(requested: Record<string, unknown>, path: string): Record<string, unknown> | undefined {
		if (path.endsWith("claim")) return undefined;

		const deviceKeys: Record<string, Record<string, unknown>> = {};

		for (const userIdentifier of Object.keys(requested)) {
			const parsed = Identifiers.parseUserIdentifier(userIdentifier);

			if (!parsed || Identifiers.isLocalServer(parsed.serverName)) continue;

			const rows = database.connection.prepare(`
				SELECT device_identifier, content
				FROM e2ee_remote_device_keys
				WHERE user_identifier = ?
			`).all(userIdentifier) as unknown as Array<{ device_identifier: string; content: string }>;
			const requestedDevices = Array.isArray(requested[userIdentifier]) ? new Set((requested[userIdentifier] as unknown[]).filter((item): item is string => typeof item === "string")) : undefined;

			if (rows.length === 0) continue;

			const devices: Record<string, unknown> = {};

			for (const row of rows) {
				if (requestedDevices !== undefined && requestedDevices.size > 0 && !requestedDevices.has(row.device_identifier)) continue;

				try {
					const content: unknown = JSON.parse(row.content);

					if (typeof content !== "object" || content === null || Array.isArray(content)) continue;

					devices[row.device_identifier] = content;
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

		// Servers are independent: query them concurrently instead of letting
		// one slow/dead homeserver delay keys from every other server.
		await Federation.runWithConcurrency([...byServer.entries()], verificationConcurrency, async ([serverName, serverRequested]) => {
			try {
				const field = path.endsWith("claim") ? "one_time_keys" : "device_keys";

				const result = await Federation.request(serverName, "POST", `/_matrix/federation/v1/${path}`, {
					[field]: serverRequested
				});
				const filtered = Federation.filterRemoteKeyResponse(serverName, serverRequested, path, result);

				results.push(filtered);

				if (!path.endsWith("claim")) try {
					Federation.cacheRemoteDeviceKeys(serverName, serverRequested, filtered);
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
		});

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

		const readEventList = (field: "prev_events" | "auth_events"): string[] => {
			const value = template[field];

			if (value === undefined) return [];
			if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) throw new ErrorResponse(`The remote join template has an invalid ${field} field.`, {
				errcode: ErrorCode.Unknown
			});

			return value as string[];
		};
		const originServerTs = template.origin_server_ts;

		if (originServerTs !== undefined && (typeof originServerTs !== "number" || !Number.isSafeInteger(originServerTs) || originServerTs < 0)) throw new ErrorResponse("The remote join template has an invalid origin_server_ts field.", {
			errcode: ErrorCode.Unknown
		});

		const depth = template.depth;

		if (depth !== undefined && (typeof depth !== "number" || !Number.isSafeInteger(depth) || depth < 0)) throw new ErrorResponse("The remote join template has an invalid depth field.", {
			errcode: ErrorCode.Unknown
		});

		const event: Record<string, unknown> = {
			...template,
			room_id: roomIdentifier,
			sender: userIdentifier,
			state_key: userIdentifier,
			origin_server_ts: originServerTs ?? Date.now(),
			depth: depth ?? 1,
			prev_events: readEventList("prev_events"),
			auth_events: readEventList("auth_events"),
			unsigned: {},
			signatures: {}
		};

		if (roomVersion === "11" || roomVersion === "12") delete event.origin;
		else event.origin = configuration.server.name;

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
			const candidates = sorted.filter((event) => Federation.belongsToRoom(event, roomIdentifier, roomVersion)
				&& !Event.findAny(Federation.eventIdentifierOf(event, roomVersion)));
			// Signature checks (key fetches) dominate on large rooms; verify
			// them concurrently, then ingest in topological order below.
			const verified = await Federation.verifyEventsInParallel(candidates, async (event) => {
				try {
					await Federation.verifyEvent(event, typeof event.event_id === "string" ? event.event_id : undefined, roomVersion, roomIdentifier);
				} catch (error) {
					federationLogger.warn(`Ignoring an event from the join response of "${roomIdentifier}":`, error);

					throw error;
				}
			});

			for (const [index, event] of candidates.entries()) {
				if (!verified[index]) continue;

				try {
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

		// The join itself is usable as soon as the auth chain and our own
		// membership are ingested. The rest of the state (every other member
		// on large rooms, plus name/topic/...) follows in the background so
		// the client is not left waiting on tens of thousands of signature
		// checks and ingests for a single HTTP response.
		void Federation.ingestJoinStateInBackground(serverName, roomIdentifier, state, returnedEvent, roomVersion, ingestBatch)
			.catch((error: unknown) => {
				federationLogger.warn(`Could not backfill the state of "${roomIdentifier}" after joining:`, error);
			});
	};

	private static async ingestJoinStateInBackground(
		serverName: string,
		roomIdentifier: string,
		state: readonly Record<string, unknown>[],
		joinEvent: Record<string, unknown>,
		roomVersion: string,
		ingestBatch: (events: Record<string, unknown>[]) => Promise<void>
	): Promise<void> {
		if (state.length > 0) await ingestBatch([...state]);

		// The resident server honoured omit_members (or returned no member
		// state at all): fetch the full state snapshot at our join event so
		// the member list eventually matches a classic join. Servers that
		// ignored omit_members already delivered it above.
		const stateHasOtherMembers = state.some((event) => event.type === "m.room.member"
			&& typeof event.state_key === "string"
			&& event.state_key !== joinEvent.state_key);

		if (stateHasOtherMembers) return;

		const joinEventIdentifier = Federation.eventIdentifierOf(joinEvent, roomVersion);
		const response = await Federation.request(serverName, "GET", `/_matrix/federation/v1/state/${encodeURIComponent(roomIdentifier)}?event_id=${encodeURIComponent(joinEventIdentifier)}`);

		await ingestBatch(Federation.readPduArray(response.auth_chain));
		await ingestBatch(Federation.readPduArray(response.pdus));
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
				else {
					// Spec discovery order: .well-known, then SRV
					// (_matrix-fed._tcp, then _matrix._tcp), then host:8448.
					// Without SRV, servers published only via DNS records
					// systematically hit a dead :8448 endpoint.
					const srvTarget = await Federation.fetchSrvServer(host);

					if (srvTarget !== undefined) baseUrl = `https://${srvTarget}`;
				}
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

	private static async fetchSrvServer(hostname: string): Promise<string | undefined> {
		// SRV only applies to DNS names, never to IP literals.
		if (isIP(Network.normalizeHostname(hostname)) !== 0) return undefined;

		for (const service of ["_matrix-fed._tcp", "_matrix._tcp"]) {
			let records: Awaited<ReturnType<typeof resolveSrv>>;

			try {
				// resolveSrv has no timeout option; bound it like the other
				// discovery steps so a dead resolver cannot stall a join.
				records = await Network.withTimeout(resolveSrv(`${service}.${hostname}`), configuration.federation.discoveryTimeoutMilliseconds);
			} catch (error) {
				federationLogger.debug(`No ${service} SRV record for "${hostname}":`, error);

				continue;
			}

			for (const record of records) {
				const target = Network.normalizeHostname(record.name).replace(/\.$/, "");

				if (target === "" || target === "." || Federation.isInsecureHost(target)) continue;

				try {
					const validTarget = Identifiers.validateServerName(target);

					await Network.assertPublicHost(Federation.splitServerName(validTarget).host, "federation");

					return `${validTarget}:${record.port}`;
				} catch (error) {
					federationLogger.debug(`Skipping unusable SRV target "${target}" for "${hostname}":`, error);
				}
			}
		}

		return undefined;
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

		// Binary heap over `compare`: re-sorting the ready set on every pop
		// is O(n^2 log n) and synchronously stalls the process on the member
		// events of a large room's state snapshot.
		const ready: string[] = [];

		const heapPush = (identifier: string): void => {
			ready.push(identifier);
			let index = ready.length - 1;

			while (index > 0) {
				const parent = Math.floor((index - 1) / 2);

				if (compare(ready[index]!, ready[parent]!) >= 0) break;

				[ready[index], ready[parent]] = [ready[parent]!, ready[index]!];
				index = parent;
			}
		};

		const heapPop = (): string | undefined => {
			const top = ready[0];

			if (top === undefined) return undefined;

			const last = ready.pop();

			if (last === undefined || ready.length === 0) return top;

			ready[0] = last;

			let index = 0;

			for (;;) {
				const left = index * 2 + 1;
				const right = left + 1;
				let smallest = index;

				if (left < ready.length && compare(ready[left]!, ready[smallest]!) < 0) smallest = left;
				if (right < ready.length && compare(ready[right]!, ready[smallest]!) < 0) smallest = right;
				if (smallest === index) break;

				[ready[index], ready[smallest]] = [ready[smallest]!, ready[index]!];
				index = smallest;
			}

			return top;
		};

		for (const [identifier, degree] of inDegree) {
			if (degree === 0) heapPush(identifier);
		}

		const ordered: Record<string, unknown>[] = [];

		for (;;) {
			const identifier = heapPop();

			if (identifier === undefined) break;

			const event = byIdentifier.get(identifier);

			if (event) ordered.push(event);

			for (const dependent of dependents.get(identifier) ?? []) {
				const nextDegree = (inDegree.get(dependent) ?? 0) - 1;

				inDegree.set(dependent, nextDegree);

				if (nextDegree === 0) heapPush(dependent);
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

		const candidates = sorted
			.map((event) => {
				const currentRoomVersion = Federation.eventRoomVersion(event, resolvedRoomVersion);
				const identifier = Federation.eventIdentifierOf(event, currentRoomVersion);

				return { event, currentRoomVersion, identifier };
			})
			.filter((candidate) => !Event.findAny(candidate.identifier));
		const verified = await Federation.verifyEventsInParallel(candidates.map((candidate) => candidate.event), async (event) => {
			const candidate = candidates.find((entry) => entry.event === event);

			if (!candidate) throw new Error("Unknown candidate event.");

			try {
				await Federation.verifyEvent(event, candidate.identifier, candidate.currentRoomVersion, roomIdentifier);
			} catch (error) {
				federationLogger.debug(`Ignoring fetched auth event "${candidate.identifier}" for "${roomIdentifier}":`, error);

				throw error;
			}
		});

		for (const [index, candidate] of candidates.entries()) {
			if (!verified[index] || Event.findAny(candidate.identifier)) continue;

			try {
				Event.ingest(candidate.event, {
					eventIdentifier: candidate.identifier,
					roomIdentifier,
					roomVersion: candidate.currentRoomVersion,
					useAuthEvents: true,
					allowMissingRedactionTarget: true,
					relay: false,
					streamOrdering: orderings.get(candidate.identifier) ?? stream.historyNext()
				});
			} catch (error) {
				federationLogger.debug(`Ignoring fetched auth event "${candidate.identifier}" for "${roomIdentifier}":`, error);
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

		if (location) return Federation.fetchRedirectedMedia(location, response.url || undefined);

		const headers = new Headers();
		const partContentType = contentPart.headers.get("content-type") ?? "application/octet-stream";
		const partContentDisposition = contentPart.headers.get("content-disposition");

		headers.set("Content-Type", partContentType);
		headers.set("Content-Length", String(contentPart.body.length));

		if (partContentDisposition) headers.set("Content-Disposition", partContentDisposition);
		else if (fileName !== undefined) headers.set("Content-Disposition", `inline; filename="${fileName.replace(/["\\]/g, "_")}"`);
		else headers.set("Content-Disposition", `inline; filename="${mediaIdentifier}"`);

		return Media.sanitizeRemoteResponse(new Response(new Uint8Array(contentPart.body), {
			status: 200,
			headers
		}), fileName ?? mediaIdentifier);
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
			const value = line.slice(colon + 1).trim().replace(/[\r\n]+/g, " ");

			if (name !== "") headers.set(name, value);
		}

		return {
			headers,
			body: part.subarray(separatorIndex + separatorLength)
		};
	};

	private static async fetchRedirectedMedia(location: string, baseUrl?: string): Promise<Response> {
		let url: URL;

		try {
			url = baseUrl === undefined ? new URL(location) : new URL(location, baseUrl);
		} catch {
			throw new ErrorResponse("Remote media redirect had an invalid target.", {
				errcode: ErrorCode.NotFound
			});
		}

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

			return Media.sanitizeRemoteResponse(response);
		}

		throw new ErrorResponse("Too many remote media redirects.", {
			errcode: ErrorCode.NotFound
		});
	};
};