import type { Migration } from "../migration.ts";

export const migration0006: Migration = {
	version: 6,
	name: "federation-reliability-presence-acl",
	filePath: import.meta.filename,
	up(database) {
		database.exec(`
			ALTER TABLE federation_transactions ADD COLUMN response TEXT;

			CREATE TABLE federation_pending_events (
				event_identifier TEXT PRIMARY KEY,
				origin TEXT NOT NULL,
				room_identifier TEXT NOT NULL,
				pdu TEXT NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				next_attempt_at INTEGER NOT NULL,
				created_at INTEGER NOT NULL,
				last_error TEXT
			);

			CREATE TABLE federation_backfill (
				room_identifier TEXT PRIMARY KEY,
				from_event_identifier TEXT,
				complete INTEGER NOT NULL DEFAULT 0,
				updated_at INTEGER NOT NULL,
				FOREIGN KEY (room_identifier) REFERENCES rooms (room_identifier) ON DELETE CASCADE
			);

			CREATE TABLE e2ee_remote_device_keys (
				user_identifier TEXT NOT NULL,
				device_identifier TEXT NOT NULL,
				content TEXT NOT NULL,
				stream_ordering INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (user_identifier, device_identifier),
				FOREIGN KEY (user_identifier) REFERENCES users (user_identifier) ON DELETE CASCADE
			);

			CREATE TABLE presence (
				user_identifier TEXT PRIMARY KEY,
				presence TEXT NOT NULL CHECK (presence IN ('online', 'offline', 'unavailable')),
				status_msg TEXT,
				last_active_ts INTEGER NOT NULL,
				currently_active INTEGER NOT NULL DEFAULT 0,
				stream_ordering INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				FOREIGN KEY (user_identifier) REFERENCES users (user_identifier) ON DELETE CASCADE
			);

			CREATE INDEX federation_pending_events_due ON federation_pending_events (next_attempt_at);
			CREATE INDEX e2ee_remote_device_keys_user ON e2ee_remote_device_keys (user_identifier);
			CREATE INDEX presence_stream ON presence (stream_ordering);

			INSERT INTO stream (name, value) VALUES ('history', 0)
			ON CONFLICT (name) DO NOTHING;
		`);
	}
};