import { BaseComponent } from "../lib/base.ts";
import { changeNotifier } from "../lib/change-notifier.ts";
import { database } from "../lib/database.ts";
import { FederationOutbox } from "../lib/federation-outbox.ts";
import { stream } from "../lib/stream.ts";

import { AccountData } from "./account-data.ts";
import { Encryption } from "./encryption.ts";
import { Event, type EventRow } from "./event.ts";
import { Presence } from "./presence.ts";
import { Receipt } from "./receipt.ts";
import { Room } from "./room.ts";
import { RoomAccountData } from "./room-account-data.ts";
import { typing } from "./typing.ts";

export interface SyncFilterOptions {
	timelineLimit: number;
	timelineTypes?: readonly string[];
	timelineNotTypes?: readonly string[];
	containsUrl: boolean;
	lazyLoadMembers: boolean;
	includeLeave: boolean;
};

export interface SyncOptions {
	userIdentifier: string;
	deviceIdentifier: string;
	since?: number;
	timeoutMilliseconds: number;
	fullState: boolean;
	filter: SyncFilterOptions;
};

interface MembershipCountRow {
	membership: string;
	count: number;
};

interface UnreadCountRow {
	count: number;
};

interface TimelineResult {
	events: Event[];
	limited: boolean;
	prevBatch: string;
};

interface RoomSyncResult {
	body: Record<string, unknown>;
	hasChanges: boolean;
};

const inviteStateTypes = new Set([
	"m.room.create",
	"m.room.name",
	"m.room.topic",
	"m.room.avatar",
	"m.room.canonical_alias",
	"m.room.join_rules",
	"m.room.encryption"
]);

export class Synchronizer extends BaseComponent {
	async synchronize(options: SyncOptions): Promise<Record<string, unknown>> {
		if (options.since === undefined || options.timeoutMilliseconds <= 0) return this.buildResponse(options).body;

		const deadline = Date.now() + options.timeoutMilliseconds;
		let revision = changeNotifier.currentRevision;
		let result = this.buildResponse(options);

		while (!result.hasChanges && Date.now() < deadline) {
			const remainingMilliseconds = deadline - Date.now();

			if (remainingMilliseconds <= 0) break;

			await changeNotifier.waitForChange(revision, remainingMilliseconds);

			revision = changeNotifier.currentRevision;
			result = this.buildResponse(options);
		}

		return result.body;
	};

	getJoinedRoomIdentifiers(userIdentifier: string): string[] {
		return Room.joinedRoomIdentifiers(userIdentifier);
	};

	private buildResponse(options: SyncOptions): { body: Record<string, unknown>; hasChanges: boolean } {
		const nextBatch = stream.current();
		const accountDataEvents = AccountData.list(options.userIdentifier, options.since, nextBatch);
		const toDeviceEvents = Encryption.takeToDevice(options.userIdentifier, options.deviceIdentifier, options.since);
		const deviceLists = options.since === undefined
			? { changed: [], left: [] }
			: Encryption.listDeviceListChanges(options.userIdentifier, options.since);
		const presenceEvents = Presence.eventsFor(options.userIdentifier, options.since);

		const join: Record<string, unknown> = {};
		const invite: Record<string, unknown> = {};
		const leave: Record<string, unknown> = {};

		let hasChanges = accountDataEvents.length > 0 || toDeviceEvents.length > 0 || deviceLists.changed.length > 0 || deviceLists.left.length > 0 || presenceEvents.length > 0;

		for (const roomIdentifier of Room.joinedRoomIdentifiers(options.userIdentifier)) {
			const result = this.buildJoinedRoom(roomIdentifier, options, nextBatch);

			join[roomIdentifier] = result.body;
			hasChanges ||= result.hasChanges;
		}

		for (const roomIdentifier of Room.invitedRoomIdentifiers(options.userIdentifier)) {
			const result = this.buildInvitedRoom(roomIdentifier, options);

			if (result === undefined) continue;

			invite[roomIdentifier] = result.body;
			hasChanges ||= result.hasChanges;
		}

		if (options.since !== undefined || options.filter.includeLeave) for (const roomIdentifier of Room.leftRoomIdentifiers(options.userIdentifier)) {
			const result = this.buildLeftRoom(roomIdentifier, options);

			if (result === undefined) continue;

			leave[roomIdentifier] = result.body;
			hasChanges ||= result.hasChanges;
		}

		return {
			body: {
				next_batch: String(nextBatch),
				account_data: {
					events: accountDataEvents
				},
				presence: {
					events: presenceEvents
				},
				to_device: {
					events: toDeviceEvents
				},
				device_lists: {
					changed: deviceLists.changed,
					left: deviceLists.left
				},
				rooms: {
					join,
					invite,
					leave
				},
				device_one_time_keys_count: Encryption.countOneTimeKeys(options.userIdentifier, options.deviceIdentifier),
				device_unused_fallback_key_types: Encryption.unusedFallbackKeyTypes(options.userIdentifier, options.deviceIdentifier)
			},
			hasChanges
		};
	};

	private buildJoinedRoom(roomIdentifier: string, options: SyncOptions, nextBatch: number): RoomSyncResult {
		const room = Room.find(roomIdentifier);

		if (!room) return {
			body: {},
			hasChanges: false
		};

		const timeline = this.buildTimeline(roomIdentifier, options, nextBatch);
		const membership = Room.membership(roomIdentifier, options.userIdentifier);
		const membershipEvent = membership === undefined ? undefined : Event.find(roomIdentifier, membership.event_identifier);

		const newlyJoined = options.since !== undefined && membershipEvent !== undefined && membershipEvent.streamOrdering > options.since;
		const redactedEventIdentifiers = Event.listRedactedEventIdentifiers(roomIdentifier);

		const stateEvents = this.buildState(roomIdentifier, options, timeline.events, newlyJoined, redactedEventIdentifiers);
		const ephemeralEvents = this.buildEphemeral(roomIdentifier, options, nextBatch);
		const roomAccountDataEvents = RoomAccountData.list(options.userIdentifier, roomIdentifier, options.since, nextBatch);
		const unreadNotifications = this.buildUnreadNotifications(roomIdentifier, options.userIdentifier);
		const membershipRows = database.connection.prepare(`
			SELECT membership, COUNT(*) AS count
			FROM room_members
			WHERE room_identifier = ?
			GROUP BY membership
		`).all(roomIdentifier) as unknown as MembershipCountRow[];

		const joinedMemberCount = Number(membershipRows.find((row) => row.membership === "join")?.count ?? 0);
		const invitedMemberCount = Number(membershipRows.find((row) => row.membership === "invite")?.count ?? 0);

		return {
			body: {
				timeline: {
					events: timeline.events.map((event) => event.toClientEvent({
						redactedEventIdentifiers
					})),
					limited: timeline.limited,
					prev_batch: timeline.prevBatch
				},
				state: {
					events: stateEvents
				},
				ephemeral: {
					events: ephemeralEvents
				},
				account_data: {
					events: roomAccountDataEvents
				},
				unread_notifications: unreadNotifications,
				summary: {
					"m.joined_member_count": joinedMemberCount,
					"m.invited_member_count": invitedMemberCount
				}
			},
			hasChanges: options.since === undefined
				|| timeline.events.length > 0
				|| stateEvents.length > 0
				|| ephemeralEvents.length > 0
				|| roomAccountDataEvents.length > 0
		};
	};

	private buildTimeline(roomIdentifier: string, options: SyncOptions, nextBatch: number): TimelineResult {
		const limit = options.filter.timelineLimit;
		const conditions = ["room_identifier = ?", "stream_ordering <= ?"];
		const parameters: Array<string | number> = [roomIdentifier, nextBatch];

		if (options.since !== undefined) {
			conditions.push("stream_ordering > ?");
			parameters.push(options.since);
		}

		this.appendTimelineFilter(conditions, parameters, options.filter);

		const rows = database.connection.prepare(`
			SELECT event_identifier, room_identifier, sender, type, state_key, origin, origin_server_ts, content,
				prev_events, auth_events, depth, stream_ordering, redacts, unsigned, hashes, signatures
			FROM events
			WHERE ${conditions.join(" AND ")}
			ORDER BY stream_ordering DESC
			LIMIT ?
		`).all(...parameters, limit) as unknown as EventRow[];

		const events = rows.map((row) => Event.fromRow(row)).reverse();
		const oldestEvent = events[0];
		let limited = false;

		if (oldestEvent) {
			const olderConditions = ["room_identifier = ?", "stream_ordering < ?"];
			const olderParameters: Array<string | number> = [roomIdentifier, oldestEvent.streamOrdering];

			if (options.since !== undefined) {
				olderConditions.push("stream_ordering > ?");
				olderParameters.push(options.since);
			}

			this.appendTimelineFilter(olderConditions, olderParameters, options.filter);

			const olderRow = database.connection.prepare(`
				SELECT 1 AS found
				FROM events
				WHERE ${olderConditions.join(" AND ")}
				LIMIT 1
			`).get(...olderParameters) as unknown as { found: number } | undefined;

			limited = olderRow !== undefined;
		}

		return {
			events,
			limited,
			prevBatch: String(oldestEvent?.streamOrdering ?? options.since ?? nextBatch)
		};
	};

	private appendTimelineFilter(conditions: string[], parameters: Array<string | number>, filter: SyncFilterOptions): void {
		if (filter.timelineTypes !== undefined && filter.timelineTypes.length > 0) {
			conditions.push("type IN (SELECT value FROM json_each(?))");
			parameters.push(JSON.stringify(filter.timelineTypes));
		}

		if (filter.timelineNotTypes !== undefined && filter.timelineNotTypes.length > 0) {
			conditions.push("type NOT IN (SELECT value FROM json_each(?))");
			parameters.push(JSON.stringify(filter.timelineNotTypes));
		}

		if (filter.containsUrl) conditions.push("json_extract(content, '$.url') IS NOT NULL");
	};

	private buildState(roomIdentifier: string, options: SyncOptions, timelineEvents: readonly Event[], newlyJoined: boolean, redactedEventIdentifiers: ReadonlySet<string>): Array<Record<string, unknown>> {
		const allowedMembers = new Set<string>([
			options.userIdentifier,
			...timelineEvents.map((event) => event.sender)
		]);

		const includeAllState = options.fullState || newlyJoined || options.since === undefined;
		const since = options.since;

		return Event.currentState(roomIdentifier)
			.filter((event) => {
				if (!includeAllState && since !== undefined && event.streamOrdering <= since) return false;

				if (options.filter.lazyLoadMembers && event.type === "m.room.member") {
					if (event.stateKey === null || !allowedMembers.has(event.stateKey)) return false;
				}

				return true;
			})
			.map((event) => event.toClientEvent({
				redactedEventIdentifiers
			}));
	};

	private buildEphemeral(roomIdentifier: string, options: SyncOptions, nextBatch: number): Array<Record<string, unknown>> {
		const events: Array<Record<string, unknown>> = [];
		const typingUsers = typing.getUsers(roomIdentifier);
		const typingStreamOrdering = typing.getStreamOrdering(roomIdentifier);

		if (typingStreamOrdering > 0 && typingStreamOrdering <= nextBatch && (options.since === undefined || typingStreamOrdering > options.since)) events.push({
			type: "m.typing",
			content: {
				user_ids: typingUsers
			}
		});

		const receipts = Receipt.list(roomIdentifier, options.since, nextBatch, options.userIdentifier);

		if (receipts.length > 0) {
			const content: Record<string, Record<string, Record<string, unknown>>> = {};

			for (const receipt of receipts) {
				const eventContent = content[receipt.event_identifier] ?? {};
				const typeContent = eventContent[receipt.receipt_type] ?? {};

				typeContent[receipt.user_identifier] = {
					ts: receipt.origin_server_ts
				};

				eventContent[receipt.receipt_type] = typeContent;
				content[receipt.event_identifier] = eventContent;
			}

			events.push({
				type: "m.receipt",
				content
			});
		}

		return events;
	};

	private buildUnreadNotifications(roomIdentifier: string, userIdentifier: string): Record<string, number> {
		const lastRead = Receipt.lastRead(roomIdentifier, userIdentifier);

		const row = database.connection.prepare(`
			SELECT COUNT(*) AS count
			FROM events e
			WHERE e.room_identifier = ? AND e.type IN ('m.room.message', 'm.room.encrypted') AND e.sender != ? AND e.stream_ordering > ?
				AND NOT EXISTS (
					SELECT 1
					FROM events r
					WHERE r.room_identifier = e.room_identifier AND r.redacts = e.event_identifier
				)
		`).get(roomIdentifier, userIdentifier, lastRead) as unknown as UnreadCountRow | undefined;

		return {
			highlight_count: 0,
			notification_count: Number(row?.count ?? 0)
		};
	};

	private buildInvitedRoom(roomIdentifier: string, options: SyncOptions): RoomSyncResult | undefined {
		const membership = Room.membership(roomIdentifier, options.userIdentifier);

		if (!membership || membership.membership !== "invite") return undefined;

		const inviteEvent = Event.find(roomIdentifier, membership.event_identifier);

		if (options.since !== undefined && (inviteEvent === undefined || inviteEvent.streamOrdering <= options.since)) return undefined;

		// Invite state uses StrippedStateEvent objects (no event_id/unsigned).
		const stateEvents: Array<Record<string, unknown>> = [];
		const seenState = new Set<string>();

		for (const event of Event.currentState(roomIdentifier).filter((item) => this.isInviteStateEvent(item, options.userIdentifier, inviteEvent?.sender))) {
			stateEvents.push(event.toStrippedState());

			seenState.add(`${event.type}\u0000${event.stateKey ?? ""}`);
		}

		// Invites received over federation carry a stripped state snapshot that is not part of the room's event graph until the user actually joins.
		for (const event of FederationOutbox.readInviteState(roomIdentifier, options.userIdentifier)) {
			const type = event.type;
			const stateKey = typeof event.state_key === "string" ? event.state_key : "";

			if (typeof type !== "string" || seenState.has(`${type}\u0000${stateKey}`)) continue;

			stateEvents.push(event);
		}

		return {
			body: {
				invite_state: {
					events: stateEvents
				}
			},
			hasChanges: true
		};
	};

	private buildLeftRoom(roomIdentifier: string, options: SyncOptions): RoomSyncResult | undefined {
		const membership = Room.membership(roomIdentifier, options.userIdentifier);

		if (!membership || membership.membership !== "leave") return undefined;

		const leaveEvent = Event.find(roomIdentifier, membership.event_identifier);

		if (options.since !== undefined && (leaveEvent === undefined || leaveEvent.streamOrdering <= options.since)) return undefined;

		const until = leaveEvent?.streamOrdering ?? stream.current();

		const rows = options.since === undefined
			? database.connection.prepare(`
				SELECT event_identifier, room_identifier, sender, type, state_key, origin, origin_server_ts, content,
					prev_events, auth_events, depth, stream_ordering, redacts, unsigned, hashes, signatures
				FROM events
				WHERE room_identifier = ? AND stream_ordering <= ?
				ORDER BY stream_ordering DESC
				LIMIT ?
			`).all(roomIdentifier, until, options.filter.timelineLimit) as unknown as EventRow[]
			: database.connection.prepare(`
				SELECT event_identifier, room_identifier, sender, type, state_key, origin, origin_server_ts, content,
					prev_events, auth_events, depth, stream_ordering, redacts, unsigned, hashes, signatures
				FROM events
				WHERE room_identifier = ? AND stream_ordering > ? AND stream_ordering <= ?
				ORDER BY stream_ordering DESC
				LIMIT ?
			`).all(roomIdentifier, options.since, until, options.filter.timelineLimit) as unknown as EventRow[];

		const events = rows.map((row) => Event.fromRow(row)).reverse();
		const oldestEvent = events[0];
		const redactedEventIdentifiers = Event.listRedactedEventIdentifiers(roomIdentifier);

		return {
			body: {
				timeline: {
					events: events.map((event) => event.toClientEvent({
						redactedEventIdentifiers
					})),
					limited: false,
					prev_batch: String(oldestEvent?.streamOrdering ?? until)
				},
				state: {
					events: []
				},
				account_data: {
					events: []
				}
			},
			hasChanges: true
		};
	};

	private isInviteStateEvent(event: Event, userIdentifier: string, inviterIdentifier: string | undefined): boolean {
		if (event.type === "m.room.member") return event.stateKey === userIdentifier || event.stateKey === inviterIdentifier;

		return inviteStateTypes.has(event.type);
	};
};