import type { Migration } from "../migration.ts";

export const migration0015: Migration = {
	version: 15,
	name: "media-thumbnail-optimize-frame",
	filePath: import.meta.filename,
	up(database) {
		// GIF thumbnails generated with `-thumbnail` + `-layers Optimize`
		// had their palette/alpha corrupted by ImageMagick's
		// OptimizeTransparency pass (turning transparent frames opaque grey
		// and erasing static regions after frame 0). Drop cached GIF
		// thumbnails so they regenerate lazily with `-layers OptimizeFrame`.
		database.exec(`
			DELETE FROM media_thumbnails
			WHERE content_type = 'image/gif';
		`);
	}
};
