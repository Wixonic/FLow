import type { Migration } from "../migration.ts";

interface RoomTagRow {
	user_identifier: string;
	room_identifier: string;
	tag: string;
	content: string;
};

interface StreamRow {
	value: number;
};

// Room tags written before this migration only exist in room_tags, which the
// classic /sync never emits. Backfill the "m.tag" room account data mirror so
// they appear in (initial and incremental) classic syncs, each with a fresh
// stream ordering like RoomAccountData.set allocates.
export const migration0011: Migration = {
	version: 11,
	name: "room-tags-account-data",
	filePath: import.meta.filename,
	up(database) {
		const rows = database.prepare(`
			SELECT user_identifier, room_identifier, tag, content
			FROM room_tags
			ORDER BY user_identifier, room_identifier, tag
		`).all() as unknown as RoomTagRow[];

		const grouped = new Map<string, { userIdentifier: string; roomIdentifier: string; tags: Record<string, unknown> }>();

		for (const row of rows) {
			const key = `${row.user_identifier}\u0000${row.room_identifier}`;
			let group = grouped.get(key);

			if (!group) {
				group = {
					userIdentifier: row.user_identifier,
					roomIdentifier: row.room_identifier,
					tags: {}
				};
				grouped.set(key, group);
			}

			const content: unknown = JSON.parse(row.content);

			if (typeof content !== "object" || content === null || Array.isArray(content)) throw new Error("Stored room tag content is not an object.");

			group.tags[row.tag] = content;
		}

		const nextStreamOrdering = database.prepare("UPDATE stream SET value = value + 1 WHERE name = 'global' RETURNING value");
		const setAccountData = database.prepare(`
			INSERT INTO room_account_data (user_identifier, room_identifier, type, content, stream_ordering)
			VALUES (?, ?, 'm.tag', ?, ?)
			ON CONFLICT (user_identifier, room_identifier, type) DO UPDATE SET
				content = excluded.content,
				stream_ordering = excluded.stream_ordering
		`);

		for (const group of grouped.values()) {
			const row = nextStreamOrdering.get() as unknown as StreamRow | undefined;

			if (!row) throw new Error("The global stream row is missing.");

			setAccountData.run(group.userIdentifier, group.roomIdentifier, JSON.stringify({
				tags: group.tags
			}), Number(row.value));
		}
	}
};
