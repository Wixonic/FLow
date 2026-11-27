import { changeNotifier } from "../lib/change-notifier.ts";
import { database } from "../lib/database.ts";
import { parseStoredJsonObject } from "../lib/json.ts";
import { stream } from "../lib/stream.ts";

export interface RoomAccountDataEvent {
	type: string;
	content: Record<string, unknown>;
};

interface RoomAccountDataRow {
	type: string;
	content: string;
	stream_ordering: number;
};

export class RoomAccountData {
	static get(userIdentifier: string, roomIdentifier: string, type: string): Record<string, unknown> | undefined {
		const row = database.connection.prepare(`
			SELECT type, content, stream_ordering
			FROM room_account_data
			WHERE user_identifier = ? AND room_identifier = ? AND type = ?
		`).get(userIdentifier, roomIdentifier, type) as unknown as RoomAccountDataRow | undefined;

		if (!row) return undefined;

		return parseStoredJsonObject(row.content);
	};

	static set(userIdentifier: string, roomIdentifier: string, type: string, content: Record<string, unknown>): number {
		const streamOrdering = database.transaction(() => {
			const nextStreamOrdering = stream.next();

			database.connection.prepare(`
				INSERT INTO room_account_data (user_identifier, room_identifier, type, content, stream_ordering)
				VALUES (?, ?, ?, ?, ?)
				ON CONFLICT (user_identifier, room_identifier, type) DO UPDATE SET
					content = excluded.content,
					stream_ordering = excluded.stream_ordering
			`).run(userIdentifier, roomIdentifier, type, JSON.stringify(content), nextStreamOrdering);

			return nextStreamOrdering;
		});

		changeNotifier.notify();

		return streamOrdering;
	};

	static list(userIdentifier: string, roomIdentifier: string, sinceExclusive: number | undefined, untilInclusive: number): RoomAccountDataEvent[] {
		const rows = sinceExclusive === undefined
			? database.connection.prepare(`
				SELECT type, content, stream_ordering
				FROM room_account_data
				WHERE user_identifier = ? AND room_identifier = ? AND stream_ordering <= ?
				ORDER BY stream_ordering
			`).all(userIdentifier, roomIdentifier, untilInclusive) as unknown as RoomAccountDataRow[]
			: database.connection.prepare(`
				SELECT type, content, stream_ordering
				FROM room_account_data
				WHERE user_identifier = ? AND room_identifier = ? AND stream_ordering > ? AND stream_ordering <= ?
				ORDER BY stream_ordering
			`).all(userIdentifier, roomIdentifier, sinceExclusive, untilInclusive) as unknown as RoomAccountDataRow[];

		return rows.map((row) => ({
			type: row.type,
			content: parseStoredJsonObject(row.content)
		}));
	};
};