import { randomBytes } from "node:crypto";

import { ErrorCode } from "../../shared/error.ts";

import { configuration } from "../config.ts";
import { BaseComponent } from "../lib/base.ts";
import { changeNotifier } from "../lib/change-notifier.ts";
import { database } from "../lib/database.ts";
import { FederationOutbox } from "../lib/federation-outbox.ts";
import { Identifiers } from "../lib/identifiers.ts";
import { ErrorResponse } from "../lib/route.ts";

import { Event, type EventRow } from "./event.ts";
import { User } from "./user.ts";

export interface RoomRow {
	room_identifier: string;
	creator: string;
	room_version: string;
	created_at: number;
	server_name: string;
	directory_visibility?: string;
};

export interface RoomMemberRow {
	room_identifier: string;
	user_identifier: string;
	membership: string;
	event_identifier: string;
	display_name: string | null;
	avatar_url: string | null;
};

export interface RoomInitialStateEvent {
	type: string;
	stateKey: string;
	content: Record<string, unknown>;
};

export interface RoomCreateOptions {
	creatorIdentifier: string;
	roomVersion?: string;
	visibility: "public" | "private";
	preset?: "private_chat" | "public_chat" | "trusted_private_chat";
	aliasLocalpart?: string;
	name?: string;
	topic?: string;
	invite: readonly string[];
	initialState: readonly RoomInitialStateEvent[];
	creationContent: Record<string, unknown>;
	powerLevelContentOverride?: Record<string, unknown>;
	isDirect: boolean;
};

export interface PublicRoomOptions {
	limit: number;
	since?: string;
	searchTerm?: string;
};

export interface HierarchyOptions {
	roomIdentifier: string;
	userIdentifier: string;
	limit: number;
	maxDepth: number;
	suggestedOnly: boolean;
	offset: number;
};

interface JoinedMemberRow {
	user_identifier: string;
	display_name: string | null;
	avatar_url: string | null;
};

interface MembershipCountRow {
	count: number;
};

interface PublicRoomCountRow {
	count: number;
};

export class Room extends BaseComponent {
	readonly roomIdentifier: string;
	readonly creator: string;
	readonly roomVersion: string;
	readonly createdAt: number;
	readonly serverName: string;
	readonly directoryVisibility: "public" | "private";

	private constructor(row: RoomRow) {
		super();

		this.roomIdentifier = row.room_identifier;
		this.creator = row.creator;
		this.roomVersion = row.room_version;
		this.createdAt = Number(row.created_at);
		this.serverName = row.server_name;
		this.directoryVisibility = row.directory_visibility === "public" ? "public" : "private";
	};

	static fromRow(row: RoomRow): Room {
		return new Room(row);
	};

	static find(roomIdentifier: string): Room | undefined {
		const row = database.connection.prepare(`
			SELECT room_identifier, creator, room_version, created_at, server_name, directory_visibility
			FROM rooms
			WHERE room_identifier = ?
		`).get(roomIdentifier) as unknown as RoomRow | undefined;

		return row ? Room.fromRow(row) : undefined;
	};

	static require(roomIdentifier: string): Room {
		const room = Room.find(roomIdentifier);

		if (!room) throw new ErrorResponse("Room not found.", {
			errcode: ErrorCode.NotFound
		});

		return room;
	};

	static resolve(identifierOrAlias: string): Room | undefined {
		const trimmed = identifierOrAlias.trim();

		if (trimmed.startsWith("#")) return Room.findByAlias(Room.validateAlias(trimmed));

		return Room.find(trimmed);
	};

	static findByAlias(alias: string): Room | undefined {
		const row = database.connection.prepare(`
			SELECT room_identifier
			FROM room_aliases
			WHERE alias = ?
		`).get(alias) as unknown as { room_identifier: string } | undefined;

		return row ? Room.find(row.room_identifier) : undefined;
	};

	static create(options: RoomCreateOptions): Room {
		const creator = User.require(options.creatorIdentifier);
		const roomVersion = options.roomVersion ?? configuration.room.defaultVersion;

		if (!Event.isSupportedRoomVersion(roomVersion)) throw new ErrorResponse("Unsupported room version.", {
			errcode: ErrorCode.Forbidden
		});

		const alias = options.aliasLocalpart === undefined ? undefined : Room.buildAlias(options.aliasLocalpart);
		const preset = options.preset ?? (options.visibility === "public" ? "public_chat" : "private_chat");
		const createdAt = Date.now();
		const creationContent: Record<string, unknown> = {
			...options.creationContent,
			room_version: roomVersion
		};

		if (roomVersion !== "11" && roomVersion !== "12") creationContent.creator = creator.userIdentifier;

		const roomIdentifier = roomVersion === "12"
			? `!${Event.computeCreateEventReferenceHash(creator.userIdentifier, creationContent, createdAt).slice(1)}`
			: Room.generateIdentifier();

		const existingAliasRoom = alias === undefined ? undefined : Room.findByAlias(alias);
		if (alias !== undefined && existingAliasRoom && !Room.canReclaimAliasRoom(existingAliasRoom, creator.userIdentifier)) throw new ErrorResponse("This room alias is already in use.", {
			errcode: ErrorCode.RoomInUse
		});

		const invitedUsers = options.invite.map((userIdentifier) => User.ensure(userIdentifier));
		const powerLevelContent = Room.buildPowerLevelContent(creator.userIdentifier, roomVersion, creationContent.additional_creators, preset, invitedUsers.map((user) => user.userIdentifier), options.powerLevelContentOverride);

		database.transaction(() => {
			database.connection.prepare(`
				INSERT INTO rooms (room_identifier, creator, room_version, created_at, server_name, directory_visibility)
				VALUES (?, ?, ?, ?, ?, ?)
			`).run(roomIdentifier, creator.userIdentifier, roomVersion, createdAt, configuration.server.name, options.visibility);

			Event.create({
				roomIdentifier,
				sender: creator.userIdentifier,
				type: "m.room.create",
				stateKey: "",
				content: creationContent,
				originServerTs: createdAt
			});

			Event.create({
				roomIdentifier,
				sender: creator.userIdentifier,
				type: "m.room.member",
				stateKey: creator.userIdentifier,
				content: Room.membershipContent(creator, "join")
			});

			Event.create({
				roomIdentifier,
				sender: creator.userIdentifier,
				type: "m.room.power_levels",
				stateKey: "",
				content: powerLevelContent
			});

			Event.create({
				roomIdentifier,
				sender: creator.userIdentifier,
				type: "m.room.join_rules",
				stateKey: "",
				content: {
					join_rule: preset === "public_chat" ? "public" : "invite"
				}
			});

			Event.create({
				roomIdentifier,
				sender: creator.userIdentifier,
				type: "m.room.history_visibility",
				stateKey: "",
				content: {
					history_visibility: "shared"
				}
			});

			Event.create({
				roomIdentifier,
				sender: creator.userIdentifier,
				type: "m.room.guest_access",
				stateKey: "",
				content: {
					guest_access: preset === "public_chat" ? "can_join" : "forbidden"
				}
			});

			if (options.name !== undefined) {
				Event.create({
					roomIdentifier,
					sender: creator.userIdentifier,
					type: "m.room.name",
					stateKey: "",
					content: {
						name: options.name
					}
				});
			}

			if (options.topic !== undefined) {
				Event.create({
					roomIdentifier,
					sender: creator.userIdentifier,
					type: "m.room.topic",
					stateKey: "",
					content: {
						topic: options.topic
					}
				});
			}

			if (alias !== undefined) {
				Event.create({
					roomIdentifier,
					sender: creator.userIdentifier,
					type: "m.room.canonical_alias",
					stateKey: "",
					content: {
						alias
					}
				});

				database.connection.prepare(`
					INSERT INTO room_aliases (alias, room_identifier)
					VALUES (?, ?)
					ON CONFLICT (alias) DO UPDATE SET
						room_identifier = excluded.room_identifier
				`).run(alias, roomIdentifier);
			}

			for (const initialStateEvent of options.initialState) {
				if (initialStateEvent.type === "m.room.create" || initialStateEvent.type === "m.room.member") continue;

				Event.create({
					roomIdentifier,
					sender: creator.userIdentifier,
					type: initialStateEvent.type,
					stateKey: initialStateEvent.stateKey,
					content: initialStateEvent.content
				});
			}

			for (const invitedUser of invitedUsers) {
				if (invitedUser.userIdentifier === creator.userIdentifier) continue;

				const content: Record<string, unknown> = {
					membership: "invite"
				};

				if (options.isDirect) content.is_direct = true;

				Event.create({
					roomIdentifier,
					sender: creator.userIdentifier,
					type: "m.room.member",
					stateKey: invitedUser.userIdentifier,
					content
				});
			}
		});

		changeNotifier.notify();

		return Room.require(roomIdentifier);
	};

	static createRemote(roomIdentifier: string, creatorIdentifier: string, roomVersion: string, createdAt: number = Date.now(), fallbackServerName?: string): Room {
		const parsed = Identifiers.parseRoomIdentifier(roomIdentifier);

		if (!parsed) throw new ErrorResponse("Invalid room identifier.", {
			errcode: ErrorCode.InvalidParameter
		});

		const rawServerName = parsed.serverName ?? fallbackServerName ?? Identifiers.parseUserIdentifier(creatorIdentifier)?.serverName;

		if (!rawServerName) throw new ErrorResponse("Invalid room identifier.", {
			errcode: ErrorCode.InvalidParameter
		});

		let serverName: string;

		try {
			serverName = Identifiers.validateServerName(rawServerName);
		} catch (error) {
			throw new ErrorResponse("Invalid room identifier.", {
				errcode: ErrorCode.InvalidParameter,
				cause: error
			});
		}

		if (Identifiers.isLocalServer(serverName)) throw new ErrorResponse("This room belongs to the local server.", {
			errcode: ErrorCode.Forbidden
		});

		if (!Event.isSupportedRoomVersion(roomVersion)) throw new ErrorResponse("Unsupported room version.", {
			errcode: ErrorCode.Forbidden
		});

		const creator = User.ensure(creatorIdentifier);

		database.connection.prepare(`
			INSERT INTO rooms (room_identifier, creator, room_version, created_at, server_name)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT (room_identifier) DO NOTHING
		`).run(roomIdentifier, creator.userIdentifier, roomVersion, createdAt, serverName);

		return Room.require(roomIdentifier);
	};

	static join(room: Room, userIdentifier: string): Room {
		const user = User.require(userIdentifier);
		const membership = Room.membership(room.roomIdentifier, userIdentifier);

		if (membership?.membership === "join") return room;

		const content = Room.membershipContent(user, "join");
		const joinAuthorisation = Room.joinAuthorisation(room, userIdentifier);

		if (joinAuthorisation !== undefined) content.join_authorised_via_users_server = joinAuthorisation;

		Event.create({
			roomIdentifier: room.roomIdentifier,
			sender: userIdentifier,
			type: "m.room.member",
			stateKey: userIdentifier,
			content
		});

		return room;
	};

	static leave(room: Room, userIdentifier: string, reason?: string): Room {
		const membership = Room.membership(room.roomIdentifier, userIdentifier);

		if (membership === undefined || membership.membership === "leave") return room;

		const content: Record<string, unknown> = {
			membership: "leave"
		};

		if (reason !== undefined) content.reason = reason;

		Event.create({
			roomIdentifier: room.roomIdentifier,
			sender: userIdentifier,
			type: "m.room.member",
			stateKey: userIdentifier,
			content
		});

		// The last joined/invited member leaving abandons the room: free its aliases so they can be published on another room instead of staying reserved by an empty room forever.
		if (!Room.roomHasJoinedOrInvitedMember(room.roomIdentifier)) {
			database.connection.prepare("DELETE FROM room_aliases WHERE room_identifier = ?").run(room.roomIdentifier);
			changeNotifier.notify();
		}

		return room;
	};

	static invite(room: Room, senderIdentifier: string, targetIdentifier: string, reason?: string, isDirect: boolean = false): Room {
		const target = User.ensure(targetIdentifier);
		const content: Record<string, unknown> = {
			membership: "invite"
		};

		if (reason !== undefined) content.reason = reason;
		if (isDirect) content.is_direct = true;

		Event.create({
			roomIdentifier: room.roomIdentifier,
			sender: senderIdentifier,
			type: "m.room.member",
			stateKey: target.userIdentifier,
			content
		});

		return room;
	};

	static kick(room: Room, senderIdentifier: string, targetIdentifier: string, reason?: string): Room {
		const target = User.ensure(targetIdentifier);
		const content: Record<string, unknown> = {
			membership: "leave"
		};

		if (reason !== undefined) content.reason = reason;

		Event.create({
			roomIdentifier: room.roomIdentifier,
			sender: senderIdentifier,
			type: "m.room.member",
			stateKey: target.userIdentifier,
			content
		});

		return room;
	};

	static ban(room: Room, senderIdentifier: string, targetIdentifier: string, reason?: string): Room {
		const target = User.ensure(targetIdentifier);
		const content: Record<string, unknown> = {
			membership: "ban"
		};

		if (reason !== undefined) content.reason = reason;

		Event.create({
			roomIdentifier: room.roomIdentifier,
			sender: senderIdentifier,
			type: "m.room.member",
			stateKey: target.userIdentifier,
			content
		});

		return room;
	};

	static unban(room: Room, senderIdentifier: string, targetIdentifier: string, reason?: string): Room {
		const target = User.ensure(targetIdentifier);
		const content: Record<string, unknown> = {
			membership: "leave"
		};

		if (reason !== undefined) content.reason = reason;

		Event.create({
			roomIdentifier: room.roomIdentifier,
			sender: senderIdentifier,
			type: "m.room.member",
			stateKey: target.userIdentifier,
			content
		});

		return room;
	};

	static membership(roomIdentifier: string, userIdentifier: string): RoomMemberRow | undefined {
		const row = database.connection.prepare(`
			SELECT room_identifier, user_identifier, membership, event_identifier, display_name, avatar_url
			FROM room_members
			WHERE room_identifier = ? AND user_identifier = ?
		`).get(roomIdentifier, userIdentifier) as unknown as RoomMemberRow | undefined;

		return row;
	};

	static requireMembership(roomIdentifier: string, userIdentifier: string, membership: string): RoomMemberRow {
		const row = Room.membership(roomIdentifier, userIdentifier);

		if (!row || row.membership !== membership) throw new ErrorResponse("You are not allowed to access this room.", {
			errcode: ErrorCode.Forbidden
		});

		return row;
	};

	static members(roomIdentifier: string, membership?: string, notMembership?: string): Event[] {
		const conditions = ["m.room_identifier = ?"];
		const parameters: string[] = [roomIdentifier];

		if (membership !== undefined) {
			conditions.push("m.membership = ?");
			parameters.push(membership);
		}

		if (notMembership !== undefined) {
			conditions.push("m.membership != ?");
			parameters.push(notMembership);
		}

		const rows = database.connection.prepare(`
			SELECT e.event_identifier, e.room_identifier, e.sender, e.type, e.state_key, e.origin, e.origin_server_ts,
				e.content, e.prev_events, e.auth_events, e.depth, e.stream_ordering, e.redacts, e.unsigned,
				e.hashes, e.signatures
			FROM room_members m
			JOIN events e ON e.event_identifier = m.event_identifier
			WHERE ${conditions.join(" AND ")}
			ORDER BY m.user_identifier
		`).all(...parameters) as unknown as EventRow[];

		return rows.map((row) => Event.fromRow(row));
	};

	static joinedMembers(roomIdentifier: string): Record<string, Record<string, unknown>> {
		const rows = database.connection.prepare(`
			SELECT user_identifier, display_name, avatar_url
			FROM room_members
			WHERE room_identifier = ? AND membership = 'join'
			ORDER BY user_identifier
		`).all(roomIdentifier) as unknown as JoinedMemberRow[];

		const joined: Record<string, Record<string, unknown>> = {};

		for (const row of rows) {
			const information: Record<string, unknown> = {};

			if (row.display_name !== null) information.display_name = row.display_name;
			if (row.avatar_url !== null) information.avatar_url = row.avatar_url;

			joined[row.user_identifier] = information;
		}

		return joined;
	};

	static joinedMemberCount(roomIdentifier: string): number {
		const row = database.connection.prepare(`
			SELECT COUNT(*) AS count
			FROM room_members
			WHERE room_identifier = ? AND membership = 'join'
		`).get(roomIdentifier) as unknown as MembershipCountRow | undefined;

		return Number(row?.count ?? 0);
	};

	static joinedRoomIdentifiers(userIdentifier: string): string[] {
		const rows = database.connection.prepare(`
			SELECT room_identifier
			FROM room_members
			WHERE user_identifier = ? AND membership = 'join'
			ORDER BY room_identifier
		`).all(userIdentifier) as unknown as Array<{ room_identifier: string }>;

		return rows.map((row) => row.room_identifier);
	};

	// Profile changes must be reflected in every room's current m.room.member
	// state: clients read sender names/avatars from that state (and sync only
	// delivers the change when a new membership event is emitted).
	static updateMemberProfile(user: User): void {
		const rows = database.connection.prepare(`
			SELECT room_identifier, display_name, avatar_url
			FROM room_members
			WHERE user_identifier = ? AND membership = 'join'
			ORDER BY room_identifier
		`).all(user.userIdentifier) as unknown as Array<{
			room_identifier: string;
			display_name: string | null;
			avatar_url: string | null;
		}>;

		for (const row of rows) {
			if (row.display_name === user.displayName && row.avatar_url === user.avatarUrl) continue;

			Event.create({
				roomIdentifier: row.room_identifier,
				sender: user.userIdentifier,
				type: "m.room.member",
				stateKey: user.userIdentifier,
				content: Room.membershipContent(user, "join")
			});
		}
	};

	static invitedRoomIdentifiers(userIdentifier: string): string[] {
		const rows = database.connection.prepare(`
			SELECT room_identifier
			FROM room_members
			WHERE user_identifier = ? AND membership = 'invite'
			ORDER BY room_identifier
		`).all(userIdentifier) as unknown as Array<{ room_identifier: string }>;

		return rows.map((row) => row.room_identifier);
	};

	static leftRoomIdentifiers(userIdentifier: string): string[] {
		const rows = database.connection.prepare(`
			SELECT m.room_identifier
			FROM room_members m
			WHERE m.user_identifier = ? AND m.membership = 'leave'
				AND NOT EXISTS (
					SELECT 1
					FROM forgotten_rooms f
					WHERE f.user_identifier = m.user_identifier AND f.room_identifier = m.room_identifier
				)
			ORDER BY m.room_identifier
		`).all(userIdentifier) as unknown as Array<{ room_identifier: string }>;

		return rows.map((row) => row.room_identifier);
	};

	static forget(room: Room, userIdentifier: string): void {
		const membership = Room.membership(room.roomIdentifier, userIdentifier);

		if (membership !== undefined && membership.membership !== "leave") throw new ErrorResponse("You must leave the room before forgetting it.", {
			errcode: ErrorCode.Forbidden
		});

		database.connection.prepare(`
			INSERT INTO forgotten_rooms (user_identifier, room_identifier, forgotten_at)
			VALUES (?, ?, ?)
			ON CONFLICT (user_identifier, room_identifier) DO NOTHING
		`).run(userIdentifier, room.roomIdentifier, Date.now());

		changeNotifier.notify();
	};

	static aliases(roomIdentifier: string): string[] {
		const rows = database.connection.prepare(`
			SELECT alias
			FROM room_aliases
			WHERE room_identifier = ?
			ORDER BY alias
		`).all(roomIdentifier) as unknown as Array<{ alias: string }>;

		return rows.map((row) => row.alias);
	};

	private static roomHasJoinedOrInvitedMember(roomIdentifier: string): boolean {
		const row = database.connection.prepare(`
			SELECT COUNT(*) AS count
			FROM room_members
			WHERE room_identifier = ? AND membership IN ('join', 'invite')
		`).get(roomIdentifier) as unknown as MembershipCountRow | undefined;

		return Number(row?.count ?? 0) > 0;
	};

	// An alias left behind on an abandoned room (no joined/invited members) can be reclaimed by that room's creator: they can no longer delete it from inside the room because leaving it was required to abandon it, and the alias would otherwise stay reserved forever (rooms created before leave freed aliases).
	private static canReclaimAliasRoom(existingRoom: Room, userIdentifier: string): boolean {
		return existingRoom.creator === userIdentifier && !Room.roomHasJoinedOrInvitedMember(existingRoom.roomIdentifier);
	};

	static setAlias(alias: string, room: Room, userIdentifier: string): void {
		Room.requireAliasPermission(room, userIdentifier);

		const existing = Room.findByAlias(alias);

		if (existing && existing.roomIdentifier !== room.roomIdentifier && !Room.canReclaimAliasRoom(existing, userIdentifier)) throw new ErrorResponse("This room alias is already in use.", {
			errcode: ErrorCode.RoomInUse
		});

		database.connection.prepare(`
			INSERT INTO room_aliases (alias, room_identifier)
			VALUES (?, ?)
			ON CONFLICT (alias) DO UPDATE SET
				room_identifier = excluded.room_identifier
		`).run(alias, room.roomIdentifier);

		changeNotifier.notify();
	};

	static deleteAlias(alias: string, room: Room, userIdentifier: string): void {
		Room.requireAliasPermission(room, userIdentifier);

		const existing = Room.findByAlias(alias);

		if (!existing || existing.roomIdentifier !== room.roomIdentifier) throw new ErrorResponse("Room alias not found.", {
			errcode: ErrorCode.NotFound
		});

		database.connection.prepare("DELETE FROM room_aliases WHERE alias = ?").run(alias);

		changeNotifier.notify();
	};

	static directoryVisibility(roomIdentifier: string): "public" | "private" {
		const room = Room.find(roomIdentifier);

		if (!room) throw new ErrorResponse("Room not found.", {
			errcode: ErrorCode.NotFound
		});

		return room.directoryVisibility;
	};

	static setDirectoryVisibility(room: Room, userIdentifier: string, visibility: "public" | "private"): void {
		if (room.isRemote) throw new ErrorResponse("Room not found.", {
			errcode: ErrorCode.NotFound
		});

		Room.requireDirectoryVisibilityPermission(room, userIdentifier);

		database.connection.prepare("UPDATE rooms SET directory_visibility = ? WHERE room_identifier = ?").run(visibility, room.roomIdentifier);

		changeNotifier.notify();
	};

	static listPublic(options: PublicRoomOptions): Record<string, unknown> {
		const offset = options.since === undefined ? 0 : Number(options.since);

		if (!Number.isSafeInteger(offset) || offset < 0) throw new ErrorResponse("Invalid public rooms position.", {
			errcode: ErrorCode.UnknownPosition
		});

		const rows = database.connection.prepare(`
			SELECT r.room_identifier, r.creator, r.room_version, r.created_at, r.server_name, r.directory_visibility
			FROM rooms r
			WHERE r.directory_visibility = 'public' AND r.server_name = ?
			ORDER BY r.room_identifier
		`).all(configuration.server.name) as unknown as RoomRow[];

		const needle = options.searchTerm?.trim().toLowerCase();
		const allRooms = rows.map((row) => Room.publicInformation(Room.fromRow(row)));
		const filtered = needle && needle !== ""
			? allRooms.filter((info) => {
				const name = typeof info.name === "string" ? info.name.toLowerCase() : "";
				const topic = typeof info.topic === "string" ? info.topic.toLowerCase() : "";
				const alias = typeof info.canonical_alias === "string" ? info.canonical_alias.toLowerCase() : "";

				return name.includes(needle) || topic.includes(needle) || alias.includes(needle);
			})
			: allRooms;

		const total = filtered.length;
		const chunk = filtered.slice(offset, offset + options.limit);
		const nextOffset = offset + chunk.length;

		const response: Record<string, unknown> = {
			chunk,
			total_room_count_estimate: total
		};

		if (nextOffset < total) response.next_batch = String(nextOffset);

		return response;
	};

	static hierarchy(options: HierarchyOptions): Record<string, unknown> {
		const information = new Map<string, Record<string, unknown> | null>();

		const build = (roomIdentifier: string): Record<string, unknown> | null => {
			if (information.has(roomIdentifier)) return information.get(roomIdentifier) ?? null;

			const value = Room.hierarchyInformation(roomIdentifier, options.userIdentifier);

			information.set(roomIdentifier, value);

			return value;
		};

		if (build(options.roomIdentifier) === null) throw new ErrorResponse("You are not allowed to view this room.", {
			errcode: ErrorCode.Forbidden
		});

		const rooms: Array<Record<string, unknown>> = [];
		const visited = new Set<string>();

		const visit = (roomIdentifier: string, depth: number): void => {
			if (visited.has(roomIdentifier)) return;

			const value = build(roomIdentifier);

			if (value === null) return;

			visited.add(roomIdentifier);
			rooms.push(value);

			if (depth >= options.maxDepth) return;

			const spaces: string[] = [];
			const children: string[] = [];

			for (const childIdentifier of Room.hierarchyChildIdentifiers(roomIdentifier, options.suggestedOnly)) {
				const child = build(childIdentifier);

				if (child === null) continue;

				if (child.room_type === "m.space") spaces.push(childIdentifier);
				else children.push(childIdentifier);
			}

			// Depth-first traversal: child spaces are walked before their siblings.
			for (const identifier of spaces) visit(identifier, depth + 1);
			for (const identifier of children) visit(identifier, depth + 1);
		};

		visit(options.roomIdentifier, 0);

		const end = options.offset + options.limit;
		const response: Record<string, unknown> = {
			rooms: rooms.slice(options.offset, end)
		};

		if (end < rooms.length) response.next_batch = String(end);

		return response;
	};

	static federationHierarchy(roomIdentifier: string, originServerName: string, suggestedOnly: boolean): Record<string, unknown> | null {
		const rootInformation = Room.federationHierarchyInformation(roomIdentifier, originServerName);

		if (!rootInformation) return null;

		const state = Event.state(roomIdentifier);
		const children: Array<Record<string, unknown>> = [];
		const inaccessibleChildren: string[] = [];

		for (const childIdentifier of Room.hierarchyChildIdentifiers(roomIdentifier, suggestedOnly)) {
			const childInformation = Room.federationHierarchyInformation(childIdentifier, originServerName);

			if (childInformation) children.push(childInformation);
			else inaccessibleChildren.push(childIdentifier);
		}

		return {
			room: {
				...rootInformation,
				children_state: Room.hierarchyChildrenState(state, suggestedOnly)
			},
			children,
			inaccessible_children: inaccessibleChildren
		};
	};

	private static federationHierarchyInformation(roomIdentifier: string, originServerName: string): Record<string, unknown> | null {
		const room = Room.find(roomIdentifier);

		if (!room) return null;
		if (!FederationOutbox.isDestinationAllowed(roomIdentifier, originServerName)) return null;

		const state = Event.state(roomIdentifier);
		const joinRulesEvent = state.get(Event.stateIdentifier("m.room.join_rules", ""));
		const joinRule = typeof joinRulesEvent?.content.join_rule === "string" ? joinRulesEvent.content.join_rule : "invite";
		const allowedRoomIdentifiers = Room.allowedRoomIdentifiers(joinRulesEvent);
		const historyVisibility = state.get(Event.stateIdentifier("m.room.history_visibility", ""))?.content.history_visibility;
		const hasOriginMember = (candidateRoomIdentifier: string): boolean => (
			[...Room.members(candidateRoomIdentifier, "join"), ...Room.members(candidateRoomIdentifier, "invite")]
				.some((event) => event.stateKey !== null && Identifiers.parseUserIdentifier(event.stateKey)?.serverName === originServerName)
		);

		const visible = hasOriginMember(roomIdentifier)
			|| joinRule === "public"
			|| joinRule === "knock"
			|| joinRule === "knock_restricted"
			|| historyVisibility === "world_readable"
			|| allowedRoomIdentifiers.some((allowedRoomIdentifier) => hasOriginMember(allowedRoomIdentifier));

		if (!visible) return null;

		const information = Room.publicInformation(room);
		const createEvent = state.get(Event.stateIdentifier("m.room.create", ""));
		const encryptionEvent = state.get(Event.stateIdentifier("m.room.encryption", ""));
		const roomType = createEvent?.content.type;
		const encryption = encryptionEvent?.content.algorithm;

		information.join_rule = joinRule;

		if (typeof roomType === "string") information.room_type = roomType;
		if (typeof encryption === "string") information.encryption = encryption;
		if (allowedRoomIdentifiers.length > 0) information.allowed_room_ids = allowedRoomIdentifiers;

		return information;
	};

	static hierarchyChildIdentifiers(roomIdentifier: string, suggestedOnly: boolean): string[] {
		const children: Array<{ roomIdentifier: string; order: string }> = [];

		for (const event of Event.state(roomIdentifier).values()) {
			if (event.type !== "m.space.child" || event.stateKey === null) continue;

			const via = event.content.via;

			if (!Array.isArray(via) || via.length === 0) continue;
			if (suggestedOnly && event.content.suggested !== true) continue;

			children.push({
				roomIdentifier: event.stateKey,
				order: typeof event.content.order === "string" ? event.content.order : `${event.originServerTs}|${event.stateKey}`
			});
		}

		children.sort((left, right) => left.order.localeCompare(right.order) || left.roomIdentifier.localeCompare(right.roomIdentifier));

		return children.map((child) => child.roomIdentifier);
	};

	private static hierarchyInformation(roomIdentifier: string, userIdentifier: string): Record<string, unknown> | null {
		const room = Room.find(roomIdentifier);

		if (!room) return null;

		const membership = Room.membership(roomIdentifier, userIdentifier);

		if (membership?.membership === "ban") return null;

		const state = Event.state(roomIdentifier);
		const joinRulesEvent = state.get(Event.stateIdentifier("m.room.join_rules", ""));
		const joinRule = typeof joinRulesEvent?.content.join_rule === "string" ? joinRulesEvent.content.join_rule : "invite";
		const allowedRoomIdentifiers = Room.allowedRoomIdentifiers(joinRulesEvent);
		const historyVisibility = state.get(Event.stateIdentifier("m.room.history_visibility", ""))?.content.history_visibility;

		const visible = membership?.membership === "join"
			|| membership?.membership === "invite"
			|| joinRule === "public"
			|| joinRule === "knock"
			|| joinRule === "knock_restricted"
			|| historyVisibility === "world_readable"
			|| allowedRoomIdentifiers.some((allowedRoomIdentifier) => {
				const allowedMembership = Room.membership(allowedRoomIdentifier, userIdentifier);

				return allowedMembership?.membership === "join" || allowedMembership?.membership === "invite";
			});

		if (!visible) return null;

		const information = Room.publicInformation(room);
		const createEvent = state.get(Event.stateIdentifier("m.room.create", ""));
		const encryptionEvent = state.get(Event.stateIdentifier("m.room.encryption", ""));
		const roomType = createEvent?.content.type;
		const encryption = encryptionEvent?.content.algorithm;

		information.join_rule = joinRule;
		information.room_version = room.roomVersion;

		if (typeof roomType === "string") information.room_type = roomType;
		if (typeof encryption === "string") information.encryption = encryption;
		if (allowedRoomIdentifiers.length > 0) information.allowed_room_ids = allowedRoomIdentifiers;

		information.children_state = Room.hierarchyChildrenState(state);

		return information;
	};

	private static hierarchyChildrenState(state: Map<string, Event>, suggestedOnly: boolean = false): Array<Record<string, unknown>> {
		const children: Array<Record<string, unknown>> = [];

		for (const event of state.values()) {
			if (event.type !== "m.space.child" || event.stateKey === null) continue;

			const via = event.content.via;

			if (!Array.isArray(via) || via.length === 0) continue;
			if (suggestedOnly && event.content.suggested !== true) continue;

			children.push({
				type: event.type,
				state_key: event.stateKey,
				content: event.content,
				sender: event.sender,
				origin_server_ts: event.originServerTs
			});
		}

		return children;
	};

	private static allowedRoomIdentifiers(joinRulesEvent: Event | undefined): string[] {
		const allow = joinRulesEvent?.content.allow;

		if (!Array.isArray(allow)) return [];

		const identifiers: string[] = [];

		for (const entry of allow) {
			if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;

			const record = entry as Record<string, unknown>;

			if (record.type === "m.room_membership" && typeof record.room_id === "string") identifiers.push(record.room_id);
		}

		return identifiers;
	};


	static generateIdentifier(): string {
		return Identifiers.buildRoomIdentifier(randomBytes(configuration.room.identifierBytes).toString("base64url"), configuration.server.name);
	};

	static buildAlias(localpart: string): string {
		return Identifiers.buildAlias(Room.validateAliasLocalpart(localpart), configuration.server.name);
	};

	static validateAliasLocalpart(value: unknown): string {
		if (typeof value !== "string") throw new ErrorResponse("The room alias must be a string.", {
			errcode: ErrorCode.InvalidParameter
		});

		const localpart = value.trim().toLowerCase();

		if (!configuration.room.aliasPattern.test(localpart)) throw new ErrorResponse("The room alias contains invalid characters or has an invalid length.", {
			errcode: ErrorCode.InvalidParameter
		});

		return localpart;
	};

	static parseAlias(value: unknown): { alias: string; localpart: string; serverName: string } {
		if (typeof value !== "string") throw new ErrorResponse("The room alias must be a string.", {
			errcode: ErrorCode.InvalidParameter
		});

		const alias = value.trim();

		if (alias.length > configuration.room.maximumAliasLength) throw new ErrorResponse("The room alias is too long.", {
			errcode: ErrorCode.InvalidParameter
		});

		const parsed = Identifiers.parseAlias(alias);

		if (!parsed) throw new ErrorResponse("Invalid room alias.", {
			errcode: ErrorCode.InvalidParameter
		});

		return {
			alias: Identifiers.buildAlias(parsed.localpart, parsed.serverName),
			localpart: parsed.localpart,
			serverName: parsed.serverName
		};
	};

	static validateAlias(value: unknown): string {
		const parsed = Room.parseAlias(value);

		if (!Identifiers.isLocalServer(parsed.serverName)) throw new ErrorResponse("The room alias belongs to another server.", {
			errcode: ErrorCode.InvalidParameter
		});

		Room.validateAliasLocalpart(parsed.localpart);

		return Identifiers.buildAlias(parsed.localpart, configuration.server.name);
	};

	get isRemote(): boolean {
		return this.serverName !== configuration.server.name;
	};

	static validateName(value: unknown): string {
		if (typeof value !== "string" || value.length > configuration.room.maximumNameLength) throw new ErrorResponse("Invalid room name.", {
			errcode: ErrorCode.InvalidParameter
		});

		return value;
	};

	static validateTopic(value: unknown): string {
		if (typeof value !== "string" || value.length > configuration.room.maximumTopicLength) throw new ErrorResponse("Invalid room topic.", {
			errcode: ErrorCode.InvalidParameter
		});

		return value;
	};

	private static publicInformation(room: Room): Record<string, unknown> {
		const state = Event.state(room.roomIdentifier);
		const nameEvent = state.get(Event.stateIdentifier("m.room.name", ""));
		const topicEvent = state.get(Event.stateIdentifier("m.room.topic", ""));
		const avatarEvent = state.get(Event.stateIdentifier("m.room.avatar", ""));
		const canonicalAliasEvent = state.get(Event.stateIdentifier("m.room.canonical_alias", ""));
		const historyVisibilityEvent = state.get(Event.stateIdentifier("m.room.history_visibility", ""));
		const guestAccessEvent = state.get(Event.stateIdentifier("m.room.guest_access", ""));

		const name = nameEvent?.content.name;
		const topic = topicEvent?.content.topic;
		const avatarUrl = avatarEvent?.content.url;
		const canonicalAlias = canonicalAliasEvent?.content.alias;
		const historyVisibility = historyVisibilityEvent?.content.history_visibility;
		const guestAccess = guestAccessEvent?.content.guest_access;

		const information: Record<string, unknown> = {
			room_id: room.roomIdentifier,
			num_joined_members: Room.joinedMemberCount(room.roomIdentifier),
			world_readable: historyVisibility === "world_readable",
			guest_can_join: guestAccess === "can_join"
		};

		if (typeof name === "string") information.name = name;
		else if (typeof canonicalAlias === "string") information.name = canonicalAlias;

		if (typeof topic === "string") information.topic = topic;
		if (typeof avatarUrl === "string") information.avatar_url = avatarUrl;
		if (typeof canonicalAlias === "string") information.canonical_alias = canonicalAlias;

		const createEvent = state.get(Event.stateIdentifier("m.room.create", ""));
		const roomType = createEvent?.content.type;
		if (typeof roomType === "string") information.room_type = roomType;

		return information;
	};

	private static requireDirectoryVisibilityPermission(room: Room, userIdentifier: string): void {
		Room.requireMembership(room.roomIdentifier, userIdentifier, "join");

		if (room.creator === userIdentifier) return;

		const state = Event.state(room.roomIdentifier);
		const powerLevels = Event.getPowerLevels(state, room.creator);
		const senderPowerLevel = Event.powerLevelOf(powerLevels, userIdentifier);
		const requiredPowerLevel = powerLevels.events["m.room.canonical_alias"] ?? powerLevels.stateDefault;

		if (senderPowerLevel < requiredPowerLevel) throw new ErrorResponse("You lack the power level required to manage room visibility.", {
			errcode: ErrorCode.Forbidden
		});
	};

	private static requireAliasPermission(room: Room, userIdentifier: string): void {
		Room.requireMembership(room.roomIdentifier, userIdentifier, "join");

		const state = Event.state(room.roomIdentifier);
		const powerLevels = Event.getPowerLevels(state, room.creator);
		const senderPowerLevel = Event.powerLevelOf(powerLevels, userIdentifier);
		const requiredPowerLevel = powerLevels.events["m.room.canonical_alias"] ?? powerLevels.stateDefault;

		if (senderPowerLevel < requiredPowerLevel) throw new ErrorResponse("You lack the power level required to manage room aliases.", {
			errcode: ErrorCode.Forbidden
		});
	};

	private static joinAuthorisation(room: Room, userIdentifier: string): string | undefined {
		const state = Event.state(room.roomIdentifier);
		const joinRulesEvent = state.get(Event.stateIdentifier("m.room.join_rules", ""));

		if (joinRulesEvent?.content.join_rule !== "restricted") return undefined;

		const allowed = Room.allowedRoomIdentifiers(joinRulesEvent).some((allowedRoomIdentifier) => {
			const membership = Room.membership(allowedRoomIdentifier, userIdentifier);

			return membership?.membership === "join" || membership?.membership === "invite";
		});

		if (!allowed) return undefined;

		const powerLevels = Event.getPowerLevels(state, room.creator);
		const candidates = [
			room.creator,
			...Room.members(room.roomIdentifier, "join").map((event) => event.stateKey).filter((stateKey): stateKey is string => stateKey !== null)
		];

		return candidates.find((candidate) => Event.powerLevelOf(powerLevels, candidate) >= powerLevels.invite);
	};

	private static membershipContent(user: User, membership: string): Record<string, unknown> {
		const content: Record<string, unknown> = {
			membership
		};

		if (user.displayName !== null) content.displayname = user.displayName;
		if (user.avatarUrl !== null) content.avatar_url = user.avatarUrl;

		return content;
	};

	private static buildPowerLevelContent(creatorIdentifier: string, roomVersion: string, additionalCreators: unknown, preset: string, invitedIdentifiers: readonly string[], override?: Record<string, unknown>): Record<string, unknown> {
		const creators = new Set<string>([creatorIdentifier]);

		if (roomVersion === "12" && Array.isArray(additionalCreators)) {
			for (const creator of additionalCreators) if (typeof creator === "string") creators.add(creator);
		}

		const users: Record<string, number> = {};

		if (roomVersion !== "12") users[creatorIdentifier] = 100;

		if (preset === "trusted_private_chat") {
			for (const invitedIdentifier of invitedIdentifiers) {
				if (roomVersion === "12" && creators.has(invitedIdentifier)) continue;

				users[invitedIdentifier] = 100;
			}
		}

		const content: Record<string, unknown> = {
			ban: configuration.room.powerLevels.ban,
			events: {
				...configuration.room.powerLevels.events
			},
			events_default: configuration.room.powerLevels.eventsDefault,
			invite: configuration.room.powerLevels.invite,
			kick: configuration.room.powerLevels.kick,
			redact: configuration.room.powerLevels.redact,
			state_default: configuration.room.powerLevels.stateDefault,
			users,
			users_default: configuration.room.powerLevels.usersDefault
		};

		if (override === undefined) return content;

		const merged: Record<string, unknown> = {
			...content,
			...override
		};

		if (typeof override.users === "object" && override.users !== null && !Array.isArray(override.users)) merged.users = {
			...users,
			...override.users
		};

		if (typeof override.events === "object" && override.events !== null && !Array.isArray(override.events)) merged.events = {
			...content.events as Record<string, unknown>,
			...override.events
		};

		const mergedUsers = merged.users;

		if (roomVersion !== "12" && typeof mergedUsers === "object" && mergedUsers !== null && !Array.isArray(mergedUsers)) (mergedUsers as Record<string, unknown>)[creatorIdentifier] = 100;

		Event.validatePowerLevelsShape(merged, 100);

		return merged;
	};
};