import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export class SqliteDatabase {
	readonly connection: DatabaseSync;

	private transactionDepth = 0;

	constructor(filePath: string) {
		if (filePath !== ":memory:") mkdirSync(path.dirname(filePath), { recursive: true });

		this.connection = new DatabaseSync(filePath);
		try {
			this.connection.exec("PRAGMA journal_mode = WAL;");
			this.connection.exec("PRAGMA foreign_keys = ON;");
			this.connection.exec("PRAGMA busy_timeout = 5000;");
			this.connection.exec("PRAGMA synchronous = NORMAL;");
		} catch (error) {
			this.connection.close();
			throw error;
		}
	}

	transaction<T>(callback: () => T): T {
		const depth = this.transactionDepth;
		const savepoint = `flow_savepoint_${depth}`;

		if (depth === 0) this.connection.exec("BEGIN IMMEDIATE");
		else this.connection.exec(`SAVEPOINT ${savepoint}`);

		this.transactionDepth = depth + 1;

		try {
			const result = callback();
			if (result !== null && (typeof result === "object" || typeof result === "function") && typeof (result as { then?: unknown }).then === "function") throw new Error("Database transactions require a synchronous callback.");

			if (depth === 0) this.connection.exec("COMMIT");
			else this.connection.exec(`RELEASE ${savepoint}`);
			return result;
		} catch (error) {
			if (depth === 0) this.connection.exec("ROLLBACK");
			else this.connection.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
			throw error;
		} finally {
			this.transactionDepth = depth;
		}
	}

	close(): void {
		this.connection.close();
	}
}
