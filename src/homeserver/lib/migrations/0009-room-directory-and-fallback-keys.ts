import type { Migration } from "../migration.ts";

export const migration0009: Migration = {
	version: 9,
	name: "room-directory-and-fallback-keys",
	filePath: import.meta.filename,
	up(database) {
		// Devices whose tokens were revoked by the old logout paths were left behind with their device keys, showing up in every other client as unverifiable sessions. A device without any access token is a logged-out device; drop it (its keys cascade).
		database.exec(`
			DELETE FROM devices
			WHERE NOT EXISTS (
				SELECT 1 FROM access_tokens
				WHERE access_tokens.user_identifier = devices.user_identifier
					AND access_tokens.device_identifier = devices.device_identifier
			);
		`);

		database.exec(`
			ALTER TABLE rooms ADD COLUMN directory_visibility TEXT NOT NULL DEFAULT 'private';

			UPDATE rooms
			SET directory_visibility = 'public'
			WHERE room_identifier IN (
				SELECT s.room_identifier
				FROM room_state s
				JOIN events e ON e.event_identifier = s.event_identifier
				WHERE s.type = 'm.room.join_rules' AND s.state_key = ''
					AND json_extract(e.content, '$.join_rule') = 'public'
			);

			CREATE TABLE e2ee_fallback_keys (
				user_identifier TEXT NOT NULL,
				device_identifier TEXT NOT NULL,
				algorithm TEXT NOT NULL,
				key_identifier TEXT NOT NULL,
				key_content TEXT NOT NULL,
				used INTEGER NOT NULL DEFAULT 0,
				PRIMARY KEY (user_identifier, device_identifier, algorithm),
				FOREIGN KEY (user_identifier, device_identifier) REFERENCES devices (user_identifier, device_identifier) ON DELETE CASCADE
			);
		`);
	}
};