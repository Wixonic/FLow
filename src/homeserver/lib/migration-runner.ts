import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

import type { Migration } from "./migration.ts";
import { migrations } from "./migrations/index.ts";

interface AppliedMigrationRow {
	version: number;
	checksum: string;
};

export class MigrationRunner {
	apply(database: DatabaseSync): void {
		database.exec(`
			CREATE TABLE IF NOT EXISTS schema_migrations (
				version INTEGER PRIMARY KEY,
				name TEXT NOT NULL,
				checksum TEXT NOT NULL,
				applied_at INTEGER NOT NULL
			);
		`);

		const appliedRows = database.prepare("SELECT version, checksum FROM schema_migrations").all() as unknown as AppliedMigrationRow[];
		const appliedMigrations = new Map<number, string>();

		for (const appliedRow of appliedRows) appliedMigrations.set(appliedRow.version, appliedRow.checksum);

		const orderedMigrations = [...migrations].sort((left, right) => left.version - right.version);
		const knownVersions = new Set(orderedMigrations.map((migration) => migration.version));

		if (knownVersions.size !== orderedMigrations.length) throw new Error("Duplicate migration version.");

		for (const version of appliedMigrations.keys()) {
			if (!knownVersions.has(version)) throw new Error(`Unknown applied migration version: ${version}.`);
		}

		for (const migration of orderedMigrations) this.applyMigration(database, migration, appliedMigrations.get(migration.version));
	};

	private applyMigration(database: DatabaseSync, migration: Migration, appliedChecksum: string | undefined): void {
		const checksum = MigrationRunner.checksum(migration);

		if (appliedChecksum !== undefined) {
			if (appliedChecksum !== checksum) throw new Error(`Migration ${migration.version} (${migration.name}) has changed after it was applied.`);
			return;
		}

		const disableForeignKeys = migration.foreignKeys === "off";

		if (disableForeignKeys) database.exec("PRAGMA foreign_keys = OFF");

		database.exec("BEGIN IMMEDIATE");

		try {
			migration.up(database);

			database.prepare("INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)").run(
				migration.version,
				migration.name,
				checksum,
				Date.now()
			);

			database.exec("COMMIT");
		} catch (error) {
			database.exec("ROLLBACK");
			throw error;
		} finally {
			if (disableForeignKeys) {
				database.exec("PRAGMA foreign_keys = ON");

				const violations = database.prepare("PRAGMA foreign_key_check").all();

				if (violations.length > 0) throw new Error(`Migration ${migration.version} (${migration.name}) left ${violations.length} foreign key violation(s).`);
			}
		}
	};

	private static checksum(migration: Migration): string {
		return createHash("sha256").update(readFileSync(migration.filePath, "utf8")).digest("hex");
	};
};