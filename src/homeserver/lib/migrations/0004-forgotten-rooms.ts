import type { Migration } from "../migration.ts";

export const migration0004: Migration = {
	version: 4,
	name: "forgotten-rooms",
	filePath: import.meta.filename,
	up(database) {
		database.exec(`
			CREATE TABLE forgotten_rooms (
				user_identifier TEXT NOT NULL,
				room_identifier TEXT NOT NULL,
				forgotten_at INTEGER NOT NULL,
				PRIMARY KEY (user_identifier, room_identifier),
				FOREIGN KEY (user_identifier) REFERENCES users (user_identifier) ON DELETE CASCADE,
				FOREIGN KEY (room_identifier) REFERENCES rooms (room_identifier) ON DELETE CASCADE
			);
		`);
	}
};