import type { Migration } from "../migration.ts";

// The MSC4108 rendezvous protocol requires a Last-Modified header on channel
// responses (matrix-rust-sdk treats its absence as a fatal error when
// receiving a payload), which needs a per-channel last-write timestamp.
export const migration0014: Migration = {
	version: 14,
	name: "rendezvous-updated-at",
	filePath: import.meta.filename,
	up(database) {
		database.exec(`
			ALTER TABLE rendezvous_channels ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;

			UPDATE rendezvous_channels SET updated_at = created_at;
		`);
	}
};
