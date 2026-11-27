import { randomBytes } from "node:crypto";

import { database } from "../lib/database.ts";
import { parseStoredJsonObject } from "../lib/json.ts";

interface FilterRow {
	content: string;
};

export class Filter {
	static create(userIdentifier: string, content: Record<string, unknown>): string {
		const filterIdentifier = randomBytes(16).toString("hex");

		database.connection.prepare("INSERT INTO filters (user_identifier, filter_identifier, content) VALUES (?, ?, ?)").run(
			userIdentifier,
			filterIdentifier,
			JSON.stringify(content)
		);

		return filterIdentifier;
	};

	static find(userIdentifier: string, filterIdentifier: string): Record<string, unknown> | undefined {
		const row = database.connection.prepare(`
			SELECT content
			FROM filters
			WHERE user_identifier = ? AND filter_identifier = ?
		`).get(userIdentifier, filterIdentifier) as unknown as FilterRow | undefined;

		if (!row) return undefined;

		return parseStoredJsonObject(row.content);
	};
};