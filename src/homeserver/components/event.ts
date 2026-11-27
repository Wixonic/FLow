import { createHash } from "node:crypto";

import { canonicalJson } from "../../shared/canonical-json.ts";
import { ErrorCode } from "../../shared/error.ts";

import { configuration } from "../config.ts";
import { BaseComponent } from "../lib/base.ts";
import { changeNotifier } from "../lib/change-notifier.ts";
import { database } from "../lib/database.ts";
import { parseStoredJsonObject } from "../lib/json.ts";
import { ErrorResponse } from "../lib/route.ts";
import { stream } from "../lib/stream.ts";

import type { RoomRow } from "./room.ts";

export interface EventRow {
	event_identifier: string;
	room_identifier: string;
	sender: string;
	type: string;
	state_key: string | null;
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

const allowedContentKeys: Readonly<Record<string, readonly string[]>> = Object.freeze({
	"m.room.member": ["membership", "join_authorised_via_users_server", "third_party_invite"],
	"m.room.create": ["creator", "room_version", "m.federate", "predecessor", "type"],
	"m.room.join_rules": ["join_rule", "allow"],
	"m.room.power_levels": ["ban", "events", "events_default", "kick", "redact", "state_default", "users", "users_default", "invite", "notifications"],
	"m.room.history_visibility": ["history_visibility"],
	"m.room.guest_access": ["guest_access"],
	"m.room.aliases": ["aliases"],
	"m.room.redaction": ["reason", "redacts"],
	"m.room.canonical_alias": ["alias", "alt_aliases"],
	"m.room.name": ["name"],
	"m.room.topic": ["topic"],
	"m.room.avatar": ["url"],
	"m.room.encryption": ["algorithm", "rotation_period_ms", "rotation_period_msgs"],
	"m.room.server_acl": ["allow", "deny", "allow_ip_literals"],
	"m.room.retention": ["max_lifetime", "min_lifetime"],
	"m.room.pinned_events": ["pinned"],
	"m.room.tombstone": ["body", "replacement_room"],
	"m.room.third_party_invite": ["key_validity_url", "public_key", "public_keys"]
});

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
	readonly originServerTs: number;
	readonly content: Record<string, unknown>;
	readonly prevEvents: string[];
	readonly authEvents: string[];
	readonly depth: number;
	readonly streamOrdering: number;
	readonly redacts: string | null;
	readonly unsigned: Record<string, unknown>;

	private constructor(row: EventRow) {
		super();

		this.eventIdentifier = row.event_identifier;
		this.roomIdentifier = row.room_identifier;
		this.sender = row.sender;
		this.type = row.type;
		this.stateKey = row.state_key;
		this.originServerTs = Number(row.origin_server_ts);
		this.content = parseStoredJsonObject(row.content);
		this.prevEvents = Event.parseStringArray(row.prev_events);
		this.authEvents = Event.parseStringArray(row.auth_events);
		this.depth = Number(row.depth);
		this.streamOrdering = Number(row.stream_ordering);
		this.redacts = row.redacts;
		this.unsigned = row.unsigned === null ? {} : parseStoredJsonObject(row.unsigned);
	};

	static fromRow(row: EventRow): Event {
		return new Event(row);
	};

	static find(roomIdentifier: string, eventIdentifier: string): Event | undefined {
		const row = database.connection.prepare(`
			SELECT event_identifier, room_identifier, sender, type, state_key, origin_server_ts, content,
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

	static getLatest(roomIdentifier: string): Event | undefined {
		const row = database.connection.prepare(`
			SELECT event_identifier, room_identifier, sender, type, state_key, origin_server_ts, content,
				prev_events, auth_events, depth, stream_ordering, redacts, unsigned, hashes, signatures
			FROM events
			WHERE room_identifier = ?
			ORDER BY stream_ordering DESC
			LIMIT 1
		`).get(roomIdentifier) as unknown as EventRow | undefined;

		return row ? Event.fromRow(row) : undefined;
	};

	static state(roomIdentifier: string): Map<string, Event> {
		const rows = database.connection.prepare(`
			SELECT e.event_identifier, e.room_identifier, e.sender, e.type, e.state_key, e.origin_server_ts,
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
			SELECT e.event_identifier, e.room_identifier, e.sender, e.type, e.state_key, e.origin_server_ts,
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
			SELECT room_identifier, creator, room_version, created_at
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
		const authEvents = Event.buildAuthEvents(state, options);
		const originServerTs = Date.now();

		Event.checkAuth({
			room,
			sender: options.sender,
			type: options.type,
			stateKey,
			content: options.content,
			redacts: options.redacts ?? null,
			prevEvents
		}, state);

		const event: Record<string, unknown> = {
			room_id: options.roomIdentifier,
			sender: options.sender,
			type: options.type,
			content: options.content,
			origin_server_ts: originServerTs,
			depth,
			prev_events: prevEvents,
			auth_events: authEvents,
			signatures: {}
		};

		if (stateKey !== null) event.state_key = stateKey;
		if (options.redacts !== undefined && options.redacts !== null) event.redacts = options.redacts;

		let contentHash: string;
		let eventIdentifier: string;

		try {
			contentHash = Event.contentHash(event);
			event.hashes = {
				sha256: contentHash
			};

			eventIdentifier = Event.referenceHash(event);
		} catch (error) {
			throw new ErrorResponse("The event content cannot be serialised as canonical JSON.", {
				errcode: ErrorCode.BadJson,
				cause: error
			});
		}

		const unsigned = Event.buildUnsigned(state, options, stateKey);
		const streamOrdering = database.transaction(() => {
			const nextStreamOrdering = stream.next();

			database.connection.prepare(`
				INSERT INTO events (
					event_identifier, room_identifier, sender, type, state_key, origin_server_ts, content,
					prev_events, auth_events, depth, stream_ordering, redacts, unsigned, hashes, signatures
				)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			`).run(
				eventIdentifier,
				options.roomIdentifier,
				options.sender,
				options.type,
				stateKey,
				originServerTs,
				JSON.stringify(options.content),
				JSON.stringify(prevEvents),
				JSON.stringify(authEvents),
				depth,
				nextStreamOrdering,
				options.redacts ?? null,
				JSON.stringify(unsigned),
				JSON.stringify(event.hashes),
				JSON.stringify({})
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

		changeNotifier.notify();

		return Event.require(options.roomIdentifier, eventIdentifier);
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
			SELECT event_identifier, room_identifier, sender, type, state_key, origin_server_ts, content,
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
			SELECT event_identifier, room_identifier, sender, type, state_key, origin_server_ts, content,
				prev_events, auth_events, depth, stream_ordering, redacts, unsigned, hashes, signatures
			FROM events
			WHERE room_identifier = ? AND stream_ordering < ?
			ORDER BY stream_ordering DESC
			LIMIT ?
		`).all(roomIdentifier, event.streamOrdering, options.limit) as unknown as EventRow[];

		const afterRows = database.connection.prepare(`
			SELECT event_identifier, room_identifier, sender, type, state_key, origin_server_ts, content,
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
			SELECT event_identifier, room_identifier, sender, type, state_key, origin_server_ts, content,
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

		const event: Record<string, unknown> = {
			event_id: this.eventIdentifier,
			type: this.type,
			sender: this.sender,
			content: redacted ? Event.redactContent(this.type, this.content) : this.content,
			origin_server_ts: this.originServerTs,
			unsigned: redacted ? {} : this.unsigned
		};

		if (options.includeRoomIdentifier) event.room_id = this.roomIdentifier;
		if (this.stateKey !== null) event.state_key = this.stateKey;
		if (this.redacts !== null) event.redacts = this.redacts;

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

	private static buildAuthEvents(state: Map<string, Event>, options: EventCreateOptions): string[] {
		if (options.type === "m.room.create") return [];

		const identifiers = new Set<string>();

		const add = (type: string, stateKey: string): void => {
			const event = state.get(Event.stateIdentifier(type, stateKey));

			if (event) identifiers.add(event.eventIdentifier);
		};

		add("m.room.create", "");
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

		return createHash("sha256").update(canonicalJson(hashable), "utf8").digest("base64").replace(/=+$/, "");
	};

	private static referenceHash(event: Record<string, unknown>): string {
		const redacted = Event.redactEvent(event);

		delete redacted.signatures;
		delete redacted.unsigned;
		delete redacted.age_ts;

		return `$${createHash("sha256").update(canonicalJson(redacted), "utf8").digest("base64url")}`;
	};

	private static redactEvent(event: Record<string, unknown>): Record<string, unknown> {
		const redacted: Record<string, unknown> = {};

		for (const key of allowedTopLevelKeys) {
			if (key in event) redacted[key] = event[key];
		}

		const type = typeof event.type === "string" ? event.type : "";

		redacted.content = Event.redactContent(type, event.content);

		return redacted;
	};

	private static redactContent(type: string, content: unknown): Record<string, unknown> {
		const redacted: Record<string, unknown> = {};
		const allowedKeys = allowedContentKeys[type];

		if (allowedKeys === undefined || typeof content !== "object" || content === null || Array.isArray(content)) return redacted;

		const record = content as Record<string, unknown>;

		for (const key of allowedKeys) {
			if (key in record) redacted[key] = record[key];
		}

		return redacted;
	};

	private static checkAuth(input: EventAuthInput, state: Map<string, Event>): void {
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

			if (input.content.creator !== input.sender) throw new ErrorResponse("The create event creator must match the sender.", {
				errcode: ErrorCode.Forbidden
			});

			if (input.content.room_version !== undefined && input.content.room_version !== configuration.room.defaultVersion) throw new ErrorResponse("Unsupported room version.", {
				errcode: ErrorCode.Forbidden
			});

			return;
		}

		if (!createEvent) throw new ErrorResponse("The room has no create event.", {
			errcode: ErrorCode.Forbidden
		});

		const senderMembershipEvent = state.get(Event.stateIdentifier("m.room.member", input.sender));
		const senderMembership = Event.membershipOf(senderMembershipEvent);
		const powerLevels = Event.getPowerLevels(state, input.room.creator);
		const senderPowerLevel = Event.powerLevelOf(powerLevels, input.sender);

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

			Event.validatePowerLevelsContent(input.content, senderPowerLevel, powerLevels, input.sender);
			return;
		}

		if (input.type === "m.room.redaction") {
			Event.checkRedactionAuth(input, state, senderMembership, senderPowerLevel, powerLevels);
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
		const targetPowerLevel = Event.powerLevelOf(powerLevels, input.stateKey);

		if (membership === "join") {
			if (input.sender !== input.stateKey) throw new ErrorResponse("A user can only join for themselves.", {
				errcode: ErrorCode.Forbidden
			});

			if (targetMembership === "ban") throw new ErrorResponse("The user is banned from the room.", {
				errcode: ErrorCode.Forbidden
			});

			if (targetMembership === "join" || targetMembership === "invite") return;

			if (input.sender === createEvent.sender && targetMembership === undefined) return;

			const joinRulesEvent = state.get(Event.stateIdentifier("m.room.join_rules", ""));
			const joinRule = joinRulesEvent?.content.join_rule;

			if (joinRule === "public") return;

			if (joinRule === "restricted") {
				const authorisingUser = input.content.join_authorised_via_users_server;

				if (typeof authorisingUser === "string" && Event.powerLevelOf(powerLevels, authorisingUser) >= powerLevels.invite) return;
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
		powerLevels: PowerLevels
	): void {
		if (senderMembership !== "join") throw new ErrorResponse("The sender is not joined to the room.", {
			errcode: ErrorCode.Forbidden
		});

		if (input.redacts === null) throw new ErrorResponse("The redaction has no target event.", {
			errcode: ErrorCode.BadJson
		});

		const targetEvent = Event.find(input.room.room_identifier, input.redacts);

		if (!targetEvent) throw new ErrorResponse("The redacted event was not found.", {
			errcode: ErrorCode.NotFound
		});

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

				if (joinRule !== "invite" && joinRule !== "public" && joinRule !== "knock" && joinRule !== "restricted") throw new ErrorResponse("Invalid join rule.", {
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
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new ErrorResponse(`Invalid ${name}.`, {
			errcode: ErrorCode.BadJson
		});

		return value;
	};

	private static readPowerLevelMap(value: unknown): Record<string, number> {
		if (typeof value !== "object" || value === null || Array.isArray(value)) return {};

		const map: Record<string, number> = {};

		for (const [key, rawValue] of Object.entries(value as Record<string, unknown>)) {
			if (typeof rawValue !== "number" || !Number.isSafeInteger(rawValue) || rawValue < 0) continue;

			map[key] = rawValue;
		}

		return map;
	};

	private static parseStringArray(value: string): string[] {
		const parsed: unknown = JSON.parse(value);

		if (!Array.isArray(parsed)) return [];

		return parsed.filter((item): item is string => typeof item === "string");
	};
};