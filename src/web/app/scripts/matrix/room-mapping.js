// Pure view-model mapping over matrix-js-sdk-shaped objects.
//
// Deliberately free of SDK imports: event types and enum values are plain
// strings, and every function only relies on the duck-typed surface of
// MatrixClient / Room / RoomMember / User / MatrixEvent. That keeps this
// module importable (and unit-testable) outside the browser bundle; the
// SDK wiring itself lives in store.js.
//
// View models replace the old mock shapes from the retired data.js:
//   user   { id, name, presence, powerLevel, membership, ghost, avatarUrl }
//   room   { id, name, topic, encrypted, kind ("room"|"dm"), peer,
//            avatarUrl, membersCount, unreadTotal, unreadHighlights }
//   space  { id, name, initials, avatarUrl, virtual, sections }
//            section = { id, name (null = unsectioned), order, rooms }
//   message{ id, authorId, timestamp, msgtype, text, replyToId, redacted,
//            pending, decryptionFailure, file }

export const EVENT_TYPE = {
	roomMessage: "m.room.message",
	roomEncrypted: "m.room.encrypted",
	roomName: "m.room.name",
	roomTopic: "m.room.topic",
	roomAvatar: "m.room.avatar",
	roomEncryption: "m.room.encryption",
	roomCreate: "m.room.create",
	roomMember: "m.room.member",
	roomJoinRules: "m.room.join_rules",
	spaceChild: "m.space.child",
	spaceSection: "fr.wixonic.flow.space_section",
	direct: "m.direct"
};

// Section assignment carried in the m.space.child content of a room.
export const SPACE_SECTION_FIELD = "fr.wixonic.flow.section";

import { localpartOf } from "../../../shared/identifiers.js";

export { localpartOf };

export const compareStrings = (first, second) => (first < second ? -1 : first > second ? 1 : 0);

// Direction.Backward in matrix-js-sdk is the string "b".
export const BACKWARD = "b";

export const HOME_SPACE_ID = "home";
export const HOME_SPACE_NAME = "Home";

export const initialsOf = (name, fallback_id = "") => {
	const source = String(name ?? "").trim() || localpartOf(fallback_id) || "?";
	return source.split(/\s+/).map((word) => word[0]).filter(Boolean).join("").slice(0, 2).toUpperCase() || "?";
};

// SDK User.presence is "online" | "unavailable" | "offline"; anything else
// (including a missing User) renders as offline, like the mock default.
export const presenceOf = (presence) => (presence === "online" || presence === "unavailable" ? presence : "offline");

// FLow presence keeps the chosen status and the automatic AFK marker in
// namespaced fields on the m.presence content. Non-FLow servers omit
// them, in which case we simply render the standard Matrix state.
export const userPresenceOf = (user) => {
	const base = presenceOf(user?.presence);
	if (base === "offline") return "offline";

	let content = null;
	try {
		content = user?.events?.presence?.getContent?.() ?? null;
	} catch {
		content = null;
	}
	if (!content) return base;

	if (content["fr.wixonic.flow.afk"] === true) return "unavailable";

	const flow_status = content["fr.wixonic.flow.status"];
	if (flow_status === "dnd") return "dnd";
	if (flow_status === "idle") return "unavailable";
	if (flow_status === "invisible") return "offline";

	return base;
};

export const isGhost = (user_id) => localpartOf(user_id).startsWith("_discord_");

// A room mirrored from a Discord channel: the bridge always writes through
// @_discord_* ghosts. The room list and header swap the # for the gray mark.
const bridged_room_cache = new Map();

const isBridgedRoom = (room) => {
	try {
		const events = room?.getLiveTimeline?.().getEvents?.() ?? [];
		const cache_key = `${events.length}:${events.at(-1)?.getId?.() ?? ""}`;
		const cached = bridged_room_cache.get(room.roomId);
		if (cached && cached.key === cache_key) return cached.result;
		let result = false;
		for (const event of events) {
			if (event?.getType?.() === "m.room.message" && isGhost(event.getSender?.() ?? "")) {
				result = true;
				break;
			}
		}
		bridged_room_cache.set(room.roomId, { key: cache_key, result });
		return result;
	} catch {
		return false;
	}
};

// Bump when server-side thumbnail generation changes: thumbnail
// responses are cached for a year as immutable (HTTP cache), and the
// media cache keys entries on the full URL, so without a versioned URL
// clients would keep serving previously generated (e.g. garbled
// animated) thumbnails indefinitely. Media endpoints ignore the extra
// query parameter.
export const THUMBNAIL_URL_VERSION = "4";

export const versionedThumbnailUrl = (url) => {
	if (!url) return null;
	try {
		const parsed = new URL(url);
		parsed.searchParams.set("v", THUMBNAIL_URL_VERSION);
		return parsed.href;
	} catch {
		return url;
	}
};

export const mxcToHttp = (client, mxc_url, width = 64, height = 64) => {
	if (!mxc_url) return null;
	if (!String(mxc_url).startsWith("mxc://")) return String(mxc_url);
	try {
		// Authenticated media (MSC3916): legacy unauthenticated media/v3
		// URLs answer 404 on current servers (e.g. matrix.org), while
		// /_matrix/client/v1/media/* works. Media is loaded through the
		// media cache, which sends the access token.
		return versionedThumbnailUrl(client?.mxcUrlToHttp?.(mxc_url, width, height, "crop", false, false, true) ?? null);
	} catch {
		return null;
	}
};

export const stateEvent = (room, type, state_key) => {
	try {
		const state = room?.currentState;
		if (!state?.getStateEvents) return null;
		if (state_key === undefined) return state.getStateEvents(type) ?? null;
		return state.getStateEvents(type, state_key) ?? null;
	} catch {
		return null;
	}
};

export const joinedRooms = (client) => (client?.getRooms?.() ?? []).filter((room) => room && room.getMyMembership?.() === "join");

export const isSpace = (room) => room?.isSpaceRoom?.() === true || room?.getType?.() === "m.space";

// m.direct account data: { [peerUserId]: [roomId, ...] }. Inverted to
// roomId -> peerUserId (first peer claiming a room wins).
export const directPeersByRoom = (client) => {
	const peers = new Map();
	let content = {};
	try {
		content = client?.getAccountData?.(EVENT_TYPE.direct)?.getContent?.() ?? {};
	} catch {
		content = {};
	}
	for (const [peer, room_ids] of Object.entries(content ?? {})) {
		if (!Array.isArray(room_ids)) continue;
		for (const room_id of room_ids) {
			if (typeof room_id === "string" && !peers.has(room_id)) peers.set(room_id, peer);
		}
	}
	return peers;
};

// Rooms we are invited to (membership "invite" from /sync), DM or not.
// The inviter is the sender of our invite membership event; the peer is
// the m.direct counterparty when known, else the inviter.
export const invitedRooms = (client) => {
	const self_id = client?.getUserId?.() ?? null;
	const peers = directPeersByRoom(client);

	return (client?.getRooms?.() ?? [])
		.filter((room) => room?.getMyMembership?.() === "invite")
		.map((room) => {
			const invite_event = self_id ? stateEvent(room, EVENT_TYPE.roomMember, self_id) : null;
			const inviter = invite_event?.getSender?.() ?? room.getMember?.(self_id)?.sender ?? null;
			const peer = peers.get(room.roomId) ?? (inviter && inviter !== self_id ? inviter : null);
			const view = roomView(client, room, peer) ?? {};
			return {
				id: room.roomId,
				name: view.name ?? localpartOf(peer) ?? room.roomId,
				inviter,
				peer,
				kind: "invite"
			};
		})
		.sort((a, b) => a.name.localeCompare(b.name) || compareStrings(a.id, b.id));
};

// DM rooms in display order: most recent timeline activity first. For
// each peer the first listed room we have actually joined wins (users
// may carry several historical room ids per peer in m.direct).
export const directMessageRooms = (client) => {
	const rooms = client?.getRooms?.() ?? [];
	const by_id = new Map(rooms.map((room) => [room.roomId, room]));
	const content = (() => {
		try {
			return client?.getAccountData?.(EVENT_TYPE.direct)?.getContent?.() ?? {};
		} catch {
			return {};
		}
	})();
	const result = [];
	for (const [peer, room_ids] of Object.entries(content ?? {})) {
		if (!Array.isArray(room_ids)) continue;
		for (const room_id of room_ids) {
			const room = by_id.get(room_id);
			if (room && room.getMyMembership?.() === "join" && !isSpace(room)) {
				result.push({ roomId: room_id, peer });
				break;
			}
		}
	}
	return result.sort((a, b) =>
		lastEventTs(by_id.get(b.roomId)) - lastEventTs(by_id.get(a.roomId))
		|| compareStrings(a.roomId, b.roomId));
};

export const lastEventTs = (room) => {
	try {
		const events = room?.getLiveTimeline?.().getEvents?.() ?? [];
		return events.length > 0 ? events[events.length - 1].getTs?.() ?? 0 : 0;
	} catch {
		return 0;
	}
};

const displayNameOf = (candidates, user_id) => {
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.trim() && candidate !== user_id) return candidate.trim();
	}
	return localpartOf(user_id) || user_id;
};

export const userView = (client, room, user_id) => {
	if (!user_id) return null;
	const member = room?.getMember?.(user_id) ?? null;
	const user = member?.user ?? client?.getUser?.(user_id) ?? null;
	return {
		id: user_id,
		name: displayNameOf([member?.rawDisplayName, member?.name, user?.displayName, user?.rawDisplayName], user_id),
		presence: userPresenceOf(user),
		powerLevel: member?.powerLevel ?? 0,
		membership: member?.membership ?? null,
		ghost: isGhost(user_id),
		avatarUrl: mxcToHttp(client, member?.getMxcAvatarUrl?.() ?? user?.avatarUrl)
	};
};

const PRESENCE_RANK = { online: 0, dnd: 0, unavailable: 1, offline: 2 };

export const memberViews = (client, room) => {
	if (!room) return [];
	const joined = (room.getMembersWithMembership?.("join") ?? []).map((member) => userView(client, room, member.userId));
	const invited = (room.getMembersWithMembership?.("invite") ?? []).map((member) => userView(client, room, member.userId));
	joined.sort((a, b) => PRESENCE_RANK[a.presence] - PRESENCE_RANK[b.presence] || a.name.localeCompare(b.name) || compareStrings(a.id, b.id));
	invited.sort((a, b) => a.name.localeCompare(b.name) || compareStrings(a.id, b.id));
	return [...joined, ...invited];
};

export const roomView = (client, room, peer = null) => {
	if (!room) return null;
	const explicit_name = stateEvent(room, EVENT_TYPE.roomName, "");
	const topic_content = stateEvent(room, EVENT_TYPE.roomTopic, "")?.getContent?.() ?? {};
	const topic = typeof topic_content.topic === "string" && topic_content.topic.trim() ? topic_content.topic : null;

	let name = typeof room.name === "string" && room.name.trim() ? room.name : "";
	if (peer && !explicit_name) {
		// No explicit m.room.name: a DM is named after the peer, not the
		// SDK-computed hero name (which can lag lazy-loaded members).
		name = userView(client, room, peer)?.name ?? localpartOf(peer);
	}
	if (!name) {
		const alias = room.getCanonicalAlias?.();
		name = alias ? alias.replace(/^#/, "").split(":")[0] : localpartOf(room.roomId) || room.roomId;
	}

	const avatar_mxc = room.getMxcAvatarUrl?.() ?? stateEvent(room, EVENT_TYPE.roomAvatar, "")?.getContent?.()?.url;
	const join_rule = stateEvent(room, EVENT_TYPE.roomJoinRules, "")?.getContent?.()?.join_rule;
	const notificationCount = (type) => {
		try { return room.getUnreadNotificationCount?.(type) ?? 0; } catch { return 0; }
	};
	return {
		id: room.roomId,
		name,
		topic,
		encrypted: stateEvent(room, EVENT_TYPE.roomEncryption, "") !== null || client?.isRoomEncrypted?.(room.roomId) === true,
		public: join_rule === "public",
		kind: peer ? "dm" : "room",
		bridged: isBridgedRoom(room),
		peer,
		avatarUrl: peer ? null : mxcToHttp(client, avatar_mxc),
		membersCount: room.getJoinedMemberCount?.() ?? 0,
		unreadTotal: notificationCount("total"),
		unreadHighlights: notificationCount("highlight")
	};
};

// User ids (excluding self) currently typing in the room, in member order.
export const typingUserIds = (room, self_id) => {
	try {
		const members = room?.getJoinedMembers?.() ?? room?.getMembersWithMembership?.("join") ?? [];
		return members.filter((member) => member.typing && member.userId !== self_id).map((member) => member.userId);
	} catch {
		return [];
	}
};
