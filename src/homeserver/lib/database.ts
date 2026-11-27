import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { configuration } from "../config.ts";

import { MigrationRunner } from "./migration-runner.ts";

export class Database {
	readonly connection: DatabaseSync;

	private depth = 0;

	constructor(filePath: string) {
		if (filePath !== ":memory:") mkdirSync(path.dirname(filePath), { recursive: true });

		this.connection = new DatabaseSync(filePath);

		this.connection.exec("PRAGMA journal_mode = WAL;");
		this.connection.exec("PRAGMA foreign_keys = ON;");
		this.connection.exec("PRAGMA busy_timeout = 5000;");
		this.connection.exec("PRAGMA synchronous = NORMAL;");

		new MigrationRunner().apply(this.connection);
	};

	transaction<T>(callback: () => T): T {
		const savepoint = `flow_savepoint_${this.depth}`;

		if (this.depth === 0) this.connection.exec("BEGIN IMMEDIATE");
		else this.connection.exec(`SAVEPOINT ${savepoint}`);

		this.depth++;

		try {
			const result = callback();

			if (result !== null && (typeof result === "object" || typeof result === "function") && typeof (result as { then?: unknown }).then === "function") throw new Error("Database transactions require a synchronous callback.");

			this.depth--;

			if (this.depth === 0) this.connection.exec("COMMIT");
			else this.connection.exec(`RELEASE ${savepoint}`);

			return result;
		} catch (error) {
			this.depth--;

			if (this.depth === 0) this.connection.exec("ROLLBACK");
			else this.connection.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);

			throw error;
		}
	};

	close(): void {
		this.connection.close();
	};
};

export const database = new Database(path.resolve(
	import.meta.dirname,
	"../../..",
	configuration.storage.directory,
	configuration.storage.databaseFileName
));