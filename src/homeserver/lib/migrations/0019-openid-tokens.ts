import type { Migration } from "../migration.ts";

export const migration0019: Migration = {
	version: 19,
	name: "openid-tokens",
	filePath: import.meta.filename,
	up(database) {
		database.exec(`
			CREATE TABLE openid_tokens (
				token_hash TEXT PRIMARY KEY,
				user_identifier TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL
			);

			CREATE INDEX openid_tokens_expires ON openid_tokens (expires_at);
		`);
	}
};
