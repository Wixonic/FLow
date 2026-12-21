import { ErrorCode } from "../../shared/error.ts";

import { configuration } from "../config.ts";
import { changeNotifier } from "../lib/change-notifier.ts";
import { database } from "../lib/database.ts";
import { parseStoredJsonObject } from "../lib/json.ts";
import { ErrorResponse } from "../lib/route.ts";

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

		database.connection.prepare(`
			INSERT INTO room_tags (user_identifier, room_identifier, tag, content)
			VALUES (?, ?, ?, ?)
			ON CONFLICT (user_identifier, room_identifier, tag) DO UPDATE SET
				content = excluded.content
		`).run(userIdentifier, roomIdentifier, tag, JSON.stringify(content));

		changeNotifier.notify();
	};

	static delete(userIdentifier: string, roomIdentifier: string, tag: string): void {
		Tag.validate(tag);

		database.connection.prepare(`
			DELETE FROM room_tags
			WHERE user_identifier = ? AND room_identifier = ? AND tag = ?
		`).run(userIdentifier, roomIdentifier, tag);

		changeNotifier.notify();
	};

	static validate(value: unknown): string {
		if (typeof value !== "string" || !tagPattern.test(value) || value.length > configuration.room.maximumTagLength) throw new ErrorResponse("Invalid tag.", {
			errcode: ErrorCode.InvalidParameter
		});

		return value;
	};
};