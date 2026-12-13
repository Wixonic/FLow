import type { Migration } from "../migration.ts";

export const migration0008: Migration = {
	version: 8,
	name: "media-thumbnail-coalesce",
	filePath: import.meta.filename,
	up(database) {
		// Thumbnails generated before the coalesce fix resized animated
		// delta frames individually, tearing the animation apart, and
		// some were stored in the source format while being served as
		// png/jpeg. Drop every cached row so thumbnails regenerate
		// lazily with the fixed pipeline (files at the same paths are
		// atomically overwritten on regeneration).
		database.exec(`
			DELETE FROM media_thumbnails;
		`);
	}
};
