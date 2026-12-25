import type { Migration } from "../migration.ts";

export const migration0017: Migration = {
	version: 17,
	name: "moderation",
	filePath: import.meta.filename,
	up(database) {
		database.exec(`
			CREATE TABLE moderation_dossiers (
				dossier_identifier TEXT PRIMARY KEY,
				room_identifier TEXT NOT NULL,
				target_user_identifier TEXT NOT NULL,
				status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'dismissed')),
				reopened INTEGER NOT NULL DEFAULT 0,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				resolved_by TEXT,
				resolved_action TEXT CHECK (resolved_action IS NULL OR resolved_action IN ('redact', 'kick', 'ban')),
				resolved_at INTEGER,
				resolution_event_identifiers TEXT,
				dismissed_by TEXT,
				dismissed_at INTEGER,
				UNIQUE (room_identifier, target_user_identifier),
				FOREIGN KEY (room_identifier) REFERENCES rooms (room_identifier) ON DELETE CASCADE
			);

			CREATE TABLE moderation_reports (
				report_identifier TEXT PRIMARY KEY,
				dossier_identifier TEXT NOT NULL,
				room_identifier TEXT NOT NULL,
				event_identifier TEXT NOT NULL,
				reporter_user_identifier TEXT NOT NULL,
				reason TEXT NOT NULL,
				note TEXT,
				created_at INTEGER NOT NULL,
				FOREIGN KEY (dossier_identifier) REFERENCES moderation_dossiers (dossier_identifier) ON DELETE CASCADE,
				FOREIGN KEY (room_identifier) REFERENCES rooms (room_identifier) ON DELETE CASCADE
			);

			CREATE TABLE moderation_notes (
				note_identifier TEXT PRIMARY KEY,
				dossier_identifier TEXT NOT NULL,
				author_user_identifier TEXT NOT NULL,
				content TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				FOREIGN KEY (dossier_identifier) REFERENCES moderation_dossiers (dossier_identifier) ON DELETE CASCADE
			);

			CREATE TABLE moderation_activity (
				activity_identifier INTEGER PRIMARY KEY,
				dossier_identifier TEXT NOT NULL,
				room_identifier TEXT NOT NULL,
				actor_user_identifier TEXT,
				type TEXT NOT NULL CHECK (type IN ('report', 'reopened', 'resolved', 'dismissed', 'note')),
				detail TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				FOREIGN KEY (dossier_identifier) REFERENCES moderation_dossiers (dossier_identifier) ON DELETE CASCADE,
				FOREIGN KEY (room_identifier) REFERENCES rooms (room_identifier) ON DELETE CASCADE
			);

			CREATE INDEX moderation_dossiers_room_status_updated ON moderation_dossiers (room_identifier, status, updated_at);
			CREATE INDEX moderation_reports_dossier_created ON moderation_reports (dossier_identifier, created_at);
			CREATE INDEX moderation_reports_room_event ON moderation_reports (room_identifier, event_identifier);
			CREATE INDEX moderation_notes_dossier_created ON moderation_notes (dossier_identifier, created_at);
			CREATE INDEX moderation_activity_dossier_created ON moderation_activity (dossier_identifier, created_at);
		`);
	}
};
