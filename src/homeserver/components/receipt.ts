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
		Event.require(roomIdentifier, eventIdentifier);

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

	static list(roomIdentifier: string, sinceExclusive: number | undefined, untilInclusive: number): ReceiptInformation[] {
		const rows = sinceExclusive === undefined
			? database.connection.prepare(`
				SELECT r.user_identifier, r.receipt_type, r.event_identifier, r.stream_ordering, e.origin_server_ts
				FROM receipts r
				JOIN events e ON e.event_identifier = r.event_identifier
				WHERE r.room_identifier = ? AND r.stream_ordering <= ?
				ORDER BY r.stream_ordering
			`).all(roomIdentifier, untilInclusive) as unknown as ReceiptInformation[]
			: database.connection.prepare(`
				SELECT r.user_identifier, r.receipt_type, r.event_identifier, r.stream_ordering, e.origin_server_ts
				FROM receipts r
				JOIN events e ON e.event_identifier = r.event_identifier
				WHERE r.room_identifier = ? AND r.stream_ordering > ? AND r.stream_ordering <= ?
				ORDER BY r.stream_ordering
			`).all(roomIdentifier, sinceExclusive, untilInclusive) as unknown as ReceiptInformation[];

		return rows;
	};

	static lastRead(roomIdentifier: string, userIdentifier: string): number {
		const row = database.connection.prepare(`
			SELECT MAX(stream_ordering) AS value
			FROM receipts
			WHERE room_identifier = ? AND user_identifier = ? AND receipt_type IN ('m.read', 'm.read.private')
		`).get(roomIdentifier, userIdentifier) as unknown as LastReadRow | undefined;

		return Number(row?.value ?? 0);
	};
};