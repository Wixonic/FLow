/* Placeholder data, shaped like what /sync will provide (spaces with room sections, rooms, members, messages) so wiring matrix-js-sdk later means replacing this file, not the components. */

const now = Date.now();
const minutes = (n) => n * 60_000;

export const users = {
	"@wixonic:flow.wixonic.fr": { id: "@wixonic:flow.wixonic.fr", name: "Wixonic", presence: "online", powerLevel: 100 },
	"@alice:flow.wixonic.fr": { id: "@alice:flow.wixonic.fr", name: "Alice", presence: "online", powerLevel: 50 },
	"@bob:matrix.org": { id: "@bob:matrix.org", name: "Bob", presence: "unavailable", powerLevel: 0 },
	"@carol:flow.wixonic.fr": { id: "@carol:flow.wixonic.fr", name: "Carol", presence: "online", powerLevel: 0 },
	"@_discord_123456789012345678:flow.wixonic.fr": { id: "@_discord_123456789012345678:flow.wixonic.fr", name: "Mara", presence: "offline", powerLevel: 0, ghost: true }
};

export const SELF = "@wixonic:flow.wixonic.fr";

const msg = (id, author, offsetMinutes, text, extra = {}) => ({ id, author, timestamp: now - minutes(offsetMinutes), text, ...extra });

export const rooms = {
	"!general:flow.wixonic.fr": {
		id: "!general:flow.wixonic.fr", name: "general", topic: "FLow discussion", encrypted: false,
		members: [SELF, "@alice:flow.wixonic.fr", "@bob:matrix.org", "@carol:flow.wixonic.fr", "@_discord_123456789012345678:flow.wixonic.fr"],
		messages: [
			msg("g1", "@alice:flow.wixonic.fr", 122, "Welcome to FLow. The homeserver is up and the client shell is finally here."),
			msg("g2", SELF, 120, "Design ported from Mercury. Spaces rail, room list, the floating you-bar, all of it."),
			msg("g3", "@bob:matrix.org", 95, "/sync keeps up even with the whole history loaded.", { replyTo: "g1" }),
			msg("g4", "@alice:flow.wixonic.fr", 40, "@wixonic:flow.wixonic.fr take a look at https://matrix.org, the room directory will point somewhere like this.", { reactions: [{ emoji: "👍", count: 2, selected: false }] })
		]
	},
	"!announcements:flow.wixonic.fr": {
		id: "!announcements:flow.wixonic.fr", name: "announcements", topic: null, encrypted: false,
		members: [SELF, "@alice:flow.wixonic.fr", "@bob:matrix.org", "@carol:flow.wixonic.fr"],
		messages: [
			msg("a1", SELF, 60 * 24, "FLow Web shell: no /sync yet, this is the design prototype."),
			msg("a2", "@carol:flow.wixonic.fr", 60 * 23, "Anonymous read-only mode is still on the roadmap (M6).")
		]
	},
	"!dev:flow.wixonic.fr": {
		id: "!dev:flow.wixonic.fr", name: "dev", topic: "matrix-js-sdk + rust-crypto, later", encrypted: true,
		members: [SELF, "@alice:flow.wixonic.fr", "@carol:flow.wixonic.fr"],
		messages: [
			msg("d1", "@alice:flow.wixonic.fr", 300, "Vanilla TS on top of this shell, the Mercury components already work that way."),
			msg("d2", SELF, 298, "Left the port notes here.", { attachments: [{ type: "file", name: "mercury-port-notes.txt", size: "4.2 KB" }] }),
			msg("d3", SELF, 297, "Power levels instead of Discord roles, keep that in mind for the members list.")
		]
	},
	"!bridge:flow.wixonic.fr": {
		id: "!bridge:flow.wixonic.fr", name: "bridge", topic: "Discord mirror (unencrypted)", encrypted: false,
		members: [SELF, "@alice:flow.wixonic.fr", "@_discord_123456789012345678:flow.wixonic.fr"],
		messages: [
			msg("b1", "@_discord_123456789012345678:flow.wixonic.fr", 180, "mirrored from Discord #general"),
			msg("b2", SELF, 175, "Ghosts stay read-only, the bridge writes as @_discord_*:flow.wixonic.fr.")
		]
	},
	"!website:flow.wixonic.fr": {
		id: "!website:flow.wixonic.fr", name: "website", topic: null, encrypted: false,
		members: [SELF, "@carol:flow.wixonic.fr"],
		messages: [
			msg("w1", SELF, 60 * 48, "flow.wixonic.fr is served by Website/Eleventy, this app lives under /app.")
		]
	},
	"!server:flow.wixonic.fr": {
		id: "!server:flow.wixonic.fr", name: "server", topic: "Homeserver & federation", encrypted: true,
		members: [SELF, "@alice:flow.wixonic.fr", "@carol:flow.wixonic.fr"],
		messages: [
			msg("s1", "@carol:flow.wixonic.fr", 60 * 5, "Federation subset tested against a remote homeserver yesterday.")
		]
	},
	"dm-alice": {
		id: "dm-alice", kind: "dm", peer: "@alice:flow.wixonic.fr", name: "Alice", encrypted: true,
		members: [SELF, "@alice:flow.wixonic.fr"],
		messages: [
			msg("m1", "@alice:flow.wixonic.fr", 60 * 3, "The encrypted DM works with device verification now."),
			msg("m2", SELF, 60 * 3 - 1, "Nice. Localpart provisioning next, then FLow ID.")
		]
	},
	"dm-bob": {
		id: "dm-bob", kind: "dm", peer: "@bob:matrix.org", name: "Bob", encrypted: true,
		members: [SELF, "@bob:matrix.org"],
		messages: [
			msg("m3", "@bob:matrix.org", 60 * 26, "Federated from matrix.org, no bridge involved.")
		]
	}
};

export const spaces = [
	{
		id: "!flow-space:flow.wixonic.fr", name: "FLow", initials: "FL",
		sections: [
			{ name: null, rooms: ["!general:flow.wixonic.fr", "!announcements:flow.wixonic.fr"] },
			{ name: "Development", rooms: ["!dev:flow.wixonic.fr", "!bridge:flow.wixonic.fr"] }
		]
	}, {
		id: "!wixonic-space:flow.wixonic.fr", name: "Wixonic", initials: "W",
		sections: [{ name: null, rooms: ["!website:flow.wixonic.fr", "!server:flow.wixonic.fr"] }]
	}
];

export const directMessages = ["dm-alice", "dm-bob"];

export const state = {
	view: "space", // "space" | "dm"
	spaceId: spaces[0].id,
	roomId: null,
	collapsedSections: new Set()
};