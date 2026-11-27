import { database } from "../lib/database.ts";

export interface TransactionRow {
	user_identifier: string;
	device_identifier: string;
	transaction_identifier: string;
	event_identifier: string | null;
	response: string | null;
	created_at: number;
};

export class Transaction {
	static find(userIdentifier: string, deviceIdentifier: string, transactionIdentifier: string): TransactionRow | undefined {
		const row = database.connection.prepare(`
			SELECT user_identifier, device_identifier, transaction_identifier, event_identifier, response, created_at
			FROM transactions
			WHERE user_identifier = ? AND device_identifier = ? AND transaction_identifier = ?
		`).get(userIdentifier, deviceIdentifier, transactionIdentifier) as unknown as TransactionRow | undefined;

		return row;
	};

	static save(userIdentifier: string, deviceIdentifier: string, transactionIdentifier: string, eventIdentifier: string | null, response: Record<string, unknown>): void {
		database.connection.prepare(`
			INSERT INTO transactions (user_identifier, device_identifier, transaction_identifier, event_identifier, response, created_at)
			VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (user_identifier, device_identifier, transaction_identifier) DO NOTHING
		`).run(userIdentifier, deviceIdentifier, transactionIdentifier, eventIdentifier, JSON.stringify(response), Date.now());
	};
};