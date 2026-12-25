import type { Migration } from "../migration.ts";

export const migration0018: Migration = {
	version: 18,
	name: "event-origin",
	filePath: import.meta.filename,
	up(database) {
		// Room versions 6-10 include `origin` in event content hashes,
		// reference hashes (event IDs) and signatures. Store it verbatim so
		// relayed PDUs and send_join responses stay verifiable; existing rows
		// stay NULL because older local events were hashed without `origin`.
		database.exec(`
			ALTER TABLE events ADD COLUMN origin TEXT;
		`);
	}
};
