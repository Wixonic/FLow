import type { Migration } from "../migration.ts";

// Before the m.tag content fix, sliding sync sent room tags as the bare tags
// object instead of {tags: {...}}, so clients stored no tags while the server
// still recorded the (unseen) tags in the acked room fingerprint once the
// client acknowledged the pos. Reset the acked/pending send state so every
// sliding-sync connection re-sends its rooms (and m.tag events, via the
// sendAll path) exactly once; connections and pos tokens stay valid.
export const migration0013: Migration = {
	version: 13,
	name: "sliding-sync-room-tags-reset",
	filePath: import.meta.filename,
	up(database) {
		database.exec(`
			UPDATE sliding_sync_rooms
			SET acked_sent = 0,
				acked_fingerprint = '',
				pending_sent = 0,
				pending_fingerprint = NULL
		`);
	}
};
