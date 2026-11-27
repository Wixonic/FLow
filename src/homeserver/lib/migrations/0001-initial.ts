import type { Migration } from "../migration.ts";

export const migration0001: Migration = {
	version: 1,
	name: "initial",
	filePath: import.meta.filename,
	up(database) {
		database.exec(`
			CREATE TABLE users (
				user_identifier TEXT PRIMARY KEY,
				localpart TEXT NOT NULL UNIQUE,
				kind TEXT NOT NULL CHECK (kind IN ('human', 'ghost', 'bot')),
				password_hash TEXT,
				display_name TEXT,
				avatar_url TEXT,
				created_at INTEGER NOT NULL,
				deactivated_at INTEGER
			);

			CREATE TABLE devices (
				user_identifier TEXT NOT NULL,
				device_identifier TEXT NOT NULL,
				display_name TEXT,
				created_at INTEGER NOT NULL,
				last_seen_at INTEGER NOT NULL,
				PRIMARY KEY (user_identifier, device_identifier),
				FOREIGN KEY (user_identifier) REFERENCES users (user_identifier) ON DELETE CASCADE
			);

			CREATE TABLE access_tokens (
				token_hash TEXT PRIMARY KEY,
				user_identifier TEXT NOT NULL,
				device_identifier TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				expires_at INTEGER,
				last_used_at INTEGER NOT NULL,
				FOREIGN KEY (user_identifier, device_identifier) REFERENCES devices (user_identifier, device_identifier) ON DELETE CASCADE
			);

			CREATE TABLE filters (
				user_identifier TEXT NOT NULL,
				filter_identifier TEXT NOT NULL,
				content TEXT NOT NULL,
				PRIMARY KEY (user_identifier, filter_identifier),
				FOREIGN KEY (user_identifier) REFERENCES users (user_identifier) ON DELETE CASCADE
			);

			CREATE TABLE account_data (
				user_identifier TEXT NOT NULL,
				type TEXT NOT NULL,
				content TEXT NOT NULL,
				stream_ordering INTEGER NOT NULL,
				PRIMARY KEY (user_identifier, type),
				FOREIGN KEY (user_identifier) REFERENCES users (user_identifier) ON DELETE CASCADE
			);

			CREATE TABLE transactions (
				user_identifier TEXT NOT NULL,
				device_identifier TEXT NOT NULL,
				transaction_identifier TEXT NOT NULL,
				event_identifier TEXT,
				response TEXT,
				created_at INTEGER NOT NULL,
				PRIMARY KEY (user_identifier, device_identifier, transaction_identifier),
				FOREIGN KEY (user_identifier, device_identifier) REFERENCES devices (user_identifier, device_identifier) ON DELETE CASCADE
			);

			CREATE TABLE stream (
				name TEXT PRIMARY KEY,
				value INTEGER NOT NULL
			);

			INSERT INTO stream (name, value) VALUES ('global', 0);

			CREATE TABLE rooms (
				room_identifier TEXT PRIMARY KEY,
				creator TEXT NOT NULL,
				room_version TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				FOREIGN KEY (creator) REFERENCES users (user_identifier)
			);

			CREATE TABLE events (
				event_identifier TEXT PRIMARY KEY,
				room_identifier TEXT NOT NULL,
				sender TEXT NOT NULL,
				type TEXT NOT NULL,
				state_key TEXT,
				origin_server_ts INTEGER NOT NULL,
				content TEXT NOT NULL,
				prev_events TEXT NOT NULL,
				auth_events TEXT NOT NULL,
				depth INTEGER NOT NULL,
				stream_ordering INTEGER NOT NULL UNIQUE,
				redacts TEXT,
				unsigned TEXT,
				hashes TEXT,
				signatures TEXT,
				FOREIGN KEY (room_identifier) REFERENCES rooms (room_identifier) ON DELETE CASCADE,
				FOREIGN KEY (sender) REFERENCES users (user_identifier)
			);

			CREATE TABLE room_state (
				room_identifier TEXT NOT NULL,
				type TEXT NOT NULL,
				state_key TEXT NOT NULL,
				event_identifier TEXT NOT NULL,
				PRIMARY KEY (room_identifier, type, state_key),
				FOREIGN KEY (room_identifier) REFERENCES rooms (room_identifier) ON DELETE CASCADE,
				FOREIGN KEY (event_identifier) REFERENCES events (event_identifier) ON DELETE CASCADE
			);

			CREATE TABLE room_members (
				room_identifier TEXT NOT NULL,
				user_identifier TEXT NOT NULL,
				membership TEXT NOT NULL,
				event_identifier TEXT NOT NULL,
				display_name TEXT,
				avatar_url TEXT,
				PRIMARY KEY (room_identifier, user_identifier),
				FOREIGN KEY (room_identifier) REFERENCES rooms (room_identifier) ON DELETE CASCADE,
				FOREIGN KEY (user_identifier) REFERENCES users (user_identifier) ON DELETE CASCADE,
				FOREIGN KEY (event_identifier) REFERENCES events (event_identifier) ON DELETE CASCADE
			);

			CREATE TABLE room_aliases (
				alias TEXT PRIMARY KEY,
				room_identifier TEXT NOT NULL,
				FOREIGN KEY (room_identifier) REFERENCES rooms (room_identifier) ON DELETE CASCADE
			);

			CREATE TABLE room_account_data (
				user_identifier TEXT NOT NULL,
				room_identifier TEXT NOT NULL,
				type TEXT NOT NULL,
				content TEXT NOT NULL,
				stream_ordering INTEGER NOT NULL,
				PRIMARY KEY (user_identifier, room_identifier, type),
				FOREIGN KEY (user_identifier) REFERENCES users (user_identifier) ON DELETE CASCADE,
				FOREIGN KEY (room_identifier) REFERENCES rooms (room_identifier) ON DELETE CASCADE
			);

			CREATE TABLE receipts (
				room_identifier TEXT NOT NULL,
				user_identifier TEXT NOT NULL,
				receipt_type TEXT NOT NULL,
				event_identifier TEXT NOT NULL,
				stream_ordering INTEGER NOT NULL,
				PRIMARY KEY (room_identifier, user_identifier, receipt_type),
				FOREIGN KEY (room_identifier) REFERENCES rooms (room_identifier) ON DELETE CASCADE,
				FOREIGN KEY (user_identifier) REFERENCES users (user_identifier) ON DELETE CASCADE,
				FOREIGN KEY (event_identifier) REFERENCES events (event_identifier) ON DELETE CASCADE
			);

			CREATE TABLE media (
				media_identifier TEXT PRIMARY KEY,
				content_hash TEXT NOT NULL,
				content_type TEXT NOT NULL,
				size INTEGER NOT NULL,
				filename TEXT,
				uploader TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				width INTEGER,
				height INTEGER,
				deleted_at INTEGER,
				FOREIGN KEY (uploader) REFERENCES users (user_identifier)
			);

			CREATE TABLE media_thumbnails (
				media_identifier TEXT NOT NULL,
				width INTEGER NOT NULL,
				height INTEGER NOT NULL,
				content_type TEXT NOT NULL,
				path TEXT NOT NULL,
				size INTEGER NOT NULL,
				PRIMARY KEY (media_identifier, width, height, content_type),
				FOREIGN KEY (media_identifier) REFERENCES media (media_identifier) ON DELETE CASCADE
			);

			CREATE TABLE e2ee_device_keys (
				user_identifier TEXT NOT NULL,
				device_identifier TEXT NOT NULL,
				content TEXT NOT NULL,
				stream_ordering INTEGER NOT NULL,
				PRIMARY KEY (user_identifier, device_identifier),
				FOREIGN KEY (user_identifier, device_identifier) REFERENCES devices (user_identifier, device_identifier) ON DELETE CASCADE
			);

			CREATE TABLE e2ee_one_time_keys (
				user_identifier TEXT NOT NULL,
				device_identifier TEXT NOT NULL,
				algorithm TEXT NOT NULL,
				key_identifier TEXT NOT NULL,
				key_content TEXT NOT NULL,
				claimed_at INTEGER,
				PRIMARY KEY (user_identifier, device_identifier, algorithm, key_identifier),
				FOREIGN KEY (user_identifier, device_identifier) REFERENCES devices (user_identifier, device_identifier) ON DELETE CASCADE
			);

			CREATE TABLE e2ee_cross_signing (
				user_identifier TEXT NOT NULL,
				key_type TEXT NOT NULL,
				key_identifier TEXT NOT NULL,
				content TEXT NOT NULL,
				stream_ordering INTEGER NOT NULL,
				PRIMARY KEY (user_identifier, key_type, key_identifier),
				FOREIGN KEY (user_identifier) REFERENCES users (user_identifier) ON DELETE CASCADE
			);

			CREATE TABLE e2ee_room_keys (
				user_identifier TEXT NOT NULL,
				version TEXT NOT NULL,
				room_identifier TEXT NOT NULL,
				session_identifier TEXT NOT NULL,
				content TEXT NOT NULL,
				PRIMARY KEY (user_identifier, version, room_identifier, session_identifier),
				FOREIGN KEY (user_identifier) REFERENCES users (user_identifier) ON DELETE CASCADE
			);

			CREATE TABLE to_device (
				stream_ordering INTEGER PRIMARY KEY,
				user_identifier TEXT NOT NULL,
				device_identifier TEXT NOT NULL,
				type TEXT NOT NULL,
				sender TEXT NOT NULL,
				content TEXT NOT NULL,
				FOREIGN KEY (user_identifier, device_identifier) REFERENCES devices (user_identifier, device_identifier) ON DELETE CASCADE
			);

			CREATE TABLE device_list_changes (
				user_identifier TEXT NOT NULL,
				stream_ordering INTEGER NOT NULL,
				PRIMARY KEY (user_identifier, stream_ordering),
				FOREIGN KEY (user_identifier) REFERENCES users (user_identifier) ON DELETE CASCADE
			);

			CREATE INDEX events_room_stream ON events (room_identifier, stream_ordering);
			CREATE INDEX events_room_type_state_key_stream ON events (room_identifier, type, state_key, stream_ordering);
			CREATE INDEX room_members_user_membership ON room_members (user_identifier, membership);
			CREATE INDEX access_tokens_user ON access_tokens (user_identifier);
			CREATE INDEX account_data_user_stream ON account_data (user_identifier, stream_ordering);
			CREATE INDEX room_account_data_user_stream ON room_account_data (user_identifier, stream_ordering);
			CREATE INDEX receipts_room_stream ON receipts (room_identifier, stream_ordering);
			CREATE INDEX media_content_hash ON media (content_hash);
			CREATE INDEX to_device_user_device_stream ON to_device (user_identifier, device_identifier, stream_ordering);
		`);
	}
};