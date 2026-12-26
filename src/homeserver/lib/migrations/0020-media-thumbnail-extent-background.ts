import type { Migration } from "../migration.ts";

export const migration0020: Migration = {
	version: 20,
	name: "media-thumbnail-extent-background",
	filePath: import.meta.filename,
	up(database) {
		// Cropped animated thumbnails from before the -background none
		// fix had every frame after the first filled with opaque white
		// by -extent (e.g. cropped WebP avatars lost their transparency
		// past frame 0); scale thumbnails were unaffected. Drop the
		// cached rows so they regenerate lazily with the fixed pipeline
		// (files at the same paths are atomically overwritten).
		database.exec(`
			DELETE FROM media_thumbnails
			WHERE method = 'crop' AND content_type IN ('image/gif', 'image/webp');
		`);
	}
};
