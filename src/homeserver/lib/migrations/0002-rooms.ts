import type { Migration } from "../migration.ts";

export const migration0002: Migration = {
	version: 2,
	name: "rooms",
	filePath: import.meta.filename,
	up(database) {
		database.exec(`
			CREATE TABLE room_tags (
				user_identifier TEXT NOT NULL,
				room_identifier TEXT NOT NULL,
				tag TEXT NOT NULL,
				content TEXT NOT NULL,
				PRIMARY KEY (user_identifier, room_identifier, tag),
				FOREIGN KEY (user_identifier) REFERENCES users (user_identifier) ON DELETE CASCADE,
				FOREIGN KEY (room_identifier) REFERENCES rooms (room_identifier) ON DELETE CASCADE
			);

			CREATE INDEX room_members_room_membership ON room_members (room_identifier, membership);
			CREATE INDEX receipts_user_room ON receipts (user_identifier, room_identifier, stream_ordering);
			CREATE INDEX events_room_sender_stream ON events (room_identifier, sender, stream_ordering);
			CREATE INDEX events_room_redacts ON events (room_identifier, redacts);
			CREATE INDEX events_room_relation_stream ON events (room_identifier, json_extract(content, '$."m.relates_to".event_id'), stream_ordering);
			CREATE INDEX room_tags_user_room ON room_tags (user_identifier, room_identifier);
		`);
	}
};