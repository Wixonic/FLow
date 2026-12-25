import { isIP } from "node:net";

import { configuration } from "../config.ts";

import { database } from "./database.ts";
import { Identifiers } from "./identifiers.ts";
import { parseStoredJsonObject } from "./json.ts";

export interface FederationOutboxRow {
	outbox_identifier: number;
	room_identifier: string;
	event_identifier: string;
	destination: string;
	kind: "pdu" | "invite";
	created_at: number;
	next_attempt_at: number;
	attempts: number;
	sent_at: number | null;
	last_error: string | null;
};

export interface FederationPendingRow {
	event_identifier: string;
	origin: string;
	room_identifier: string;
	pdu: string;
	attempts: number;
	next_attempt_at: number;
	created_at: number;
	last_error: string | null;
};

export interface FederationBackfillRow {
	room_identifier: string;
	from_event_identifier: string | null;
	complete: number;
	updated_at: number;
};

interface DestinationRow {
	server_name: string;
};

interface InviteStateRow {
	content: string;
};

export class FederationOutbox {
	static enqueueForEvent(event: {
		roomIdentifier: string;
		eventIdentifier: string;
		type: string;
		stateKey: string | null;
		content: Record<string, unknown>;
	}): void {
		const destinations = FederationOutbox.destinations(event.roomIdentifier);

		if (destinations.length === 0) return;

		const membership = event.content.membership;
		const isInvite = event.type === "m.room.member" && membership === "invite";
		const inviteDestination = isInvite && event.stateKey !== null ? Identifiers.parseUserIdentifier(event.stateKey)?.serverName : undefined;

		// Remote invites must be counter-signed by the invitee's server before
		// they are relayed as normal PDUs to other participating servers.
		if (inviteDestination !== undefined && !Identifiers.isLocalServer(inviteDestination)) {
			if (FederationOutbox.isDestinationAllowed(event.roomIdentifier, inviteDestination)) {
				FederationOutbox.insert(event.roomIdentifier, event.eventIdentifier, inviteDestination, "invite");
			}

			return;
		}

		for (const destination of destinations) {
			if (!FederationOutbox.isDestinationAllowed(event.roomIdentifier, destination)) continue;

			FederationOutbox.insert(event.roomIdentifier, event.eventIdentifier, destination, "pdu");
		}
	};

	static enqueueRelay(event: {
		roomIdentifier: string;
		eventIdentifier: string;
	}, excludedServers: readonly string[]): void {
		const excluded = new Set(excludedServers.map((serverName) => Identifiers.normalizeServerName(serverName)));

		for (const destination of FederationOutbox.destinations(event.roomIdentifier)) {
			if (excluded.has(destination)) continue;
			if (!FederationOutbox.isDestinationAllowed(event.roomIdentifier, destination)) continue;

			FederationOutbox.insert(event.roomIdentifier, event.eventIdentifier, destination, "pdu");
		}
	};

	static destinations(roomIdentifier: string, joinedOnly: boolean = false): string[] {
		// Ephemeral EDUs (receipts, typing) must only go to servers with a joined
		// member; sending them to invite-only or departed host servers is rejected
		// by strict receivers such as Synapse. PDUs keep the broader audience.
		const membershipClause = joinedOnly ? "membership = 'join'" : "membership IN ('join', 'invite')";
		const hostUnion = joinedOnly ? "" : `
				UNION
				SELECT server_name
				FROM rooms
				WHERE room_identifier = ?`;
		const parameters: Array<string | number> = joinedOnly
			? [roomIdentifier, configuration.server.name]
			: [roomIdentifier, roomIdentifier, configuration.server.name];

		const rows = database.connection.prepare(`
			SELECT DISTINCT server_name
			FROM (
				SELECT substr(user_identifier, instr(user_identifier, ':') + 1) AS server_name
				FROM room_members
				WHERE room_identifier = ? AND ${membershipClause}${hostUnion}
			)
			WHERE server_name != '' AND server_name != ?
			ORDER BY server_name
		`).all(...parameters) as unknown as DestinationRow[];

		return rows.map((row) => row.server_name);
	};

	static destinationsForUser(userIdentifier: string): string[] {
		const rows = database.connection.prepare(`
			SELECT DISTINCT substr(other.user_identifier, instr(other.user_identifier, ':') + 1) AS server_name
			FROM room_members mine
			JOIN room_members other ON other.room_identifier = mine.room_identifier
			WHERE mine.user_identifier = ? AND mine.membership = 'join'
				AND other.membership = 'join' AND other.user_identifier != ?
			ORDER BY server_name
		`).all(userIdentifier, userIdentifier) as unknown as DestinationRow[];

		return rows.map((row) => row.server_name).filter((serverName) => serverName !== "" && serverName !== configuration.server.name);
	};

	static pending(now: number, limit: number): FederationOutboxRow[] {
		return database.connection.prepare(`
			SELECT outbox_identifier, room_identifier, event_identifier, destination, kind, created_at,
				next_attempt_at, attempts, sent_at, last_error
			FROM federation_outbox
			WHERE sent_at IS NULL AND next_attempt_at <= ?
			ORDER BY next_attempt_at, outbox_identifier
			LIMIT ?
		`).all(now, limit) as unknown as FederationOutboxRow[];
	};

	static markSent(identifiers: readonly number[]): void {
		if (identifiers.length === 0) return;

		const statement = database.connection.prepare("UPDATE federation_outbox SET sent_at = ? WHERE outbox_identifier = ?");
		const now = Date.now();

		database.transaction(() => {
			for (const identifier of identifiers) statement.run(now, identifier);
		});
	};

	static markFailed(row: FederationOutboxRow, error: unknown, now: number): void {
		const attempts = Number(row.attempts) + 1;
		const delay = Math.min(1_000 * 2 ** Math.min(attempts, 10), configuration.federation.outboxMaximumBackoffMilliseconds);
		const message = error instanceof Error ? error.message : String(error);

		if (attempts >= configuration.federation.outboxMaximumAttempts) {
			// Give up rather than retrying a permanently undeliverable event forever.
			database.connection.prepare(`
				UPDATE federation_outbox
				SET attempts = ?, sent_at = ?, last_error = ?
				WHERE outbox_identifier = ?
			`).run(attempts, now, message.slice(0, 1024), row.outbox_identifier);

			return;
		}

		database.connection.prepare(`
			UPDATE federation_outbox
			SET attempts = ?, next_attempt_at = ?, last_error = ?
			WHERE outbox_identifier = ?
		`).run(attempts, now + delay, message.slice(0, 1024), row.outbox_identifier);
	};

	static pendingCount(): number {
		const row = database.connection.prepare(`
			SELECT COUNT(*) AS count
			FROM federation_outbox
			WHERE sent_at IS NULL
		`).get() as unknown as { count: number } | undefined;

		return Number(row?.count ?? 0);
	};

	static storePending(origin: string, roomIdentifier: string, eventIdentifier: string, pdu: Record<string, unknown>, error: unknown): void {
		const now = Date.now();

		database.connection.prepare(`
			INSERT INTO federation_pending_events (event_identifier, origin, room_identifier, pdu, attempts, next_attempt_at, created_at, last_error)
			VALUES (?, ?, ?, ?, 0, ?, ?, ?)
			ON CONFLICT (event_identifier) DO UPDATE SET
				origin = excluded.origin,
				room_identifier = excluded.room_identifier,
				pdu = excluded.pdu,
				attempts = 0,
				next_attempt_at = excluded.next_attempt_at,
				last_error = excluded.last_error
		`).run(eventIdentifier, origin, roomIdentifier, JSON.stringify(pdu), now + 1_000, now, error instanceof Error ? error.message.slice(0, 1024) : String(error).slice(0, 1024));
	};

	static pendingEvents(now: number, limit: number): FederationPendingRow[] {
		return database.connection.prepare(`
			SELECT event_identifier, origin, room_identifier, pdu, attempts, next_attempt_at, created_at, last_error
			FROM federation_pending_events
			WHERE next_attempt_at <= ?
			ORDER BY next_attempt_at
			LIMIT ?
		`).all(now, limit) as unknown as FederationPendingRow[];
	};

	static deletePending(eventIdentifier: string): void {
		database.connection.prepare("DELETE FROM federation_pending_events WHERE event_identifier = ?").run(eventIdentifier);
	};

	static markPendingFailed(row: FederationPendingRow, error: unknown, now: number): void {
		const attempts = Number(row.attempts) + 1;

		if (attempts >= configuration.federation.maximumPendingEventAttempts) {
			FederationOutbox.deletePending(row.event_identifier);

			return;
		}

		const delay = Math.min(1_000 * 2 ** Math.min(attempts, 10), configuration.federation.outboxMaximumBackoffMilliseconds);

		database.connection.prepare(`
			UPDATE federation_pending_events
			SET attempts = ?, next_attempt_at = ?, last_error = ?
			WHERE event_identifier = ?
		`).run(attempts, now + delay, error instanceof Error ? error.message.slice(0, 1024) : String(error).slice(0, 1024), row.event_identifier);
	};

	static backfill(roomIdentifier: string): FederationBackfillRow | undefined {
		return database.connection.prepare(`
			SELECT room_identifier, from_event_identifier, complete, updated_at
			FROM federation_backfill
			WHERE room_identifier = ?
		`).get(roomIdentifier) as unknown as FederationBackfillRow | undefined;
	};

	static setBackfill(roomIdentifier: string, fromEventIdentifier: string | null, complete: boolean): void {
		database.connection.prepare(`
			INSERT INTO federation_backfill (room_identifier, from_event_identifier, complete, updated_at)
			VALUES (?, ?, ?, ?)
			ON CONFLICT (room_identifier) DO UPDATE SET
				from_event_identifier = excluded.from_event_identifier,
				complete = excluded.complete,
				updated_at = excluded.updated_at
		`).run(roomIdentifier, fromEventIdentifier, complete ? 1 : 0, Date.now());
	};

	static storeInviteState(roomIdentifier: string, userIdentifier: string, events: readonly Record<string, unknown>[]): void {
		database.connection.prepare(`
			INSERT INTO federation_invite_state (room_identifier, user_identifier, content, updated_at)
			VALUES (?, ?, ?, ?)
			ON CONFLICT (room_identifier, user_identifier) DO UPDATE SET
				content = excluded.content,
				updated_at = excluded.updated_at
		`).run(roomIdentifier, userIdentifier, JSON.stringify(events), Date.now());
	};

	static readInviteState(roomIdentifier: string, userIdentifier: string): Array<Record<string, unknown>> {
		const row = database.connection.prepare(`
			SELECT content
			FROM federation_invite_state
			WHERE room_identifier = ? AND user_identifier = ?
		`).get(roomIdentifier, userIdentifier) as unknown as InviteStateRow | undefined;

		if (!row) return [];

		try {
			const value: unknown = JSON.parse(row.content);

			return Array.isArray(value) ? value.filter((event): event is Record<string, unknown> => typeof event === "object" && event !== null && !Array.isArray(event)) : [];
		} catch {
			return [];
		}
	};

	static deleteInviteState(roomIdentifier: string, userIdentifier: string): void {
		database.connection.prepare(`
			DELETE FROM federation_invite_state
			WHERE room_identifier = ? AND user_identifier = ?
		`).run(roomIdentifier, userIdentifier);
	};

	static isBlockedServer(serverName: string): boolean {
		const normalized = Identifiers.normalizeServerName(serverName);

		return configuration.federation.blockedServers.some((blocked) => {
			const value = Identifiers.normalizeServerName(blocked);

			return value === "*" || value === normalized;
		});
	};

	static isDestinationAllowed(roomIdentifier: string, serverName: string): boolean {
		const normalized = Identifiers.normalizeServerName(serverName);

		if (FederationOutbox.isBlockedServer(normalized)) return false;

		const row = database.connection.prepare(`
			SELECT e.content
			FROM room_state s
			JOIN events e ON e.event_identifier = s.event_identifier
			WHERE s.room_identifier = ? AND s.type = 'm.room.server_acl' AND s.state_key = ''
		`).get(roomIdentifier) as unknown as { content: string } | undefined;

		if (!row) return true;

		let acl: Record<string, unknown>;

		try {
			acl = parseStoredJsonObject(row.content);
		} catch {
			return true;
		}

		const allow = FederationOutbox.readServerList(acl.allow);
		const deny = FederationOutbox.readServerList(acl.deny);
		const allowIpLiterals = acl.allow_ip_literals !== false;

		if (!allowIpLiterals && isIP(FederationOutbox.hostOf(normalized)) !== 0) return false;
		if (deny.some((entry) => FederationOutbox.matchesServer(entry, normalized))) return false;
		if (allow.length > 0 && !allow.some((entry) => FederationOutbox.matchesServer(entry, normalized))) return false;

		return true;
	};

	private static readServerList(value: unknown): string[] {
		if (!Array.isArray(value)) return [];

		return value.filter((entry): entry is string => typeof entry === "string").map((entry) => Identifiers.normalizeServerName(entry));
	};

	private static matchesServer(pattern: string, serverName: string): boolean {
		if (pattern === "*") return true;

		// Server ACL entries are glob patterns where * matches any sequence
		// and ? matches a single character.
		const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");

		return new RegExp(`^${escaped}$`).test(serverName);
	};

	private static hostOf(serverName: string): string {
		if (serverName.startsWith("[")) {
			const end = serverName.indexOf("]");

			return end === -1 ? serverName : serverName.slice(1, end);
		}

		const separator = serverName.lastIndexOf(":");

		return separator === -1 ? serverName : serverName.slice(0, separator);
	};

	private static insert(roomIdentifier: string, eventIdentifier: string, destination: string, kind: "pdu" | "invite"): void {
		const now = Date.now();

		database.connection.prepare(`
			INSERT INTO federation_outbox (
				room_identifier, event_identifier, destination, kind, created_at, next_attempt_at, attempts, sent_at, last_error
			)
			VALUES (?, ?, ?, ?, ?, ?, 0, NULL, NULL)
			ON CONFLICT (event_identifier, destination, kind) DO NOTHING
		`).run(roomIdentifier, eventIdentifier, destination, kind, now, now);
	};
};