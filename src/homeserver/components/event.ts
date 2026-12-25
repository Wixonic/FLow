import { createHash } from "node:crypto";

import { canonicalJson } from "../../shared/canonical-json.ts";
import { ErrorCode } from "../../shared/error.ts";

import { configuration } from "../config.ts";
import { BaseComponent } from "../lib/base.ts";
import { changeNotifier } from "../lib/change-notifier.ts";
import { database } from "../lib/database.ts";
import { FederationOutbox } from "../lib/federation-outbox.ts";
import { Identifiers } from "../lib/identifiers.ts";
import { parseStoredJsonObject } from "../lib/json.ts";
import { ErrorResponse } from "../lib/route.ts";
import { Signing } from "../lib/signing.ts";
import { StateResolution } from "../lib/state-resolution.ts";
import { stream } from "../lib/stream.ts";

import { User } from "./user.ts";

import type { RoomRow } from "./room.ts";

export interface EventRow {
	event_identifier: string;
	room_identifier: string;
	sender: string;
	type: string;
	state_key: string | null;
	origin: string | null;
	origin_server_ts: number;
	content: string;
	prev_events: string;
	auth_events: string;
	depth: number;
	stream_ordering: number;
	redacts: string | null;
	unsigned: string | null;
	hashes: string | null;
	signatures: string | null;
};

export interface EventCreateOptions {
	roomIdentifier: string;
	sender: string;
	type: string;
	stateKey?: string | null;
	content: Record<string, unknown>;
	redacts?: string | null;
	originServerTs?: number;
	// Only for the trusted loopback internal API (bridge ghosts/system).
	// Public client/federation paths must never set this.
	bypassAuth?: boolean;
};

export interface EventIngestOptions {
	eventIdentifier?: string;
	roomIdentifier?: string;
	roomVersion?: string;
	skipAuth?: boolean;
	useAuthEvents?: boolean;
	allowMissingRedactionTarget?: boolean;
	relay?: boolean;
	origin?: string;
	streamOrdering?: number;
};

export interface EventClientOptions {
	includeRoomIdentifier?: boolean;
	redactedEventIdentifiers?: ReadonlySet<string>;
};

export interface EventMessageOptions {
	from?: number;
	to?: number;
	direction: "b" | "f";
	limit: number;
	types?: readonly string[];
	notTypes?: readonly string[];
	containsUrl?: boolean;
};

export interface EventContextOptions {
	limit: number;
};

export interface EventRelationOptions {
	from?: number;
	to?: number;
	direction: "b" | "f";
	limit: number;
	relationType?: string;
	eventType?: string;
};

export interface PowerLevels {
	ban: number;
	events: Record<string, number>;
	eventsDefault: number;
	invite: number;
	kick: number;
	redact: number;
	stateDefault: number;
	users: Record<string, number>;
	usersDefault: number;
};

interface EventAuthInput {
	room: RoomRow;
	sender: string;
	type: string;
	stateKey: string | null;
	content: Record<string, unknown>;
	redacts: string | null;
	prevEvents: readonly string[];
};

interface RedactedContentRow {
	redacts: string;
};

const stateSeparator = "\u0000";

const allowedTopLevelKeys = [
	"event_id",
	"type",
	"room_id",
	"sender",
	"state_key",
	"content",
	"hashes",
	"signatures",
	"depth",
	"prev_events",
	"auth_events",
	"origin_server_ts",
	"origin",
	"membership",
	"prev_state",
	"redacts"
] as const;

const allowedTopLevelKeysV11 = [
	"event_id",
	"type",
	"room_id",
	"sender",
	"state_key",
	"content",
	"hashes",
	"signatures",
	"depth",
	"prev_events",
	"auth_events",
	"origin_server_ts"
] as const;

const powerLevelRedactionKeys = [
	"ban",
	"events",
	"events_default",
	"kick",
	"redact",
	"state_default",
	"users",
	"users_default",
	"invite"
] as const;

const stateEventTypes = new Set([
	"m.room.create",
	"m.room.member",
	"m.room.power_levels",
	"m.room.join_rules",
	"m.room.history_visibility",
	"m.room.guest_access",
	"m.room.canonical_alias",
	"m.room.name",
	"m.room.topic",
	"m.room.avatar",
	"m.room.encryption",
	"m.room.server_acl",
	"m.room.retention",
	"m.room.pinned_events",
	"m.room.tombstone",
	"m.room.third_party_invite"
]);

const eventTypePattern = /^[^\s\u0000]{1,255}$/;
const transactionIdentifierPattern = /^[^\s/]{1,255}$/;

export class Event extends BaseComponent {
	readonly eventIdentifier: string;
	readonly roomIdentifier: string;
	readonly sender: string;
	readonly type: string;
	readonly stateKey: string | null;
	readonly origin: string | null;
	readonly originServerTs: number;
	readonly content: Record<string, unknown>;
	readonly prevEvents: string[];
	readonly authEvents: string[];
	readonly depth: number;
	readonly streamOrdering: number;
	readonly redacts: string | null;
	readonly unsigned: Record<string, unknown>;
	readonly hashes: Record<string, unknown>;
	readonly signatures: Record<string, unknown>;

	private static readonly roomVersionCache = new Map<string, string>();

	private constructor(row: EventRow) {
		super();

		this.eventIdentifier = row.event_identifier;
		this.roomIdentifier = row.room_identifier;
		this.sender = row.sender;
		this.type = row.type;
		this.stateKey = row.state_key;
		this.origin = row.origin ?? null;
		this.originServerTs = Number(row.origin_server_ts);
		this.content = parseStoredJsonObject(row.content);
		this.prevEvents = Event.parseStringArray(row.prev_events);
		this.authEvents = Event.parseStringArray(row.auth_events);
		this.depth = Number(row.depth);
		this.streamOrdering = Number(row.stream_ordering);
		this.redacts = row.redacts;
		this.unsigned = row.unsigned === null ? {} : parseStoredJsonObject(row.unsigned);
		this.hashes = row.hashes === null ? {} : parseStoredJsonObject(row.hashes);
		this.signatures = row.signatures === null ? {} : parseStoredJsonObject(row.signatures);
	};

	static fromRow(row: EventRow): Event {
		return new Event(row);
	};

	static find(roomIdentifier: string, eventIdentifier: string): Event | undefined {
		const row = database.connection.prepare(`
			SELECT event_identifier, room_identifier, sender, type, state_key, origin, origin_server_ts, content,
				prev_events, auth_events, depth, stream_ordering, redacts, unsigned, hashes, signatures
			FROM events
			WHERE room_identifier = ? AND event_identifier = ?
		`).get(roomIdentifier, eventIdentifier) as unknown as EventRow | undefined;

		return row ? Event.fromRow(row) : undefined;
	};

	static require(roomIdentifier: string, eventIdentifier: string): Event {
		const event = Event.find(roomIdentifier, eventIdentifier);

		if (!event) throw new ErrorResponse("Event not found.", {
			errcode: ErrorCode.NotFound
		});

		return event;
	};

	static findAny(eventIdentifier: string): Event | undefined {
		const row = database.connection.prepare(`
			SELECT event_identifier, room_identifier, sender, type, state_key, origin, origin_server_ts, content,
				prev_events, auth_events, depth, stream_ordering, redacts, unsigned, hashes, signatures
			FROM events
			WHERE event_identifier = ?
		`).get(eventIdentifier) as unknown as EventRow | undefined;

		return row ? Event.fromRow(row) : undefined;
	};

	static getLatest(roomIdentifier: string): Event | undefined {
		const row = database.connection.prepare(`
			SELECT event_identifier, room_identifier, sender, type, state_key, origin, origin_server_ts, content,
				prev_events, auth_events, depth, stream_ordering, redacts, unsigned, hashes, signatures
			FROM events
			WHERE room_identifier = ?
			ORDER BY stream_ordering DESC
			LIMIT 1
		`).get(roomIdentifier) as unknown as EventRow | undefined;

		return row ? Event.fromRow(row) : undefined;
	};

	static getOldest(roomIdentifier: string): Event | undefined {
		const row = database.connection.prepare(`
			SELECT event_identifier, room_identifier, sender, type, state_key, origin, origin_server_ts, content,
				prev_events, auth_events, depth, stream_ordering, redacts, unsigned, hashes, signatures
			FROM events
			WHERE room_identifier = ?
			ORDER BY stream_ordering ASC
			LIMIT 1
		`).get(roomIdentifier) as unknown as EventRow | undefined;

		return row ? Event.fromRow(row) : undefined;
	};

	static hasEventBefore(roomIdentifier: string, streamOrdering: number): boolean {
		const row = database.connection.prepare(`
			SELECT 1 AS found
			FROM events
			WHERE room_identifier = ? AND stream_ordering < ?
			LIMIT 1
		`).get(roomIdentifier, streamOrdering) as unknown as { found: number } | undefined;

		return row !== undefined;
	};

	static findAtOrBeforeStreamOrdering(roomIdentifier: string, streamOrdering: number): Event | undefined {
		const row = database.connection.prepare(`
			SELECT event_identifier, room_identifier, sender, type, state_key, origin, origin_server_ts, content,
				prev_events, auth_events, depth, stream_ordering, redacts, unsigned, hashes, signatures
			FROM events
			WHERE room_identifier = ? AND stream_ordering <= ?
			ORDER BY stream_ordering DESC
			LIMIT 1
		`).get(roomIdentifier, streamOrdering) as unknown as EventRow | undefined;

		return row ? Event.fromRow(row) : undefined;
	};

	static state(roomIdentifier: string): Map<string, Event> {
		const rows = database.connection.prepare(`
			SELECT e.event_identifier, e.room_identifier, e.sender, e.type, e.state_key, e.origin, e.origin_server_ts,
				e.content, e.prev_events, e.auth_events, e.depth, e.stream_ordering, e.redacts, e.unsigned,
				e.hashes, e.signatures
			FROM room_state s
			JOIN events e ON e.event_identifier = s.event_identifier
			WHERE s.room_identifier = ?
		`).all(roomIdentifier) as unknown as EventRow[];

		const state = new Map<string, Event>();

		for (const row of rows) state.set(Event.stateIdentifier(row.type, row.state_key ?? ""), Event.fromRow(row));

		return state;
	};

	static currentState(roomIdentifier: string): Event[] {
		const rows = database.connection.prepare(`
			SELECT e.event_identifier, e.room_identifier, e.sender, e.type, e.state_key, e.origin, e.origin_server_ts,
				e.content, e.prev_events, e.auth_events, e.depth, e.stream_ordering, e.redacts, e.unsigned,
				e.hashes, e.signatures
			FROM room_state s
			JOIN events e ON e.event_identifier = s.event_identifier
			WHERE s.room_identifier = ?
			ORDER BY s.type, s.state_key
		`).all(roomIdentifier) as unknown as EventRow[];

		return rows.map((row) => Event.fromRow(row));
	};

	static stateIdentifier(type: string, stateKey: string): string {
		return `${type}${stateSeparator}${stateKey}`;
	};

	static create(options: EventCreateOptions): Event {
		const room = database.connection.prepare(`
			SELECT room_identifier, creator, room_version, created_at, server_name
			FROM rooms
			WHERE room_identifier = ?
		`).get(options.roomIdentifier) as unknown as RoomRow | undefined;

		if (!room) throw new ErrorResponse("Room not found.", {
			errcode: ErrorCode.NotFound
		});

		const stateKey = options.stateKey ?? null;
		const state = Event.state(options.roomIdentifier);
		const latest = Event.getLatest(options.roomIdentifier);
		const prevEvents = latest ? [latest.eventIdentifier] : [];
		const depth = latest ? latest.depth + 1 : 1;
		const authEvents = Event.buildAuthEvents(state, options, room.room_version);
		const originServerTs = options.originServerTs ?? Date.now();
		const content: Record<string, unknown> =
			(room.room_version === "11" || room.room_version === "12") && options.type === "m.room.redaction" && options.redacts !== undefined && options.redacts !== null && options.content.redacts === undefined
				? { ...options.content, redacts: options.redacts }
				: options.content;

		if (!options.bypassAuth) Event.checkAuth({
			room,
			sender: options.sender,
			type: options.type,
			stateKey,
			content,
			redacts: options.redacts ?? null,
			prevEvents
		}, state);

		const origin = room.room_version !== "11" && room.room_version !== "12" ? configuration.server.name : null;
		const event: Record<string, unknown> = {
			sender: options.sender,
			type: options.type,
			content,
			origin_server_ts: originServerTs,
			depth,
			prev_events: prevEvents,
			auth_events: authEvents,
			signatures: {}
		};

		if (origin !== null) event.origin = origin;
		// Room-version-12 create events omit room_id and derive both the room ID and event ID from their reference hash.
		if (!(room.room_version === "12" && options.type === "m.room.create")) event.room_id = options.roomIdentifier;
		if (stateKey !== null) event.state_key = stateKey;
		if (room.room_version !== "11" && room.room_version !== "12" && options.redacts !== undefined && options.redacts !== null) event.redacts = options.redacts;

		let contentHash: string;
		let eventIdentifier: string;

		try {
			contentHash = Event.contentHash(event);
			event.hashes = {
				sha256: contentHash
			};

			eventIdentifier = Event.referenceHash(event, room.room_version);
			event.signatures = Event.sign(event, configuration.server.name, room.room_version);
		} catch (error) {
			throw new ErrorResponse("The event content cannot be serialised as canonical JSON.", {
				errcode: ErrorCode.BadJson,
				cause: error
			});
		}

		if (room.room_version === "12" && options.type === "m.room.create" && options.roomIdentifier !== `!${eventIdentifier.slice(1)}`) throw new ErrorResponse("The room identifier does not match the create event.", {
			errcode: ErrorCode.BadJson
		});

		const unsigned = Event.buildUnsigned(state, options, stateKey);
		const streamOrdering = database.transaction(() => {
			const nextStreamOrdering = stream.next();

			database.connection.prepare(`
				INSERT INTO events (
					event_identifier, room_identifier, sender, type, state_key, origin, origin_server_ts, content,
					prev_events, auth_events, depth, stream_ordering, redacts, unsigned, hashes, signatures
				)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`).run(
				eventIdentifier,
				options.roomIdentifier,
				options.sender,
				options.type,
				stateKey,
				origin,
				originServerTs,
				JSON.stringify(content),
				JSON.stringify(prevEvents),
				JSON.stringify(authEvents),
				depth,
				nextStreamOrdering,
				options.redacts ?? null,
				JSON.stringify(unsigned),
				JSON.stringify(event.hashes),
				JSON.stringify(event.signatures)
			);

			if (stateKey !== null) {
				database.connection.prepare(`
					INSERT INTO room_state (room_identifier, type, state_key, event_identifier)
					VALUES (?, ?, ?, ?)
					ON CONFLICT (room_identifier, type, state_key) DO UPDATE SET
						event_identifier = excluded.event_identifier
				`).run(options.roomIdentifier, options.type, stateKey, eventIdentifier);
			}

			if (options.type === "m.room.member" && stateKey !== null) Event.updateMembership(options.roomIdentifier, stateKey, options.content, eventIdentifier);

			return nextStreamOrdering;
		});

		if (configuration.federation.enabled) FederationOutbox.enqueueForEvent({
			roomIdentifier: options.roomIdentifier,
			eventIdentifier,
			type: options.type,
			stateKey,
			content
		});

		changeNotifier.notify();

		return Event.require(options.roomIdentifier, eventIdentifier);
	};

	static ingest(raw: Record<string, unknown>, options: EventIngestOptions = {}): Event {
		const type = Event.validateEventType(raw.type);
		const content = Event.requireJsonObject(raw.content, "content");
		const declaredCreateRoomVersion = type === "m.room.create" ? (typeof content.room_version === "string" ? content.room_version : "1") : undefined;

		if (declaredCreateRoomVersion === "12" && Object.hasOwn(raw, "room_id")) throw new ErrorResponse("Room-version-12 create events must not contain room_id.", {
			errcode: ErrorCode.BadJson
		});

		const roomIdentifier = typeof raw.room_id === "string"
			? raw.room_id
			: options.roomIdentifier ?? (type === "m.room.create" && content.room_version === "12"
				? `!${Event.referenceHash(raw, "12").slice(1)}`
				: undefined);

		if (roomIdentifier === undefined) throw new ErrorResponse("The event has no room identifier.", {
			errcode: ErrorCode.BadJson
		});

		const parsedRoom = Identifiers.parseRoomIdentifier(roomIdentifier);

		if (!parsedRoom) throw new ErrorResponse("Invalid room identifier.", {
			errcode: ErrorCode.BadJson
		});

		if (typeof raw.sender !== "string") throw new ErrorResponse("The event has no sender.", {
			errcode: ErrorCode.BadJson
		});

		const sender = raw.sender;
		const parsedSender = Identifiers.parseUserIdentifier(sender);

		if (!parsedSender) throw new ErrorResponse("Invalid sender identifier.", {
			errcode: ErrorCode.BadJson
		});

		let roomRow = database.connection.prepare(`
			SELECT room_identifier, creator, room_version, created_at, server_name
			FROM rooms
			WHERE room_identifier = ?
		`).get(roomIdentifier) as unknown as RoomRow | undefined;

		const roomVersion = type === "m.room.create"
			? (typeof content.room_version === "string" ? content.room_version : "1")
			: (roomRow?.room_version ?? options.roomVersion ?? configuration.room.defaultVersion);

		const stateKey = raw.state_key === undefined ? null : Event.validateStateKey(raw.state_key);
		const origin = raw.origin === undefined ? null : Event.requireString(raw.origin, "origin");
		const originServerTs = Event.requireSafeInteger(raw.origin_server_ts, "origin_server_ts");
		const depth = Event.requireSafeInteger(raw.depth, "depth");
		const prevEvents = Event.readEventIdentifiers(raw.prev_events, "prev_events");
		const authEvents = Event.readEventIdentifiers(raw.auth_events, "auth_events");
		const rawRedacts = raw.redacts === undefined || raw.redacts === null ? null : Event.requireString(raw.redacts, "redacts");
		const contentRedacts = (roomVersion === "11" || roomVersion === "12") && type === "m.room.redaction" && typeof content.redacts === "string" && content.redacts !== ""
			? content.redacts
			: null;
		const redacts = rawRedacts ?? contentRedacts;
		const unsigned = Event.optionalJsonObject(raw.unsigned);
		const hashes = Event.optionalJsonObject(raw.hashes);
		const signatures = Event.optionalJsonObject(raw.signatures);
		const computedIdentifier = Event.referenceHash(raw, roomVersion);
		const eventIdentifier = options.eventIdentifier ?? computedIdentifier;

		if (eventIdentifier !== computedIdentifier) throw new ErrorResponse("The event identifier does not match the event.", {
			errcode: ErrorCode.BadJson
		});

		const existing = Event.find(roomIdentifier, eventIdentifier);

		if (existing) return existing;

		if (Identifiers.isLocalServer(parsedSender.serverName)) {
			if (!User.find(sender)) throw new ErrorResponse("The event sender does not exist.", {
				errcode: ErrorCode.NotFound
			});
		} else User.ensureRemote(sender);

		if (type === "m.room.create" && (stateKey !== "" || prevEvents.length > 0 || authEvents.length > 0)) throw new ErrorResponse("Invalid create event.", {
			errcode: ErrorCode.Forbidden
		});

		const knownPreviousEvents = prevEvents
			.map((identifier) => Event.find(roomIdentifier, identifier))
			.filter((event): event is Event => event !== undefined);

		for (const previousEvent of knownPreviousEvents) {
			if (depth <= previousEvent.depth) throw new ErrorResponse("The event depth must be greater than its previous events.", {
				errcode: ErrorCode.BadJson
			});
		}

		const roomServerName = parsedRoom.serverName ?? options.origin ?? parsedSender.serverName;

		if (!roomRow) {
			if (type !== "m.room.create") throw new ErrorResponse("The room does not exist.", {
				errcode: ErrorCode.NotFound
			});

			if (!Event.isSupportedRoomVersion(roomVersion)) throw new ErrorResponse("Unsupported room version.", {
				errcode: ErrorCode.Forbidden
			});

			if (content.creator !== undefined && content.creator !== sender) throw new ErrorResponse("The create event creator must match the sender.", {
				errcode: ErrorCode.Forbidden
			});

			database.connection.prepare(`
				INSERT INTO rooms (room_identifier, creator, room_version, created_at, server_name)
				VALUES (?, ?, ?, ?, ?)
				ON CONFLICT (room_identifier) DO NOTHING
			`).run(roomIdentifier, sender, roomVersion, originServerTs, roomServerName);

			roomRow = database.connection.prepare(`
				SELECT room_identifier, creator, room_version, created_at, server_name
				FROM rooms
				WHERE room_identifier = ?
			`).get(roomIdentifier) as unknown as RoomRow;
		}

		const room = roomRow;

		if (!options.skipAuth) {
			const authState = options.useAuthEvents && type !== "m.room.create"
				? Event.buildAuthStateFromIdentifiers(roomIdentifier, authEvents, room.room_version)
				: Event.state(roomIdentifier);

			Event.checkAuth({
				room,
				sender,
				type,
				stateKey,
				content,
				redacts,
				prevEvents
			}, authState, {
				allowMissingRedactionTarget: options.allowMissingRedactionTarget
			});
		}

		database.transaction(() => {
			const streamOrdering = options.streamOrdering ?? stream.next();

			database.connection.prepare(`
				INSERT INTO events (
					event_identifier, room_identifier, sender, type, state_key, origin, origin_server_ts, content,
					prev_events, auth_events, depth, stream_ordering, redacts, unsigned, hashes, signatures
				)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`).run(
				eventIdentifier,
				roomIdentifier,
				sender,
				type,
				stateKey,
				origin,
				originServerTs,
				JSON.stringify(content),
				JSON.stringify(prevEvents),
				JSON.stringify(authEvents),
				depth,
				streamOrdering,
				redacts,
				JSON.stringify(unsigned),
				JSON.stringify(hashes),
				JSON.stringify(signatures)
			);

			if (type === "m.room.create") database.connection.prepare(`
				UPDATE rooms SET creator = ?, room_version = ?, server_name = ? WHERE room_identifier = ?
			`).run(sender, roomVersion, roomServerName, roomIdentifier);

			if (stateKey !== null) {
				const stored = Event.require(roomIdentifier, eventIdentifier);

				// Out-of-band invites lack the full DAG/auth chain, so running state
				// resolution against stale room state could drop the new invite.
				if (options.skipAuth) Event.setStateEntry(room.room_identifier, stored);
				else Event.applyStateEvent(room, stored);
			}
		});

		if (options.relay && configuration.federation.enabled) FederationOutbox.enqueueRelay({
			roomIdentifier,
			eventIdentifier
		}, [
			options.origin ?? parsedSender.serverName,
			parsedSender.serverName
		]);

		changeNotifier.notify();

		return Event.require(roomIdentifier, eventIdentifier);
	};

	static computeReferenceHash(event: Record<string, unknown>, roomVersion?: string): string {
		return Event.referenceHash(event, roomVersion);
	};

	static sign(event: Record<string, unknown>, serverName: string, roomVersion?: string): Record<string, Record<string, string>> {
		return Signing.signPrecomputed(Event.signableEvent(event, roomVersion), event, serverName);
	};

	static verifySignature(serverName: string, keyIdentifier: string, publicKey: string, event: Record<string, unknown>, roomVersion?: string): boolean {
		return Signing.verifyPrecomputed(serverName, keyIdentifier, publicKey, Event.signableEvent(event, roomVersion), event);
	};

	static isSupportedRoomVersion(roomVersion: string): boolean {
		return Object.hasOwn(configuration.room.availableVersions, roomVersion);
	};

	static computeCreateEventReferenceHash(sender: string, content: Record<string, unknown>, originServerTs: number): string {
		const event: Record<string, unknown> = {
			sender,
			type: "m.room.create",
			content,
			origin_server_ts: originServerTs,
			depth: 1,
			prev_events: [],
			auth_events: [],
			state_key: "",
			signatures: {}
		};

		event.hashes = {
			sha256: Event.contentHash(event)
		};

		return Event.referenceHash(event, "12");
	};

	static roomVersionOf(roomIdentifier: string): string {
		const cached = Event.roomVersionCache.get(roomIdentifier);

		if (cached !== undefined) return cached;

		const row = database.connection.prepare("SELECT room_version FROM rooms WHERE room_identifier = ?").get(roomIdentifier) as unknown as { room_version: string } | undefined;
		const version = row?.room_version ?? configuration.room.defaultVersion;

		if (row) Event.roomVersionCache.set(roomIdentifier, version);

		return version;
	};

	static computeContentHash(event: Record<string, unknown>): string {
		return Event.contentHash(event);
	};

	static verifyContentHash(event: Record<string, unknown>): boolean {
		const hashes = Event.optionalJsonObject(event.hashes);
		const expected = hashes.sha256;

		if (typeof expected !== "string") return false;

		return Event.contentHash(event) === expected;
	};

	static listRedactedEventIdentifiers(roomIdentifier: string): Set<string> {
		const rows = database.connection.prepare(`
			SELECT redacts
			FROM events
			WHERE room_identifier = ? AND redacts IS NOT NULL
		`).all(roomIdentifier) as unknown as RedactedContentRow[];

		return new Set(rows.map((row) => row.redacts));
	};

	static messages(roomIdentifier: string, options: EventMessageOptions): Record<string, unknown> {
		const from = options.from ?? (options.direction === "b" ? stream.current() + 1 : 0);
		const conditions = ["room_identifier = ?"];
		const parameters: Array<string | number> = [roomIdentifier];

		if (options.direction === "b") {
			conditions.push("stream_ordering < ?");
			parameters.push(from);

			if (options.to !== undefined) {
				conditions.push("stream_ordering > ?");
				parameters.push(options.to);
			}
		} else {
			conditions.push("stream_ordering > ?");
			parameters.push(from);

			if (options.to !== undefined) {
				conditions.push("stream_ordering < ?");
				parameters.push(options.to);
			}
		}

		if (options.types !== undefined && options.types.length > 0) {
			conditions.push(`type IN (${options.types.map(() => "?").join(", ")})`);
			parameters.push(...options.types);
		}

		if (options.notTypes !== undefined && options.notTypes.length > 0) {
			conditions.push(`type NOT IN (${options.notTypes.map(() => "?").join(", ")})`);
			parameters.push(...options.notTypes);
		}

		if (options.containsUrl !== undefined) {
			conditions.push(options.containsUrl ? `json_extract(content, '$.url') IS NOT NULL` : `json_extract(content, '$.url') IS NULL`);
		}

		const rows = database.connection.prepare(`
			SELECT event_identifier, room_identifier, sender, type, state_key, origin, origin_server_ts, content,
				prev_events, auth_events, depth, stream_ordering, redacts, unsigned, hashes, signatures
			FROM events
			WHERE ${conditions.join(" AND ")}
			ORDER BY stream_ordering ${options.direction === "b" ? "DESC" : "ASC"}
			LIMIT ?
		`).all(...parameters, options.limit) as unknown as EventRow[];

		const redactedEventIdentifiers = Event.listRedactedEventIdentifiers(roomIdentifier);
		const lastRow = rows[rows.length - 1];

		return {
			start: String(from),
			end: lastRow ? String(lastRow.stream_ordering) : String(from),
			chunk: rows.map((row) => Event.fromRow(row).toClientEvent({
				includeRoomIdentifier: true,
				redactedEventIdentifiers
			})),
			state: []
		};
	};

	static context(roomIdentifier: string, eventIdentifier: string, options: EventContextOptions): Record<string, unknown> {
		const event = Event.require(roomIdentifier, eventIdentifier);
		const redactedEventIdentifiers = Event.listRedactedEventIdentifiers(roomIdentifier);

		const beforeRows = database.connection.prepare(`
			SELECT event_identifier, room_identifier, sender, type, state_key, origin, origin_server_ts, content,
				prev_events, auth_events, depth, stream_ordering, redacts, unsigned, hashes, signatures
			FROM events
			WHERE room_identifier = ? AND stream_ordering < ?
			ORDER BY stream_ordering DESC
			LIMIT ?
		`).all(roomIdentifier, event.streamOrdering, options.limit) as unknown as EventRow[];

		const afterRows = database.connection.prepare(`
			SELECT event_identifier, room_identifier, sender, type, state_key, origin, origin_server_ts, content,
				prev_events, auth_events, depth, stream_ordering, redacts, unsigned, hashes, signatures
			FROM events
			WHERE room_identifier = ? AND stream_ordering > ?
			ORDER BY stream_ordering ASC
			LIMIT ?
		`).all(roomIdentifier, event.streamOrdering, options.limit) as unknown as EventRow[];

		const oldestBeforeRow = beforeRows[beforeRows.length - 1];
		const newestAfterRow = afterRows[afterRows.length - 1];

		return {
			start: String(oldestBeforeRow?.stream_ordering ?? event.streamOrdering),
			end: String(newestAfterRow ? newestAfterRow.stream_ordering + 1 : event.streamOrdering + 1),
			events_before: beforeRows.reverse().map((row) => Event.fromRow(row).toClientEvent({
				includeRoomIdentifier: true,
				redactedEventIdentifiers
			})),
			event: event.toClientEvent({
				includeRoomIdentifier: true,
				redactedEventIdentifiers
			}),
			events_after: afterRows.map((row) => Event.fromRow(row).toClientEvent({
				includeRoomIdentifier: true,
				redactedEventIdentifiers
			})),
			state: []
		};
	};

	static relations(roomIdentifier: string, eventIdentifier: string, options: EventRelationOptions): Record<string, unknown> {
		Event.require(roomIdentifier, eventIdentifier);

		const from = options.from ?? (options.direction === "b" ? stream.current() + 1 : 0);
		const conditions = [
			"room_identifier = ?",
			`json_extract(content, '$."m.relates_to".event_id') = ?`
		];
		const parameters: Array<string | number> = [roomIdentifier, eventIdentifier];

		if (options.relationType !== undefined) {
			conditions.push(`json_extract(content, '$."m.relates_to".rel_type') = ?`);
			parameters.push(options.relationType);
		}

		if (options.eventType !== undefined) {
			conditions.push("type = ?");
			parameters.push(options.eventType);
		}

		if (options.direction === "b") {
			conditions.push("stream_ordering < ?");
			parameters.push(from);

			if (options.to !== undefined) {
				conditions.push("stream_ordering > ?");
				parameters.push(options.to);
			}
		} else {
			conditions.push("stream_ordering > ?");
			parameters.push(from);

			if (options.to !== undefined) {
				conditions.push("stream_ordering < ?");
				parameters.push(options.to);
			}
		}

		const rows = database.connection.prepare(`
			SELECT event_identifier, room_identifier, sender, type, state_key, origin, origin_server_ts, content,
				prev_events, auth_events, depth, stream_ordering, redacts, unsigned, hashes, signatures
			FROM events
			WHERE ${conditions.join(" AND ")}
			ORDER BY stream_ordering ${options.direction === "b" ? "DESC" : "ASC"}
			LIMIT ?
		`).all(...parameters, options.limit) as unknown as EventRow[];

		const redactedEventIdentifiers = Event.listRedactedEventIdentifiers(roomIdentifier);
		const lastRow = rows[rows.length - 1];

		return {
			chunk: rows.map((row) => Event.fromRow(row).toClientEvent({
				includeRoomIdentifier: true,
				redactedEventIdentifiers
			})),
			next_batch: String(lastRow?.stream_ordering ?? from),
			prev_batch: String(from)
		};
	};

	static getPowerLevels(state: Map<string, Event>, creator: string): PowerLevels {
		const event = state.get(Event.stateIdentifier("m.room.power_levels", ""));

		if (!event) return {
			ban: configuration.room.powerLevels.ban,
			events: {},
			eventsDefault: configuration.room.powerLevels.eventsDefault,
			invite: configuration.room.powerLevels.invite,
			kick: configuration.room.powerLevels.kick,
			redact: configuration.room.powerLevels.redact,
			stateDefault: configuration.room.powerLevels.stateDefault,
			users: {
				[creator]: 100
			},
			usersDefault: configuration.room.powerLevels.usersDefault
		};

		const content = event.content;

		return {
			ban: Event.readPowerLevel(content.ban, configuration.room.powerLevels.ban),
			events: Event.readPowerLevelMap(content.events),
			eventsDefault: Event.readPowerLevel(content.events_default, configuration.room.powerLevels.eventsDefault),
			invite: Event.readPowerLevel(content.invite, configuration.room.powerLevels.invite),
			kick: Event.readPowerLevel(content.kick, configuration.room.powerLevels.kick),
			redact: Event.readPowerLevel(content.redact, configuration.room.powerLevels.redact),
			stateDefault: Event.readPowerLevel(content.state_default, configuration.room.powerLevels.stateDefault),
			users: Event.readPowerLevelMap(content.users),
			usersDefault: Event.readPowerLevel(content.users_default, configuration.room.powerLevels.usersDefault)
		};
	};

	static powerLevelOf(powerLevels: PowerLevels, userIdentifier: string): number {
		return powerLevels.users[userIdentifier] ?? powerLevels.usersDefault;
	};

	static isCreator(createEvent: Event, userIdentifier: string, roomVersion: string): boolean {
		if (createEvent.sender === userIdentifier) return true;
		if (roomVersion !== "12") return false;

		const additionalCreators = createEvent.content.additional_creators;

		return Array.isArray(additionalCreators) && additionalCreators.includes(userIdentifier);
	};

	static effectivePowerLevel(powerLevels: PowerLevels, createEvent: Event, userIdentifier: string, roomVersion: string): number {
		if (roomVersion === "12" && Event.isCreator(createEvent, userIdentifier, roomVersion)) return Number.MAX_SAFE_INTEGER;

		return Event.powerLevelOf(powerLevels, userIdentifier);
	};

	static membershipOf(event: Event | undefined): string | undefined {
		const membership = event?.content.membership;

		return typeof membership === "string" ? membership : undefined;
	};

	static isStateEventType(type: string): boolean {
		return stateEventTypes.has(type);
	};

	static validateEventType(value: unknown): string {
		if (typeof value !== "string" || !eventTypePattern.test(value) || value.length > configuration.event.maximumTypeLength) throw new ErrorResponse("Invalid event type.", {
			errcode: ErrorCode.InvalidParameter
		});

		return value;
	};

	static validateStateKey(value: unknown): string {
		if (typeof value !== "string") throw new ErrorResponse("Invalid state key.", {
			errcode: ErrorCode.InvalidParameter
		});

		if (value.length > configuration.event.maximumStateKeyLength || value.includes(stateSeparator)) throw new ErrorResponse("Invalid state key.", {
			errcode: ErrorCode.InvalidParameter
		});

		return value;
	};

	static validateTransactionIdentifier(value: unknown): string {
		if (typeof value !== "string" || !transactionIdentifierPattern.test(value) || value.length > configuration.event.maximumTransactionIdentifierLength) throw new ErrorResponse("Invalid transaction identifier.", {
			errcode: ErrorCode.InvalidParameter
		});

		return value;
	};

	static validateReason(value: unknown): string | undefined {
		if (value === undefined || value === null) return undefined;

		if (typeof value !== "string" || value.length > configuration.event.maximumReasonLength) throw new ErrorResponse("Invalid reason.", {
			errcode: ErrorCode.InvalidParameter
		});

		return value;
	};

	toClientEvent(options: EventClientOptions = {}): Record<string, unknown> {
		const redacted = options.redactedEventIdentifiers?.has(this.eventIdentifier) ?? false;
		const roomVersion = redacted ? Event.roomVersionOf(this.roomIdentifier) : undefined;

		const event: Record<string, unknown> = {
			event_id: this.eventIdentifier,
			type: this.type,
			sender: this.sender,
			content: redacted ? Event.redactContent(this.type, this.content, roomVersion) : this.content,
			origin_server_ts: this.originServerTs,
			unsigned: redacted ? {} : this.unsigned
		};

		if (options.includeRoomIdentifier) event.room_id = this.roomIdentifier;
		if (this.stateKey !== null) event.state_key = this.stateKey;
		if (this.redacts !== null && typeof this.content.redacts !== "string") event.redacts = this.redacts;

		return event;
	};

	toFederationEvent(options: { includeEventIdentifier?: boolean } = {}): Record<string, unknown> {
		// Only room-version-12 create events omit room_id; other PDUs still carry it.
		const omitRoomIdentifier = Event.roomVersionOf(this.roomIdentifier) === "12" && this.type === "m.room.create";
		const event: Record<string, unknown> = {
			type: this.type,
			sender: this.sender,
			content: this.content,
			origin_server_ts: this.originServerTs,
			depth: this.depth,
			prev_events: this.prevEvents,
			auth_events: this.authEvents,
			hashes: this.hashes,
			signatures: this.signatures,
			unsigned: this.unsigned
		};

		if (!omitRoomIdentifier) event.room_id = this.roomIdentifier;
		if (this.origin !== null) event.origin = this.origin;
		if (options.includeEventIdentifier) event.event_id = this.eventIdentifier;
		if (this.stateKey !== null) event.state_key = this.stateKey;
		if (this.redacts !== null && typeof this.content.redacts !== "string") event.redacts = this.redacts;

		return event;
	};

	toStrippedState(): Record<string, unknown> {
		const event: Record<string, unknown> = {
			type: this.type,
			content: this.content,
			sender: this.sender,
			origin_server_ts: this.originServerTs
		};

		if (this.stateKey !== null) event.state_key = this.stateKey;

		return event;
	};

	private static updateMembership(roomIdentifier: string, userIdentifier: string, content: Record<string, unknown>, eventIdentifier: string): void {
		const membership = typeof content.membership === "string" ? content.membership : "leave";
		const displayName = typeof content.displayname === "string" ? content.displayname : null;
		const avatarUrl = typeof content.avatar_url === "string" ? content.avatar_url : null;

		database.connection.prepare(`
			INSERT INTO room_members (room_identifier, user_identifier, membership, event_identifier, display_name, avatar_url)
			VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (room_identifier, user_identifier) DO UPDATE SET
				membership = excluded.membership,
				event_identifier = excluded.event_identifier,
				display_name = excluded.display_name,
				avatar_url = excluded.avatar_url
		`).run(roomIdentifier, userIdentifier, membership, eventIdentifier, displayName, avatarUrl);

		if (membership !== "leave") database.connection.prepare(`
			DELETE FROM forgotten_rooms
			WHERE user_identifier = ? AND room_identifier = ?
		`).run(userIdentifier, roomIdentifier);
	};

	private static buildAuthEvents(state: Map<string, Event>, options: EventCreateOptions, roomVersion: string): string[] {
		if (options.type === "m.room.create") return [];

		const identifiers = new Set<string>();

		const add = (type: string, stateKey: string): void => {
			const event = state.get(Event.stateIdentifier(type, stateKey));

			if (event) identifiers.add(event.eventIdentifier);
		};

		if (roomVersion !== "12") add("m.room.create", "");
		add("m.room.power_levels", "");
		add("m.room.member", options.sender);

		if (options.type === "m.room.member" && options.stateKey !== undefined && options.stateKey !== null) {
			add("m.room.member", options.stateKey);
			add("m.room.join_rules", "");
		}

		return [...identifiers];
	};

	private static buildUnsigned(state: Map<string, Event>, options: EventCreateOptions, stateKey: string | null): Record<string, unknown> {
		const unsigned: Record<string, unknown> = {};

		if (stateKey === null) return unsigned;

		const previous = state.get(Event.stateIdentifier(options.type, stateKey));

		if (!previous) return unsigned;

		unsigned.replaces_state = previous.eventIdentifier;

		if (options.type === "m.room.member") unsigned.prev_content = previous.content;

		return unsigned;
	};

	private static contentHash(event: Record<string, unknown>): string {
		const hashable: Record<string, unknown> = {
			...event
		};

		delete hashable.unsigned;
		delete hashable.signatures;
		delete hashable.hashes;
		delete hashable.event_id;

		return createHash("sha256").update(canonicalJson(hashable), "utf8").digest("base64").replace(/=+$/, "");
	};

	private static resolveRoomVersion(event: Record<string, unknown>, explicitRoomVersion?: string): string {
		if (explicitRoomVersion !== undefined) return explicitRoomVersion;

		if (event.type === "m.room.create" && typeof event.content === "object" && event.content !== null && !Array.isArray(event.content)) {
			const declared = (event.content as Record<string, unknown>).room_version;

			if (typeof declared === "string") return declared;

			return "1";
		}

		if (typeof event.room_id === "string") return Event.roomVersionOf(event.room_id);

		return configuration.room.defaultVersion;
	};

	private static signableEvent(event: Record<string, unknown>, roomVersion?: string): Record<string, unknown> {
		const resolvedVersion = Event.resolveRoomVersion(event, roomVersion);
		const redacted = Event.redactEvent(event, resolvedVersion);

		delete redacted.signatures;
		delete redacted.unsigned;
		delete redacted.age_ts;
		delete redacted.event_id;

		return redacted;
	};

	private static referenceHash(event: Record<string, unknown>, roomVersion?: string): string {
		const signable = Event.signableEvent(event, roomVersion);

		return `$${createHash("sha256").update(canonicalJson(signable), "utf8").digest("base64url")}`;
	};

	private static redactEvent(event: Record<string, unknown>, roomVersion: string = configuration.room.defaultVersion): Record<string, unknown> {
		const redacted: Record<string, unknown> = {};
		const topLevelKeys = roomVersion === "11" || roomVersion === "12" ? allowedTopLevelKeysV11 : allowedTopLevelKeys;

		for (const key of topLevelKeys) {
			if (key in event) redacted[key] = event[key];
		}

		const type = typeof event.type === "string" ? event.type : "";

		redacted.content = Event.redactContent(type, event.content, roomVersion);

		return redacted;
	};

	private static redactContent(type: string, content: unknown, roomVersion: string = configuration.room.defaultVersion): Record<string, unknown> {
		if (typeof content !== "object" || content === null || Array.isArray(content)) return {};

		const record = content as Record<string, unknown>;
		const redacted: Record<string, unknown> = {};

		const copyKeys = (keys: readonly string[]): Record<string, unknown> => {
			for (const key of keys) {
				if (key in record) redacted[key] = record[key];
			}

			return redacted;
		};

		if (roomVersion === "11" || roomVersion === "12") {
			switch (type) {
				case "m.room.create":
					return { ...record };

				case "m.room.member": {
					copyKeys(["membership", "join_authorised_via_users_server"]);

					const invite = record.third_party_invite;

					if (typeof invite === "object" && invite !== null && !Array.isArray(invite) && "signed" in invite) {
						redacted.third_party_invite = {
							signed: (invite as Record<string, unknown>).signed
						};
					}

					return redacted;
				}

				case "m.room.join_rules":
					return copyKeys(["join_rule", "allow"]);

				case "m.room.power_levels":
					return copyKeys([...powerLevelRedactionKeys, "notifications"]);

				case "m.room.history_visibility":
					return copyKeys(["history_visibility"]);

				case "m.room.redaction":
					return copyKeys(["redacts"]);

				default:
					return redacted;
			}
		}

		// Room versions 6-10 redaction rules.
		switch (type) {
			case "m.room.create":
				return copyKeys(["creator"]);

			case "m.room.member":
				return copyKeys(
					roomVersion === "6" || roomVersion === "7"
						? ["membership", "third_party_invite"]
						: ["membership", "join_authorised_via_users_server", "third_party_invite"]
				);

			case "m.room.join_rules":
				return copyKeys(roomVersion === "6" || roomVersion === "7" ? ["join_rule"] : ["join_rule", "allow"]);

			case "m.room.power_levels":
				return copyKeys(powerLevelRedactionKeys);

			case "m.room.history_visibility":
				return copyKeys(["history_visibility"]);

			default:
				return redacted;
		}
	};

	private static buildAuthStateFromIdentifiers(roomIdentifier: string, authEventIdentifiers: readonly string[], roomVersion?: string): Map<string, Event> {
		const state = new Map<string, Event>();

		for (const identifier of authEventIdentifiers) {
			const event = Event.find(roomIdentifier, identifier);

			if (!event) throw new ErrorResponse("The event references missing auth events.", {
				errcode: ErrorCode.NotFound
			});

			if (event.stateKey === null) throw new ErrorResponse("The event references a non-state auth event.", {
				errcode: ErrorCode.Forbidden
			});

			const key = Event.stateIdentifier(event.type, event.stateKey);

			if (state.has(key)) throw new ErrorResponse("The event references duplicate auth event types.", {
				errcode: ErrorCode.Forbidden
			});

			state.set(key, event);
		}

		const createKey = Event.stateIdentifier("m.room.create", "");

		if (!state.has(createKey) && roomVersion === "12") {
			const createRow = database.connection.prepare(`
				SELECT e.event_identifier, e.room_identifier, e.sender, e.type, e.state_key, e.origin, e.origin_server_ts,
					e.content, e.prev_events, e.auth_events, e.depth, e.stream_ordering, e.redacts, e.unsigned,
					e.hashes, e.signatures
				FROM room_state s
				JOIN events e ON e.event_identifier = s.event_identifier
				WHERE s.room_identifier = ? AND s.type = 'm.room.create' AND s.state_key = ''
			`).get(roomIdentifier) as unknown as EventRow | undefined;

			if (createRow) state.set(createKey, Event.fromRow(createRow));
		}

		if (!state.has(createKey)) throw new ErrorResponse("The event does not reference the room create event.", {
			errcode: ErrorCode.Forbidden
		});

		return state;
	};

	private static applyStateEvent(room: RoomRow, incoming: Event): void {
		if (incoming.stateKey === null) return;

		const existingRow = database.connection.prepare(`
			SELECT e.event_identifier, e.room_identifier, e.sender, e.type, e.state_key, e.origin, e.origin_server_ts,
				e.content, e.prev_events, e.auth_events, e.depth, e.stream_ordering, e.redacts, e.unsigned,
				e.hashes, e.signatures
			FROM room_state s
			JOIN events e ON e.event_identifier = s.event_identifier
			WHERE s.room_identifier = ? AND s.type = ? AND s.state_key = ?
		`).get(room.room_identifier, incoming.type, incoming.stateKey) as unknown as EventRow | undefined;

		if (!existingRow) {
			Event.setStateEntry(room.room_identifier, incoming);
			return;
		}

		const current = Event.fromRow(existingRow);

		if (current.eventIdentifier === incoming.eventIdentifier) return;

		if (Event.isAncestor(room.room_identifier, current.eventIdentifier, incoming.eventIdentifier)) {
			Event.setStateEntry(room.room_identifier, incoming);
			return;
		}

		if (Event.isAncestor(room.room_identifier, incoming.eventIdentifier, current.eventIdentifier)) return;

		const currentState = Event.state(room.room_identifier);
		const incomingState = Event.buildBranchState(room.room_identifier, currentState, incoming);
		const resolved = StateResolution.resolve([currentState, incomingState], {
			creator: room.creator,
			stateKey: (type, key) => Event.stateIdentifier(type, key),
			findEvent: (identifier) => Event.find(room.room_identifier, identifier),
			powerLevelOf: (powerLevelsEvent, creator, userIdentifier) => {
				const state = new Map<string, Event>();

				if (powerLevelsEvent) state.set(Event.stateIdentifier("m.room.power_levels", ""), powerLevelsEvent);

				return Event.powerLevelOf(Event.getPowerLevels(state, creator), userIdentifier);
			},
			isAuthorized: (event, state) => {
				try {
					Event.checkAuth({
						room,
						sender: event.sender,
						type: event.type,
						stateKey: event.stateKey,
						content: event.content,
						redacts: event.redacts,
						prevEvents: event.prevEvents
					}, state, {
						allowMissingRedactionTarget: true
					});

					return true;
				} catch {
					return false;
				}
			}
		});

		for (const [key, previous] of currentState) {
			if (!resolved.has(key) && previous.stateKey !== null) {
				database.connection.prepare(`
					DELETE FROM room_state
					WHERE room_identifier = ? AND type = ? AND state_key = ?
				`).run(room.room_identifier, previous.type, previous.stateKey);

				if (previous.type === "m.room.member") database.connection.prepare(`
					DELETE FROM room_members
					WHERE room_identifier = ? AND user_identifier = ?
				`).run(room.room_identifier, previous.stateKey);
			}
		}

		for (const [key, event] of resolved) {
			if (currentState.get(key)?.eventIdentifier === event.eventIdentifier) continue;

			Event.setStateEntry(room.room_identifier, event);
		}
	};

	private static setStateEntry(roomIdentifier: string, event: Event): void {
		if (event.stateKey === null) return;

		database.connection.prepare(`
			INSERT INTO room_state (room_identifier, type, state_key, event_identifier)
			VALUES (?, ?, ?, ?)
			ON CONFLICT (room_identifier, type, state_key) DO UPDATE SET
				event_identifier = excluded.event_identifier
		`).run(roomIdentifier, event.type, event.stateKey, event.eventIdentifier);

		if (event.type === "m.room.member") Event.updateMembership(roomIdentifier, event.stateKey, event.content, event.eventIdentifier);
	};

	private static isAncestor(roomIdentifier: string, ancestorIdentifier: string, descendantIdentifier: string): boolean {
		if (ancestorIdentifier === descendantIdentifier) return true;

		const ancestor = Event.find(roomIdentifier, ancestorIdentifier);
		const descendant = Event.find(roomIdentifier, descendantIdentifier);

		if (!ancestor || !descendant || descendant.depth <= ancestor.depth) return false;

		const visited = new Set<string>([descendantIdentifier]);
		const queue = [...descendant.prevEvents];
		const maximumSteps = 2_000;
		let steps = 0;

		while (queue.length > 0 && steps < maximumSteps) {
			const identifier = queue.shift();

			if (identifier === undefined || visited.has(identifier)) continue;

			if (identifier === ancestorIdentifier) return true;

			visited.add(identifier);
			steps++;

			const candidate = Event.find(roomIdentifier, identifier);

			if (!candidate || candidate.depth <= ancestor.depth) continue;

			queue.push(...candidate.prevEvents);
		}

		return false;
	};

	private static buildBranchState(roomIdentifier: string, baseState: Map<string, Event>, incoming: Event): Map<string, Event> {
		const branchState = new Map<string, Event>(baseState);

		for (const authIdentifier of incoming.authEvents) {
			const authEvent = Event.find(roomIdentifier, authIdentifier);

			if (!authEvent || authEvent.stateKey === null) continue;

			const key = Event.stateIdentifier(authEvent.type, authEvent.stateKey);
			const existing = branchState.get(key);

			if (!existing || !Event.isAncestor(roomIdentifier, authEvent.eventIdentifier, existing.eventIdentifier)) branchState.set(key, authEvent);
		}

		if (incoming.stateKey !== null) branchState.set(Event.stateIdentifier(incoming.type, incoming.stateKey), incoming);

		return branchState;
	};

	private static checkAuth(input: EventAuthInput, state: Map<string, Event>, options: { allowMissingRedactionTarget?: boolean } = {}): void {
		const createEvent = state.get(Event.stateIdentifier("m.room.create", ""));

		if (input.type === "m.room.create") {
			if (createEvent) throw new ErrorResponse("The room already has a create event.", {
				errcode: ErrorCode.Forbidden
			});

			if (input.stateKey !== "") throw new ErrorResponse("The create event must use an empty state key.", {
				errcode: ErrorCode.Forbidden
			});

			if (input.prevEvents.length > 0) throw new ErrorResponse("The create event cannot have previous events.", {
				errcode: ErrorCode.Forbidden
			});

			if (input.content.creator !== undefined && input.content.creator !== input.sender) throw new ErrorResponse("The create event creator must match the sender.", {
				errcode: ErrorCode.Forbidden
			});

			if (input.content.room_version !== undefined && (typeof input.content.room_version !== "string" || !Event.isSupportedRoomVersion(input.content.room_version))) throw new ErrorResponse("Unsupported room version.", {
				errcode: ErrorCode.Forbidden
			});

			if (input.room.room_version === "12" && input.content.additional_creators !== undefined) {
				const additionalCreators = input.content.additional_creators;

				if (!Array.isArray(additionalCreators) || additionalCreators.some((creator) => typeof creator !== "string" || !Identifiers.parseUserIdentifier(creator))) throw new ErrorResponse("Invalid additional_creators.", {
					errcode: ErrorCode.Forbidden
				});
			}

			return;
		}

		if (!createEvent) throw new ErrorResponse("The room has no create event.", {
			errcode: ErrorCode.Forbidden
		});

		const senderMembershipEvent = state.get(Event.stateIdentifier("m.room.member", input.sender));
		const senderMembership = Event.membershipOf(senderMembershipEvent);
		const powerLevels = Event.getPowerLevels(state, input.room.creator);
		const senderPowerLevel = Event.effectivePowerLevel(powerLevels, createEvent, input.sender, input.room.room_version);

		if (input.type === "m.room.member") {
			Event.checkMembershipAuth(input, state, createEvent, senderMembership, senderPowerLevel, powerLevels);
			return;
		}

		if (input.type === "m.room.third_party_invite") throw new ErrorResponse("Third-party invites are not supported.", {
			errcode: ErrorCode.Forbidden
		});

		if (input.type === "m.room.power_levels") {
			if (senderMembership !== "join") throw new ErrorResponse("The sender is not joined to the room.", {
				errcode: ErrorCode.Forbidden
			});

			const requiredPowerLevel = powerLevels.events["m.room.power_levels"] ?? powerLevels.stateDefault;

			if (senderPowerLevel < requiredPowerLevel) throw new ErrorResponse("The sender lacks the power level required to change power levels.", {
				errcode: ErrorCode.Forbidden
			});

			if (input.room.room_version === "12" && typeof input.content.users === "object" && input.content.users !== null && !Array.isArray(input.content.users)) {
				const users = input.content.users as Record<string, unknown>;
				const additionalCreators = Array.isArray(createEvent.content.additional_creators) ? createEvent.content.additional_creators : [];

				if (Object.hasOwn(users, createEvent.sender) || additionalCreators.some((creator) => typeof creator === "string" && Object.hasOwn(users, creator))) throw new ErrorResponse("Room creators cannot be listed in power levels.", {
					errcode: ErrorCode.Forbidden
				});
			}

			Event.validatePowerLevelsContent(input.content, senderPowerLevel, powerLevels, input.sender);
			return;
		}

		// Room version 12 removes the special redaction auth rules: redactions are authorized like any other event.
		if (input.type === "m.room.redaction" && input.room.room_version !== "12") {
			Event.checkRedactionAuth(input, state, senderMembership, senderPowerLevel, powerLevels, options.allowMissingRedactionTarget);
			return;
		}

		if (input.stateKey !== null) {
			if (senderMembership !== "join") throw new ErrorResponse("The sender is not joined to the room.", {
				errcode: ErrorCode.Forbidden
			});

			Event.validateStateContent(input.type, input.content);

			const requiredPowerLevel = powerLevels.events[input.type] ?? powerLevels.stateDefault;

			if (senderPowerLevel < requiredPowerLevel) throw new ErrorResponse("The sender lacks the power level required to send this state event.", {
				errcode: ErrorCode.Forbidden
			});

			return;
		}

		if (senderMembership !== "join") throw new ErrorResponse("The sender is not joined to the room.", {
			errcode: ErrorCode.Forbidden
		});

		const requiredPowerLevel = powerLevels.events[input.type] ?? powerLevels.eventsDefault;

		if (senderPowerLevel < requiredPowerLevel) throw new ErrorResponse("The sender lacks the power level required to send this event.", {
			errcode: ErrorCode.Forbidden
		});
	};

	private static checkMembershipAuth(
		input: EventAuthInput,
		state: Map<string, Event>,
		createEvent: Event,
		senderMembership: string | undefined,
		senderPowerLevel: number,
		powerLevels: PowerLevels
	): void {
		if (input.stateKey === null || input.stateKey === "") throw new ErrorResponse("The membership event has no target.", {
			errcode: ErrorCode.Forbidden
		});

		const membership = input.content.membership;

		if (membership !== "join" && membership !== "invite" && membership !== "leave" && membership !== "ban") throw new ErrorResponse("Unsupported membership.", {
			errcode: ErrorCode.Forbidden
		});

		const targetMembershipEvent = state.get(Event.stateIdentifier("m.room.member", input.stateKey));
		const targetMembership = Event.membershipOf(targetMembershipEvent);
		const targetPowerLevel = Event.effectivePowerLevel(powerLevels, createEvent, input.stateKey, input.room.room_version);

		if (membership === "join") {
			if (input.sender !== input.stateKey) throw new ErrorResponse("A user can only join for themselves.", {
				errcode: ErrorCode.Forbidden
			});

			if (targetMembership === "ban") throw new ErrorResponse("The user is banned from the room.", {
				errcode: ErrorCode.Forbidden
			});

			if (targetMembership === "join" || targetMembership === "invite") return;

			// Room creators (including v12 additional_creators) may always
			// (re)join without an invite; omitting additional_creators here
			// made state resolution drop their membership permanently.
			if (Event.isCreator(createEvent, input.sender, input.room.room_version) && targetMembership === undefined) return;

			const joinRulesEvent = state.get(Event.stateIdentifier("m.room.join_rules", ""));
			const joinRule = joinRulesEvent?.content.join_rule;

			if (joinRule === "public") return;

			if (joinRule === "restricted") {
				const authorisingUser = input.content.join_authorised_via_users_server;

				if (typeof authorisingUser === "string") {
					const authorisingMembership = Event.membershipOf(state.get(Event.stateIdentifier("m.room.member", authorisingUser)));

					if (authorisingMembership === "join" && Event.powerLevelOf(powerLevels, authorisingUser) >= powerLevels.invite) return;
				}
			}

			throw new ErrorResponse("The room requires an invite.", {
				errcode: ErrorCode.Forbidden
			});
		}

		if (membership === "invite") {
			if (senderMembership !== "join") throw new ErrorResponse("The sender is not joined to the room.", {
				errcode: ErrorCode.Forbidden
			});

			if (targetMembership === "join") throw new ErrorResponse("The user is already joined to the room.", {
				errcode: ErrorCode.Forbidden
			});

			if (targetMembership === "ban") throw new ErrorResponse("The user is banned from the room.", {
				errcode: ErrorCode.Forbidden
			});

			if (senderPowerLevel < powerLevels.invite) throw new ErrorResponse("The sender lacks the power level required to invite users.", {
				errcode: ErrorCode.Forbidden
			});

			if (targetMembership !== undefined && targetPowerLevel >= senderPowerLevel) throw new ErrorResponse("The sender cannot invite a user with an equal or higher power level.", {
				errcode: ErrorCode.Forbidden
			});

			return;
		}

		if (membership === "leave") {
			if (input.sender === input.stateKey) {
				if (targetMembership === "ban") throw new ErrorResponse("A banned user cannot leave the room.", {
					errcode: ErrorCode.Forbidden
				});

				return;
			}

			if (senderMembership !== "join") throw new ErrorResponse("The sender is not joined to the room.", {
				errcode: ErrorCode.Forbidden
			});

			if (targetMembership === "ban") {
				if (senderPowerLevel < powerLevels.ban) throw new ErrorResponse("The sender lacks the power level required to unban users.", {
					errcode: ErrorCode.Forbidden
				});
			} else {
				if (targetMembership !== "join" && targetMembership !== "invite") throw new ErrorResponse("The user is not in the room.", {
					errcode: ErrorCode.Forbidden
				});

				if (senderPowerLevel < powerLevels.kick) throw new ErrorResponse("The sender lacks the power level required to kick users.", {
					errcode: ErrorCode.Forbidden
				});
			}

			if (targetPowerLevel >= senderPowerLevel) throw new ErrorResponse("The sender cannot remove a user with an equal or higher power level.", {
				errcode: ErrorCode.Forbidden
			});

			return;
		}

		if (senderMembership !== "join") throw new ErrorResponse("The sender is not joined to the room.", {
			errcode: ErrorCode.Forbidden
		});

		if (senderPowerLevel < powerLevels.ban) throw new ErrorResponse("The sender lacks the power level required to ban users.", {
			errcode: ErrorCode.Forbidden
		});

		if (targetPowerLevel >= senderPowerLevel) throw new ErrorResponse("The sender cannot ban a user with an equal or higher power level.", {
			errcode: ErrorCode.Forbidden
		});
	};

	private static checkRedactionAuth(
		input: EventAuthInput,
		state: Map<string, Event>,
		senderMembership: string | undefined,
		senderPowerLevel: number,
		powerLevels: PowerLevels,
		allowMissingTarget: boolean = false
	): void {
		if (senderMembership !== "join") throw new ErrorResponse("The sender is not joined to the room.", {
			errcode: ErrorCode.Forbidden
		});

		if (input.redacts === null) throw new ErrorResponse("The redaction has no target event.", {
			errcode: ErrorCode.BadJson
		});

		const targetEvent = Event.find(input.room.room_identifier, input.redacts);

		if (!targetEvent) {
			if (!allowMissingTarget) throw new ErrorResponse("The redacted event was not found.", {
				errcode: ErrorCode.NotFound
			});

			const requiredPowerLevel = powerLevels.events["m.room.redaction"] ?? powerLevels.redact;

			if (senderPowerLevel < requiredPowerLevel) throw new ErrorResponse("The sender lacks the power level required to redact this event.", {
				errcode: ErrorCode.Forbidden
			});

			return;
		}

		if (targetEvent.sender === input.sender) return;

		const requiredPowerLevel = powerLevels.events["m.room.redaction"] ?? powerLevels.redact;

		if (senderPowerLevel < requiredPowerLevel) throw new ErrorResponse("The sender lacks the power level required to redact this event.", {
			errcode: ErrorCode.Forbidden
		});
	};

	static validatePowerLevelsShape(content: Record<string, unknown>, maximum: number = 100): void {
		const scalarKeys = ["ban", "events_default", "invite", "kick", "redact", "state_default", "users_default"];

		for (const key of scalarKeys) {
			if (content[key] === undefined) continue;

			const value = Event.readPowerLevelValue(content[key], key);

			if (value > maximum) throw new ErrorResponse(`The ${key} power level is too high.`, {
				errcode: ErrorCode.BadJson
			});
		}

		for (const [mapName, keyName] of [["users", "user"], ["events", "event type"]] as const) {
			const map = content[mapName];

			if (map === undefined) continue;

			if (typeof map !== "object" || map === null || Array.isArray(map)) throw new ErrorResponse(`The ${mapName} power level map is invalid.`, {
				errcode: ErrorCode.BadJson
			});

			for (const [name, rawValue] of Object.entries(map as Record<string, unknown>)) {
				const value = Event.readPowerLevelValue(rawValue, `${mapName}.${name}`);

				if (value > maximum) throw new ErrorResponse(`The ${name} ${keyName} power level is too high.`, {
					errcode: ErrorCode.BadJson
				});
			}
		}
	};

	private static validatePowerLevelsContent(content: Record<string, unknown>, senderPowerLevel: number, current: PowerLevels, sender: string): void {
		const scalarKeys: Array<[string, number]> = [
			["ban", current.ban],
			["events_default", current.eventsDefault],
			["invite", current.invite],
			["kick", current.kick],
			["redact", current.redact],
			["state_default", current.stateDefault],
			["users_default", current.usersDefault]
		];

		for (const [key] of scalarKeys) {
			if (content[key] === undefined) continue;

			const value = Event.readPowerLevelValue(content[key], key);

			if (value > senderPowerLevel) throw new ErrorResponse("The sender cannot set a power level above their own.", {
				errcode: ErrorCode.Forbidden
			});
		}

		const users = content.users;

		if (users !== undefined) {
			if (typeof users !== "object" || users === null || Array.isArray(users)) throw new ErrorResponse("The users power level map is invalid.", {
				errcode: ErrorCode.BadJson
			});

			for (const [userIdentifier, rawValue] of Object.entries(users as Record<string, unknown>)) {
				const value = Event.readPowerLevelValue(rawValue, `users.${userIdentifier}`);
				const existingValue = current.users[userIdentifier] ?? current.usersDefault;

				if (value > senderPowerLevel) throw new ErrorResponse("The sender cannot set a power level above their own.", {
					errcode: ErrorCode.Forbidden
				});

				if (userIdentifier !== sender && existingValue >= senderPowerLevel && value !== existingValue) throw new ErrorResponse("The sender cannot change a user with an equal or higher power level.", {
					errcode: ErrorCode.Forbidden
				});
			}
		}

		const events = content.events;

		if (events !== undefined) {
			if (typeof events !== "object" || events === null || Array.isArray(events)) throw new ErrorResponse("The events power level map is invalid.", {
				errcode: ErrorCode.BadJson
			});

			for (const [eventType, rawValue] of Object.entries(events as Record<string, unknown>)) {
				const value = Event.readPowerLevelValue(rawValue, `events.${eventType}`);

				if (value > senderPowerLevel) throw new ErrorResponse("The sender cannot set a power level above their own.", {
					errcode: ErrorCode.Forbidden
				});
			}
		}
	};

	private static validateStateContent(type: string, content: Record<string, unknown>): void {
		switch (type) {
			case "m.room.join_rules": {
				const joinRule = content.join_rule;

				if (joinRule !== "invite" && joinRule !== "public" && joinRule !== "knock" && joinRule !== "restricted" && joinRule !== "knock_restricted") throw new ErrorResponse("Invalid join rule.", {
					errcode: ErrorCode.InvalidParameter
				});

				return;
			}

			case "m.room.history_visibility": {
				const historyVisibility = content.history_visibility;

				if (historyVisibility !== "invited" && historyVisibility !== "joined" && historyVisibility !== "shared" && historyVisibility !== "world_readable") throw new ErrorResponse("Invalid history visibility.", {
					errcode: ErrorCode.InvalidParameter
				});

				return;
			}

			case "m.room.guest_access": {
				const guestAccess = content.guest_access;

				if (guestAccess !== "can_join" && guestAccess !== "forbidden") throw new ErrorResponse("Invalid guest access.", {
					errcode: ErrorCode.InvalidParameter
				});

				return;
			}

			default:
				return;
		}
	};

	private static readPowerLevel(value: unknown, fallback: number): number {
		if (value === undefined) return fallback;

		return Event.readPowerLevelValue(value, "power level");
	};

	private static readPowerLevelValue(value: unknown, name: string): number {
		if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new ErrorResponse(`Invalid ${name}.`, {
			errcode: ErrorCode.BadJson
		});

		return value;
	};

	private static readPowerLevelMap(value: unknown): Record<string, number> {
		if (typeof value !== "object" || value === null || Array.isArray(value)) return {};

		const map: Record<string, number> = {};

		for (const [key, rawValue] of Object.entries(value as Record<string, unknown>)) {
			if (typeof rawValue !== "number" || !Number.isSafeInteger(rawValue)) continue;

			map[key] = rawValue;
		}

		return map;
	};

	private static readEventIdentifiers(value: unknown, name: string): string[] {
		if (!Array.isArray(value)) throw new ErrorResponse(`The ${name} field must be an array.`, {
			errcode: ErrorCode.BadJson
		});

		return value.map((item) => {
			if (typeof item !== "string" || item.length === 0) throw new ErrorResponse(`The ${name} field must only contain identifiers.`, {
				errcode: ErrorCode.BadJson
			});

			return item;
		});
	};

	private static requireJsonObject(value: unknown, name: string): Record<string, unknown> {
		if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ErrorResponse(`The ${name} field must be a JSON object.`, {
			errcode: ErrorCode.BadJson
		});

		return value as Record<string, unknown>;
	};

	private static optionalJsonObject(value: unknown): Record<string, unknown> {
		return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
	};

	private static requireSafeInteger(value: unknown, name: string): number {
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new ErrorResponse(`The ${name} field must be a non-negative integer.`, {
			errcode: ErrorCode.BadJson
		});

		return value;
	};

	private static requireString(value: unknown, name: string): string {
		if (typeof value !== "string") throw new ErrorResponse(`The ${name} field must be a string.`, {
			errcode: ErrorCode.BadJson
		});

		return value;
	};

	private static parseStringArray(value: string): string[] {
		const parsed: unknown = JSON.parse(value);

		if (!Array.isArray(parsed)) return [];

		return parsed.filter((item): item is string => typeof item === "string");
	};
};