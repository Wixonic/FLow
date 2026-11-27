import type { Migration } from "../migration.ts";

export const migration0003: Migration = {
	version: 3,
	name: "e2ee-room-key-backup",
	filePath: import.meta.filename,
	up(database) {
		database.exec(`
			CREATE TABLE e2ee_room_key_versions (
				user_identifier TEXT NOT NULL,
				version TEXT NOT NULL,
				algorithm TEXT NOT NULL,
				auth_data TEXT NOT NULL,
				etag INTEGER NOT NULL,
				created_at INTEGER NOT NULL,
				PRIMARY KEY (user_identifier, version),
				FOREIGN KEY (user_identifier) REFERENCES users (user_identifier) ON DELETE CASCADE
			);
		`);
	}
};
