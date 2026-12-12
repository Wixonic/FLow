import type { Migration } from "../migration.ts";

export const migration0007: Migration = {
	version: 7,
	name: "media-thumbnail-method",
	filePath: import.meta.filename,
	up(database) {
		// Thumbnails were cached by size only, so a "scale" result was served
		// for a later "crop" request of the same size. The method joins the
		// primary key; pre-existing rows are imported as "scale".
		database.exec(`
			CREATE TABLE media_thumbnails_new (
				media_identifier TEXT NOT NULL,
				width INTEGER NOT NULL,
				height INTEGER NOT NULL,
				method TEXT NOT NULL DEFAULT 'scale',
				content_type TEXT NOT NULL,
				path TEXT NOT NULL,
				size INTEGER NOT NULL,
				PRIMARY KEY (media_identifier, width, height, method, content_type),
				FOREIGN KEY (media_identifier) REFERENCES media (media_identifier) ON DELETE CASCADE
			);

			INSERT INTO media_thumbnails_new (media_identifier, width, height, method, content_type, path, size)
			SELECT media_identifier, width, height, 'scale', content_type, path, size
			FROM media_thumbnails;

			DROP TABLE media_thumbnails;
			ALTER TABLE media_thumbnails_new RENAME TO media_thumbnails;
		`);
	}
};
