import type { Migration } from "../migration.ts";

export const migration0016: Migration = {
	version: 16,
	name: "presence-flow-fields",
	filePath: import.meta.filename,
	up(database) {
		// FLow presence keeps the user-chosen FLow status (DND/Idle) and
		// the automatic AFK marker alongside the Matrix presence state,
		// so an AFK user can go `unavailable` while DND stays selected.
		database.exec(`
			ALTER TABLE presence ADD COLUMN flow_status TEXT CHECK (flow_status IS NULL OR flow_status IN ('online', 'idle', 'dnd'));
			ALTER TABLE presence ADD COLUMN flow_afk INTEGER NOT NULL DEFAULT 0;
		`);
	}
};
