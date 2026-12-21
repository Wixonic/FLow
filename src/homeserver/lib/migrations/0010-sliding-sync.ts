import type { Migration } from "../migration.ts";

export const migration0010: Migration = {
	version: 10,
	name: "sliding-sync",
	filePath: import.meta.filename,
	up(database) {
		database.exec(`
			CREATE TABLE sliding_sync_connections (
				user_identifier TEXT NOT NULL,
				device_identifier TEXT NOT NULL,
				conn_id TEXT NOT NULL DEFAULT '',
				generation INTEGER NOT NULL DEFAULT 0,
				current_pos TEXT,
				current_stream INTEGER NOT NULL DEFAULT 0,
				previous_pos TEXT,
				acked_pos TEXT,
				acked_stream INTEGER NOT NULL DEFAULT 0,
				acked_extensions TEXT NOT NULL DEFAULT '[]',
				pending_extensions TEXT NOT NULL DEFAULT '[]',
				last_seen_at INTEGER NOT NULL,
				PRIMARY KEY (user_identifier, device_identifier, conn_id),
				FOREIGN KEY (user_identifier, device_identifier) REFERENCES devices (user_identifier, device_identifier) ON DELETE CASCADE
			);

			CREATE INDEX sliding_sync_connections_user_device_seen ON sliding_sync_connections (user_identifier, device_identifier, last_seen_at);

			CREATE TABLE sliding_sync_rooms (
				user_identifier TEXT NOT NULL,
				device_identifier TEXT NOT NULL,
				conn_id TEXT NOT NULL DEFAULT '',
				room_identifier TEXT NOT NULL,
				acked_sent INTEGER NOT NULL DEFAULT 0,
				acked_stream INTEGER NOT NULL DEFAULT 0,
				acked_timeline_limit INTEGER NOT NULL DEFAULT 0,
				acked_required_state TEXT NOT NULL DEFAULT 'null',
				acked_state TEXT NOT NULL DEFAULT '{}',
				acked_fingerprint TEXT NOT NULL DEFAULT '',
				pending_sent INTEGER NOT NULL DEFAULT 0,
				pending_stream INTEGER NOT NULL DEFAULT 0,
				pending_timeline_limit INTEGER NOT NULL DEFAULT 0,
				pending_required_state TEXT,
				pending_state TEXT,
				pending_fingerprint TEXT,
				PRIMARY KEY (user_identifier, device_identifier, conn_id, room_identifier),
				FOREIGN KEY (user_identifier, device_identifier, conn_id) REFERENCES sliding_sync_connections (user_identifier, device_identifier, conn_id) ON DELETE CASCADE,
				FOREIGN KEY (room_identifier) REFERENCES rooms (room_identifier) ON DELETE CASCADE
			);
		`);
	}
};
