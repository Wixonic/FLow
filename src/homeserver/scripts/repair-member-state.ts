import { User } from "../components/user.ts";
import { database } from "../lib/database.ts";
import { Identifiers } from "../lib/identifiers.ts";
import { parseStoredJsonObject } from "../lib/json.ts";

// State resolution used to drop m.room.member entries for v12
// additional creators (see Event.checkMembershipAuth), deleting them
// from room_state/room_members while their events remained in the
// timeline. This re-points room_state (and room_members) at the latest
// member event already stored for a user, without creating any event.
// Connected clients pick the membership back up on their next initial
// sync (reload/reconnect); run with the server stopped or expect
// clients to reload afterwards.

interface ScriptOptions {
	dryRun: boolean;
	roomIdentifier?: string;
	userIdentifier?: string;
};

const parseArguments = (): ScriptOptions => {
	const options: ScriptOptions = { dryRun: false };

	for (const argument of process.argv.slice(2)) {
		switch (argument) {
			case "--dry-run":
				options.dryRun = true;
				break;
			default:
				if (argument.startsWith("--")) throw new Error(`Unknown option "${argument}". Usage: repair-member-state <roomId> <userId> [--dry-run]`);
				if (options.roomIdentifier === undefined) options.roomIdentifier = argument;
				else if (options.userIdentifier === undefined) options.userIdentifier = argument;
				else throw new Error(`Unexpected argument "${argument}". Usage: repair-member-state <roomId> <userId> [--dry-run]`);
		}
	}

	if (options.roomIdentifier === undefined || options.userIdentifier === undefined) {
		throw new Error("Usage: repair-member-state <roomId> <userId> [--dry-run]");
	}

	return options;
};

interface MemberEventRow {
	event_identifier: string;
	content: string;
	stream_ordering: number;
};

interface RoomStateRow {
	event_identifier: string;
};

const main = (): void => {
	const options = parseArguments();
	const roomIdentifier = options.roomIdentifier!;
	const userIdentifier = options.userIdentifier!;

	if (!Identifiers.parseRoomIdentifier(roomIdentifier)) throw new Error(`Invalid room identifier "${roomIdentifier}".`);
	if (!Identifiers.parseUserIdentifier(userIdentifier)) throw new Error(`Invalid user identifier "${userIdentifier}".`);

	const apply = (): string => {
		const latest = database.connection.prepare(`
			SELECT event_identifier, content, stream_ordering
			FROM events
			WHERE room_identifier = ? AND type = 'm.room.member' AND state_key = ?
			ORDER BY stream_ordering DESC
			LIMIT 1
		`).get(roomIdentifier, userIdentifier) as unknown as MemberEventRow | undefined;

		if (!latest) throw new Error(`No m.room.member event for "${userIdentifier}" in "${roomIdentifier}".`);

		const current = database.connection.prepare(`
			SELECT event_identifier
			FROM room_state
			WHERE room_identifier = ? AND type = 'm.room.member' AND state_key = ?
		`).get(roomIdentifier, userIdentifier) as unknown as RoomStateRow | undefined;

		if (current?.event_identifier === latest.event_identifier) {
			return `already consistent: room_state and the latest member event agree (${latest.event_identifier})`;
		}

		const content = parseStoredJsonObject(latest.content);
		const membership = typeof content.membership === "string" ? content.membership : "leave";
		const displayName = typeof content.displayname === "string" ? content.displayname : null;
		const avatarUrl = typeof content.avatar_url === "string" ? content.avatar_url : null;

		if (!options.dryRun) {
			// room_members references users: remote members may not have
			// a users row yet (e.g. only seen through timeline events).
			const parsed = Identifiers.parseUserIdentifier(userIdentifier);

			if (parsed && !Identifiers.isLocalServer(parsed.serverName)) User.ensureRemote(userIdentifier);

			database.connection.prepare(`
				INSERT INTO room_state (room_identifier, type, state_key, event_identifier)
				VALUES (?, 'm.room.member', ?, ?)
				ON CONFLICT (room_identifier, type, state_key) DO UPDATE SET
					event_identifier = excluded.event_identifier
			`).run(roomIdentifier, userIdentifier, latest.event_identifier);

			database.connection.prepare(`
				INSERT INTO room_members (room_identifier, user_identifier, membership, event_identifier, display_name, avatar_url)
				VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT (room_identifier, user_identifier) DO UPDATE SET
					membership = excluded.membership,
					event_identifier = excluded.event_identifier,
					display_name = excluded.display_name,
					avatar_url = excluded.avatar_url
			`).run(roomIdentifier, userIdentifier, membership, latest.event_identifier, displayName, avatarUrl);

			if (membership !== "leave") database.connection.prepare(`
				DELETE FROM forgotten_rooms
				WHERE user_identifier = ? AND room_identifier = ?
			`).run(userIdentifier, roomIdentifier);
		}

		return `${options.dryRun ? "would repair" : "repaired"}: membership "${membership}" from event ${latest.event_identifier} (stream ordering ${latest.stream_ordering})`;
	};

	const summary = options.dryRun ? apply() : database.transaction(apply);
	console.log(`${options.dryRun ? "[dry-run] " : ""}${summary}.`);
};

try {
	main();
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
} finally {
	database.close();
};
