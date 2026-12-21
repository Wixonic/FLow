import type { Migration } from "../migration.ts";

export const migration0012: Migration = {
	version: 12,
	name: "oauth-qr-login",
	filePath: import.meta.filename,
	up(database) {
		database.exec(`
			CREATE TABLE oauth_clients (
				client_id TEXT PRIMARY KEY,
				client_name TEXT,
				redirect_uris TEXT NOT NULL DEFAULT '[]',
				created_at INTEGER NOT NULL
			);

			CREATE TABLE oauth_device_grants (
				device_code_hash TEXT PRIMARY KEY,
				user_code_hash TEXT NOT NULL UNIQUE,
				client_id TEXT NOT NULL,
				scope TEXT NOT NULL DEFAULT '',
				device_identifier TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'pending',
				user_identifier TEXT,
				created_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL,
				last_polled_at INTEGER
			);

			CREATE INDEX oauth_device_grants_expires ON oauth_device_grants (expires_at);

			CREATE TABLE oauth_codes (
				code_hash TEXT PRIMARY KEY,
				client_id TEXT NOT NULL,
				user_identifier TEXT NOT NULL,
				redirect_uri TEXT NOT NULL,
				scope TEXT NOT NULL DEFAULT '',
				device_identifier TEXT NOT NULL,
				code_challenge TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL
			);

			CREATE INDEX oauth_codes_expires ON oauth_codes (expires_at);

			CREATE TABLE oauth_refresh_tokens (
				token_hash TEXT PRIMARY KEY,
				user_identifier TEXT NOT NULL,
				device_identifier TEXT NOT NULL,
				client_id TEXT NOT NULL,
				scope TEXT NOT NULL DEFAULT '',
				created_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL,
				revoked_at INTEGER
			);

			CREATE INDEX oauth_refresh_tokens_user_device ON oauth_refresh_tokens (user_identifier, device_identifier);

			CREATE TABLE rendezvous_channels (
				channel_identifier TEXT PRIMARY KEY,
				data TEXT NOT NULL,
				etag TEXT NOT NULL,
				version INTEGER NOT NULL DEFAULT 1,
				created_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL
			);

			CREATE INDEX rendezvous_channels_expires ON rendezvous_channels (expires_at);
		`);
	}
};
