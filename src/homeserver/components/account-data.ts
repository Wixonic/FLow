import { changeNotifier } from "../lib/change-notifier.ts";
import { database } from "../lib/database.ts";
import { parseStoredJsonObject } from "../lib/json.ts";
import { stream } from "../lib/stream.ts";

export interface AccountDataEvent {
	type: string;
	content: Record<string, unknown>;
};

interface AccountDataRow {
	type: string;
	content: string;
	stream_ordering: number;
};

export class AccountData {
	static get(userIdentifier: string, type: string): Record<string, unknown> | undefined {
		const row = database.connection.prepare(`
			SELECT type, content, stream_ordering
			FROM account_data
			WHERE user_identifier = ? AND type = ?
		`).get(userIdentifier, type) as unknown as AccountDataRow | undefined;

		if (!row) return undefined;

		return parseStoredJsonObject(row.content);
	};

	static set(userIdentifier: string, type: string, content: Record<string, unknown>): number {
		const streamOrdering = database.transaction(() => {
			const nextStreamOrdering = stream.next();

			database.connection.prepare(`
				INSERT INTO account_data (user_identifier, type, content, stream_ordering)
				VALUES (?, ?, ?, ?)
				ON CONFLICT (user_identifier, type) DO UPDATE SET
					content = excluded.content,
					stream_ordering = excluded.stream_ordering
			`).run(userIdentifier, type, JSON.stringify(content), nextStreamOrdering);

			return nextStreamOrdering;
		});

		changeNotifier.notify();

		return streamOrdering;
	};

	static list(userIdentifier: string, sinceExclusive: number | undefined, untilInclusive: number): AccountDataEvent[] {
		const rows = sinceExclusive === undefined
			? database.connection.prepare(`
				SELECT type, content, stream_ordering
				FROM account_data
				WHERE user_identifier = ? AND stream_ordering <= ?
				ORDER BY stream_ordering
			`).all(userIdentifier, untilInclusive) as unknown as AccountDataRow[]
			: database.connection.prepare(`
				SELECT type, content, stream_ordering
				FROM account_data
				WHERE user_identifier = ? AND stream_ordering > ? AND stream_ordering <= ?
				ORDER BY stream_ordering
			`).all(userIdentifier, sinceExclusive, untilInclusive) as unknown as AccountDataRow[];

		return rows.map((row) => ({
			type: row.type,
			content: parseStoredJsonObject(row.content)
		}));
	};
};