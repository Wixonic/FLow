import { changeNotifier } from "../lib/change-notifier.ts";
import { database } from "../lib/database.ts";
import { stream } from "../lib/stream.ts";

import { Event } from "./event.ts";

export interface ReceiptRow {
	room_identifier: string;
	user_identifier: string;
	receipt_type: string;
	event_identifier: string;
	stream_ordering: number;
};

export interface ReceiptInformation {
	user_identifier: string;
	receipt_type: string;
	event_identifier: string;
	origin_server_ts: number;
	stream_ordering: number;
};

interface LastReadRow {
	value: number | null;
};

export class Receipt {
	static set(roomIdentifier: string, userIdentifier: string, receiptType: string, eventIdentifier: string): void {
		const event = Event.require(roomIdentifier, eventIdentifier);
		const existing = database.connection.prepare(`
			SELECT r.event_identifier AS event_identifier, e.stream_ordering AS stream_ordering
			FROM receipts r
			LEFT JOIN events e ON e.event_identifier = r.event_identifier
			WHERE r.room_identifier = ? AND r.user_identifier = ? AND r.receipt_type = ?
		`).get(roomIdentifier, userIdentifier, receiptType) as unknown as { event_identifier: string; stream_ordering: number | null } | undefined;

		// Duplicate or regressing receipts must not churn sync streams.
		if (existing && (existing.event_identifier === eventIdentifier || (existing.stream_ordering !== null && Number(existing.stream_ordering) >= event.streamOrdering))) return;

		database.transaction(() => {
			const streamOrdering = stream.next();

			database.connection.prepare(`
				INSERT INTO receipts (room_identifier, user_identifier, receipt_type, event_identifier, stream_ordering)
				VALUES (?, ?, ?, ?, ?)
				ON CONFLICT (room_identifier, user_identifier, receipt_type) DO UPDATE SET
					event_identifier = excluded.event_identifier,
					stream_ordering = excluded.stream_ordering
			`).run(roomIdentifier, userIdentifier, receiptType, eventIdentifier, streamOrdering);
		});

		changeNotifier.notify();
	};

	static list(roomIdentifier: string, sinceExclusive: number | undefined, untilInclusive: number, viewerIdentifier?: string): ReceiptInformation[] {
		// Private receipts are only visible to their owner; public receipts to everyone in the room.
		const conditions: string[] = [
			"r.room_identifier = ?",
			"(r.receipt_type = 'm.read' OR (r.receipt_type = 'm.read.private' AND r.user_identifier = ?))"
		];
		const parameters: Array<string | number> = [roomIdentifier, viewerIdentifier ?? ""];

		if (sinceExclusive !== undefined) {
			conditions.push("r.stream_ordering > ?");
			parameters.push(sinceExclusive);
		}

		conditions.push("r.stream_ordering <= ?");
		parameters.push(untilInclusive);

		return database.connection.prepare(`
			SELECT r.user_identifier, r.receipt_type, r.event_identifier, r.stream_ordering, e.origin_server_ts
			FROM receipts r
			JOIN events e ON e.event_identifier = r.event_identifier
			WHERE ${conditions.join(" AND ")}
			ORDER BY r.stream_ordering
		`).all(...parameters) as unknown as ReceiptInformation[];
	};

	static lastRead(roomIdentifier: string, userIdentifier: string): number {
		const row = database.connection.prepare(`
			SELECT MAX(e.stream_ordering) AS value
			FROM receipts r
			JOIN events e ON e.event_identifier = r.event_identifier
			WHERE r.room_identifier = ? AND r.user_identifier = ? AND r.receipt_type IN ('m.read', 'm.read.private')
		`).get(roomIdentifier, userIdentifier) as unknown as LastReadRow | undefined;

		return Number(row?.value ?? 0);
	};
};