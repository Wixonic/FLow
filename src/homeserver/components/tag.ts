import { ErrorCode } from "../../shared/error.ts";

import { configuration } from "../config.ts";
import { database } from "../lib/database.ts";
import { parseStoredJsonObject } from "../lib/json.ts";
import { ErrorResponse } from "../lib/route.ts";

import { RoomAccountData } from "./room-account-data.ts";

interface TagRow {
	tag: string;
	content: string;
};

const tagPattern = /^[^\s\u0000]{1,255}$/;

export class Tag {
	static list(userIdentifier: string, roomIdentifier: string): Record<string, Record<string, unknown>> {
		const rows = database.connection.prepare(`
			SELECT tag, content
			FROM room_tags
			WHERE user_identifier = ? AND room_identifier = ?
			ORDER BY tag
		`).all(userIdentifier, roomIdentifier) as unknown as TagRow[];

		const tags: Record<string, Record<string, unknown>> = {};

		for (const row of rows) tags[row.tag] = parseStoredJsonObject(row.content);

		return tags;
	};

	static set(userIdentifier: string, roomIdentifier: string, tag: string, content: Record<string, unknown>): void {
		Tag.validate(tag);

		database.transaction(() => {
			database.connection.prepare(`
				INSERT INTO room_tags (user_identifier, room_identifier, tag, content)
				VALUES (?, ?, ?, ?)
				ON CONFLICT (user_identifier, room_identifier, tag) DO UPDATE SET
					content = excluded.content
			`).run(userIdentifier, roomIdentifier, tag, JSON.stringify(content));

			Tag.syncAccountData(userIdentifier, roomIdentifier);
		});
	};

	static delete(userIdentifier: string, roomIdentifier: string, tag: string): void {
		Tag.validate(tag);

		database.transaction(() => {
			database.connection.prepare(`
				DELETE FROM room_tags
				WHERE user_identifier = ? AND room_identifier = ? AND tag = ?
			`).run(userIdentifier, roomIdentifier, tag);

			Tag.syncAccountData(userIdentifier, roomIdentifier);
		});
	};

	// Classic /sync only emits room account data, so mirror the canonical room_tags
	// into an "m.tag" room account data event (with its own stream ordering, which
	// also covers deletion via an empty tags object). Sliding sync filters "m.tag"
	// out of room account data and synthesizes it from room_tags instead.
	private static syncAccountData(userIdentifier: string, roomIdentifier: string): void {
		RoomAccountData.set(userIdentifier, roomIdentifier, "m.tag", {
			tags: Tag.list(userIdentifier, roomIdentifier)
		});
	};

	static validate(value: unknown): string {
		if (typeof value !== "string" || !tagPattern.test(value) || value.length > configuration.room.maximumTagLength) throw new ErrorResponse("Invalid tag.", {
			errcode: ErrorCode.InvalidParameter
		});

		return value;
	};
};