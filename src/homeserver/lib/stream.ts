import { database } from "./database.ts";

interface StreamRow {
	value: number;
};

export class Stream {
	next(): number {
		const row = database.connection.prepare("UPDATE stream SET value = value + 1 WHERE name = 'global' RETURNING value").get() as unknown as StreamRow | undefined;

		if (!row) throw new Error("The global stream row is missing.");

		return Number(row.value);
	};

	current(): number {
		const row = database.connection.prepare("SELECT value FROM stream WHERE name = 'global'").get() as unknown as StreamRow | undefined;

		if (!row) throw new Error("The global stream row is missing.");

		return Number(row.value);
	};

	historyNext(): number {
		let row = database.connection.prepare("UPDATE stream SET value = value - 1 WHERE name = 'history' RETURNING value").get() as unknown as StreamRow | undefined;

		if (!row) {
			database.connection.prepare("INSERT INTO stream (name, value) VALUES ('history', 0) ON CONFLICT (name) DO NOTHING").run();
			row = database.connection.prepare("UPDATE stream SET value = value - 1 WHERE name = 'history' RETURNING value").get() as unknown as StreamRow | undefined;
		}

		if (!row) throw new Error("The history stream row is missing.");

		return Number(row.value);
	};
};

export const stream = new Stream();