import path from "node:path";

import { SqliteDatabase } from "../../shared/database.ts";

import { configuration } from "../config.ts";

import { MigrationRunner } from "./migration-runner.ts";

export class Database extends SqliteDatabase {
	constructor(filePath: string) {
		super(filePath);
		try {
			new MigrationRunner().apply(this.connection);
		} catch (error) {
			this.close();
			throw error;
		}
	};
};

export const database = new Database(path.resolve(
	import.meta.dirname,
	"../../..",
	configuration.storage.directory,
	configuration.storage.databaseFileName
));
