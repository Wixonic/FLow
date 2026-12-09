import { configuration } from "../../config.ts";
import type { Migration } from "../migration.ts";

const localServerName = configuration.server.name.replace(/'/g, "''");

export const migration0005: Migration = {
	version: 5,
	name: "federation",
	filePath: import.meta.filename,
	foreignKeys: "off",
	up(database) {
		database.exec(`
			CREATE TABLE users_new (
				user_identifier TEXT PRIMARY KEY,
				server_name TEXT NOT NULL,
				localpart TEXT NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('human', 'ghost', 'bot', 'remote')),
				password_hash TEXT,
				display_name TEXT,
				avatar_url TEXT,
				created_at INTEGER NOT NULL,
				deactivated_at INTEGER,
				UNIQUE (server_name, localpart)
			);

			INSERT INTO users_new (user_identifier, server_name, localpart, kind, password_hash, display_name, avatar_url, created_at, deactivated_at)
			SELECT user_identifier, '${localServerName}', localpart, kind, password_hash, display_name, avatar_url, created_at, deactivated_at
			FROM users;

			DROP TABLE users;
			ALTER TABLE users_new RENAME TO users;
		`);

		database.exec(`
			ALTER TABLE rooms ADD COLUMN server_name TEXT NOT NULL DEFAULT '';
			UPDATE rooms SET server_name = '${localServerName}' WHERE server_name = '';

			CREATE TABLE server_keys (
				key_identifier TEXT PRIMARY KEY,
				private_key TEXT NOT NULL,
				public_key TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				valid_until_ts INTEGER NOT NULL,
				retired_at INTEGER
			);

			CREATE TABLE remote_server_keys (
				server_name TEXT NOT NULL,
				key_identifier TEXT NOT NULL,
				public_key TEXT NOT NULL,
				valid_until_ts INTEGER NOT NULL,
				fetched_at INTEGER NOT NULL,
				PRIMARY KEY (server_name, key_identifier)
			);

			CREATE TABLE federation_transactions (
				origin TEXT NOT NULL,
				transaction_identifier TEXT NOT NULL,
				received_at INTEGER NOT NULL,
				PRIMARY KEY (origin, transaction_identifier)
			);

			CREATE TABLE federation_outbox (
				outbox_identifier INTEGER PRIMARY KEY AUTOINCREMENT,
				room_identifier TEXT NOT NULL,
				event_identifier TEXT NOT NULL,
				destination TEXT NOT NULL,
				kind TEXT NOT NULL CHECK (kind IN ('pdu', 'invite')),
				created_at INTEGER NOT NULL,
				next_attempt_at INTEGER NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				sent_at INTEGER,
				last_error TEXT,
				UNIQUE (event_identifier, destination, kind)
			);

			CREATE TABLE federation_invite_state (
				room_identifier TEXT NOT NULL,
				user_identifier TEXT NOT NULL,
				content TEXT NOT NULL,
				updated_at INTEGER NOT NULL,
				PRIMARY KEY (room_identifier, user_identifier),
				FOREIGN KEY (room_identifier) REFERENCES rooms (room_identifier) ON DELETE CASCADE,
				FOREIGN KEY (user_identifier) REFERENCES users (user_identifier) ON DELETE CASCADE
			);

			CREATE INDEX users_server_localpart ON users (server_name, localpart);
			CREATE INDEX rooms_server_name ON rooms (server_name);
			CREATE INDEX remote_server_keys_server ON remote_server_keys (server_name);
			CREATE INDEX federation_outbox_pending ON federation_outbox (sent_at, next_attempt_at);
			CREATE INDEX federation_transactions_received ON federation_transactions (received_at);
		`);
	}
};