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

// Direction.Backward in matrix-js-sdk is the string "b".
export const BACKWARD = "b";

export const HOME_SPACE_ID = "home";
export const HOME_SPACE_NAME = "Home";

export const localpartOf = (userId = "") => String(userId).replace(/^@/, "").split(":")[0] ?? "";

export const initialsOf = (name, fallbackId = "") => {
	const source = String(name ?? "").trim() || localpartOf(fallbackId) || "?";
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

	const flowStatus = content["fr.wixonic.flow.status"];
	if (flowStatus === "dnd") return "dnd";
	if (flowStatus === "idle") return "unavailable";
	if (flowStatus === "invisible") return "offline";

	return base;
};

export const isGhost = (userId) => localpartOf(userId).startsWith("_discord_");

// A room mirrored from a Discord channel: the bridge always writes through
// @_discord_* ghosts. The room list and header swap the # for the gray mark.
const bridgedRoomCache = new Map();

const isBridgedRoom = (room) => {
	try {
		const events = room?.getLiveTimeline?.().getEvents?.() ?? [];
		const cacheKey = `${events.length}:${events.at(-1)?.getId?.() ?? ""}`;
		const cached = bridgedRoomCache.get(room.roomId);
		if (cached && cached.key === cacheKey) return cached.result;
		let result = false;
		for (const event of events) {
			if (event?.getType?.() === "m.room.message" && isGhost(event.getSender?.() ?? "")) {
				result = true;
				break;
			}
		}
		bridgedRoomCache.set(room.roomId, { key: cacheKey, result });
		return result;
	} catch {
		return false;
	}
};

const compareStrings = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// MSC1772 ordering, simplified subset: children with a valid `order`
// (1-50 chars of [0-9A-Za-z_-]) sort lexicographically by it first, then
// the remaining children, both groups tie-broken by room id. The
// `suggested` flag does not affect joined-room ordering here.
const ORDER_PATTERN = /^[0-9A-Za-z_-]+$/;
export const isValidSpaceOrder = (order) => typeof order === "string" && order.length >= 1 && order.length <= 50 && ORDER_PATTERN.test(order);

export const sortSpaceChildren = (children) => [...children].sort((a, b) => {
	const aValid = isValidSpaceOrder(a.order);
	const bValid = isValidSpaceOrder(b.order);
	if (aValid && bValid) return compareStrings(a.order, b.order) || compareStrings(a.roomId, b.roomId);
	if (aValid) return -1;
	if (bValid) return 1;
	return compareStrings(a.roomId, b.roomId);
}).map((child) => child.roomId);

const compareByOrderThen = (tieBreak) => (a, b) => {
	const aValid = isValidSpaceOrder(a.order);
	const bValid = isValidSpaceOrder(b.order);
	if (aValid && bValid) return compareStrings(a.order, b.order) || tieBreak(a, b);
	if (aValid) return -1;
	if (bValid) return 1;
	return tieBreak(a, b);
};

// Section orders are written by the section dialog as zero-padded
// indices so lexicographic order matches display order (MSC1772
// space orders share the same alphabet/length constraints).
export const spaceOrderForIndex = (index) => String(Math.max(0, Math.floor(index))).padStart(4, "0");

// A public room (join_rule "public", directory listing or not) never
// shows system lines or removed messages in its timeline.
export const messageVisibleInRoom = (view, room) => {
	if (!view) return false;
	if (room?.public === true && (view.system || view.redacted)) return false;
	return true;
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

export const mxcToHttp = (client, mxcUrl, width = 64, height = 64) => {
	if (!mxcUrl) return null;
	if (!String(mxcUrl).startsWith("mxc://")) return String(mxcUrl);
	try {
		// Authenticated media (MSC3916): legacy unauthenticated media/v3
		// URLs answer 404 on current servers (e.g. matrix.org), while
		// /_matrix/client/v1/media/* works. Media is loaded through the
		// media cache, which sends the access token.
		return versionedThumbnailUrl(client?.mxcUrlToHttp?.(mxcUrl, width, height, "crop", false, false, true) ?? null);
	} catch {
		return null;
	}
};

const stateEvent = (room, type, stateKey) => {
	try {
		const state = room?.currentState;
		if (!state?.getStateEvents) return null;
		if (stateKey === undefined) return state.getStateEvents(type) ?? null;
		return state.getStateEvents(type, stateKey) ?? null;
	} catch {
		return null;
	}
};

const joinedRooms = (client) => (client?.getRooms?.() ?? []).filter((room) => room && room.getMyMembership?.() === "join");

const isSpace = (room) => room?.isSpaceRoom?.() === true || room?.getType?.() === "m.space";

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
	for (const [peer, roomIds] of Object.entries(content ?? {})) {
		if (!Array.isArray(roomIds)) continue;
		for (const roomId of roomIds) {
			if (typeof roomId === "string" && !peers.has(roomId)) peers.set(roomId, peer);
		}
	}
	return peers;
};

// Rooms we are invited to (membership "invite" from /sync), DM or not.
// The inviter is the sender of our invite membership event; the peer is
// the m.direct counterparty when known, else the inviter.
export const invitedRooms = (client) => {
	const selfId = client?.getUserId?.() ?? null;
	const peers = directPeersByRoom(client);

	return (client?.getRooms?.() ?? [])
		.filter((room) => room?.getMyMembership?.() === "invite")
		.map((room) => {
			const inviteEvent = selfId ? stateEvent(room, EVENT_TYPE.roomMember, selfId) : null;
			const inviter = inviteEvent?.getSender?.() ?? room.getMember?.(selfId)?.sender ?? null;
			const peer = peers.get(room.roomId) ?? (inviter && inviter !== selfId ? inviter : null);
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
	const byId = new Map(rooms.map((room) => [room.roomId, room]));
	const content = (() => {
		try {
			return client?.getAccountData?.(EVENT_TYPE.direct)?.getContent?.() ?? {};
		} catch {
			return {};
		}
	})();
	const result = [];
	for (const [peer, roomIds] of Object.entries(content ?? {})) {
		if (!Array.isArray(roomIds)) continue;
		for (const roomId of roomIds) {
			const room = byId.get(roomId);
			if (room && room.getMyMembership?.() === "join" && !isSpace(room)) {
				result.push({ roomId, peer });
				break;
			}
		}
	}
	return result.sort((a, b) =>
		lastEventTs(byId.get(b.roomId)) - lastEventTs(byId.get(a.roomId))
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

const displayNameOf = (candidates, userId) => {
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.trim() && candidate !== userId) return candidate.trim();
	}
	return localpartOf(userId) || userId;
};

export const userView = (client, room, userId) => {
	if (!userId) return null;
	const member = room?.getMember?.(userId) ?? null;
	const user = member?.user ?? client?.getUser?.(userId) ?? null;
	return {
		id: userId,
		name: displayNameOf([member?.rawDisplayName, member?.name, user?.displayName, user?.rawDisplayName], userId),
		presence: userPresenceOf(user),
		powerLevel: member?.powerLevel ?? 0,
		membership: member?.membership ?? null,
		ghost: isGhost(userId),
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
	const explicitName = stateEvent(room, EVENT_TYPE.roomName, "");
	const topicContent = stateEvent(room, EVENT_TYPE.roomTopic, "")?.getContent?.() ?? {};
	const topic = typeof topicContent.topic === "string" && topicContent.topic.trim() ? topicContent.topic : null;

	let name = typeof room.name === "string" && room.name.trim() ? room.name : "";
	if (peer && !explicitName) {
		// No explicit m.room.name: a DM is named after the peer, not the
		// SDK-computed hero name (which can lag lazy-loaded members).
		name = userView(client, room, peer)?.name ?? localpartOf(peer);
	}
	if (!name) {
		const alias = room.getCanonicalAlias?.();
		name = alias ? alias.replace(/^#/, "").split(":")[0] : localpartOf(room.roomId) || room.roomId;
	}

	const avatarMxc = room.getMxcAvatarUrl?.() ?? stateEvent(room, EVENT_TYPE.roomAvatar, "")?.getContent?.()?.url;
	const joinRule = stateEvent(room, EVENT_TYPE.roomJoinRules, "")?.getContent?.()?.join_rule;
	const notificationCount = (type) => {
		try { return room.getUnreadNotificationCount?.(type) ?? 0; } catch { return 0; }
	};
	return {
		id: room.roomId,
		name,
		topic,
		encrypted: stateEvent(room, EVENT_TYPE.roomEncryption, "") !== null || client?.isRoomEncrypted?.(room.roomId) === true,
		public: joinRule === "public",
		kind: peer ? "dm" : "room",
		bridged: isBridgedRoom(room),
		peer,
		avatarUrl: peer ? null : mxcToHttp(client, avatarMxc),
		membersCount: room.getJoinedMemberCount?.() ?? 0,
		unreadTotal: notificationCount("total"),
		unreadHighlights: notificationCount("highlight")
	};
};

const spaceChildren = (room) => {
	const events = stateEvent(room, EVENT_TYPE.spaceChild) ?? [];
	const children = [];
	for (const event of events) {
		const roomId = event.getStateKey?.();
		const content = event.getContent?.() ?? {};
		// An empty content means the child was removed from the space.
		if (!roomId || !content || Object.keys(content).length === 0) continue;
		children.push({
			roomId,
			order: content.order,
			suggested: content.suggested === true,
			via: Array.isArray(content.via) ? content.via.filter((entry) => typeof entry === "string" && entry) : [],
			sectionId: typeof content[SPACE_SECTION_FIELD] === "string" && content[SPACE_SECTION_FIELD] ? content[SPACE_SECTION_FIELD] : null
		});
	}
	return children;
};

// One named section of a space: state_key is the stable section id,
// content is { name, order }. Empty content (deleted section) and
// nameless events are ignored; rooms pointing at a deleted section
// fall back to the unsectioned group in computeSpaces.
const spaceSections = (room) => {
	const events = stateEvent(room, EVENT_TYPE.spaceSection) ?? [];
	const sections = [];
	for (const event of events) {
		const id = event.getStateKey?.();
		const content = event.getContent?.() ?? {};
		const name = typeof content.name === "string" ? content.name.trim() : "";
		if (!id || !name) continue;
		sections.push({ id, name, order: content.order });
	}
	return sections.sort(compareByOrderThen((a, b) => a.name.localeCompare(b.name) || compareStrings(a.id, b.id)));
};

export const spaceChildEntry = (room, roomId) =>
	spaceChildren(room).find((child) => child.roomId === roomId) ?? null;

// Section management is shared space state: it needs permission to
// send both the section definitions and the child assignments.
export const canManageSpaceSections = (client, spaceId) => {
	const room = client?.getRoom?.(spaceId) ?? null;
	const selfId = client?.getUserId?.() ?? null;
	if (!room || !selfId) return false;
	const maySend = (type) => {
		try {
			return room.currentState?.maySendStateEvent?.(type, selfId) === true;
		} catch {
			return false;
		}
	};
	return maySend(EVENT_TYPE.spaceSection) && maySend(EVENT_TYPE.spaceChild);
};

// Joined spaces in rail order (alphabetical — Matrix defines no global
// space order), each with its joined, non-space, non-DM child rooms in
// m.space.child order, grouped into the space's named sections
// (shared fr.wixonic.flow.space_section state) followed by one
// trailing unsectioned group. Joined rooms that belong to no space
// and are not DMs surface in a virtual "Home" space so a fresh
// account (or a matrix.org login without spaces) is not faced with
// an empty app; the virtual entry disappears as soon as every room
// is covered by a real space or a DM.
export const computeSpaces = (client) => {
	const rooms = joinedRooms(client);
	const dmIds = new Set(
		directMessageRooms(client).map(({ roomId }) => roomId)
	);
	const byId = new Map(rooms.map((room) => [room.roomId, room]));

	const coveredIds = new Set();
	const spaces = [];
	for (const room of rooms.filter(isSpace)) {
		const children = spaceChildren(room);
		for (const child of children) coveredIds.add(child.roomId);
		const visible = children
			.filter((child) => {
				const target = byId.get(child.roomId);
				return target && !isSpace(target) && !dmIds.has(child.roomId);
			})
			.sort(compareByOrderThen((a, b) => compareStrings(a.roomId, b.roomId)));
		const sectionDefs = spaceSections(room);
		const roomsBySection = new Map(sectionDefs.map((section) => [section.id, []]));
		const unsectioned = [];
		for (const child of visible) {
			if (child.sectionId && roomsBySection.has(child.sectionId)) roomsBySection.get(child.sectionId).push(child.roomId);
			else unsectioned.push(child.roomId);
		}
		const sections = sectionDefs.map((section) => ({
			id: section.id,
			name: section.name,
			order: section.order ?? null,
			rooms: roomsBySection.get(section.id) ?? []
		}));
		if (sections.length === 0 || unsectioned.length > 0) {
			sections.push({ id: null, name: null, order: null, rooms: unsectioned });
		}
		const view = roomView(client, room);
		spaces.push({
			id: room.roomId,
			name: view?.name ?? localpartOf(room.roomId),
			initials: initialsOf(view?.name, room.roomId),
			avatarUrl: view?.avatarUrl ?? null,
			virtual: false,
			sections
		});
	}
	spaces.sort((a, b) => a.name.localeCompare(b.name) || compareStrings(a.id, b.id));

	const orphans = rooms
		.filter((room) => !isSpace(room) && !dmIds.has(room.roomId) && !coveredIds.has(room.roomId))
		.map((room) => room.roomId)
		.sort((a, b) => compareStrings(roomView(client, byId.get(a))?.name ?? a, roomView(client, byId.get(b))?.name ?? b) || compareStrings(a, b));
	if (orphans.length > 0) {
		spaces.unshift({
			id: HOME_SPACE_ID,
			name: HOME_SPACE_NAME,
			initials: initialsOf(HOME_SPACE_NAME),
			avatarUrl: null,
			virtual: true,
			sections: [{ id: null, name: null, order: null, rooms: orphans }]
		});
	}
	return spaces;
};

// ---- Messages -------------------------------------------------------
// Returns null for events that are not part of the main room timeline
// (state events, thread replies, ...). Decrypted content comes from
// getContent(), which already yields the replacing (edited) content.

// A reply's plain `body` starts with the Matrix fallback for clients
// that ignore m.in_reply_to / <mx-reply>: the quoted message, each line
// prefixed with "> ", then a blank line, then the actual reply text
// (some clients prefix the quoted sender: "> <@alice:…> …"). We render
// the quote from the replied-to event itself, so the fallback has to
// go or it shows twice — once as the reply preview, once
// verbatim in the body. Only the leading quoted block is dropped, and
// only by messageView for actual replies: a ">" quote further down a
// reply, or anywhere in a non-reply message, is user content. Bodies
// without the fallback (attachment replies, the Discord bridge) pass
// through untouched.
export const stripReplyFallback = (body) => {
	if (typeof body !== "string") return "";
	const lines = body.split("\n");
	let index = 0;
	while (index < lines.length && (lines[index] === ">" || lines[index].startsWith("> "))) index += 1;
	if (index === 0) return body;
	// One blank line separates the fallback from the reply itself.
	if (lines[index] === "") index += 1;
	const text = lines.slice(index).join("\n");
	// A body that is only the fallback (empty reply text) stays as-is
	// rather than rendering an empty message.
	return text.trim() ? text : body;
};

// Room/member state changes rendered as discreet system lines. Returns
// null for events that are not (meaningfully) a change.
const systemViewFor = (event) => {
	if (event.isRedacted?.() === true) return null;
	const type = event.getType();
	const content = event.getContent?.() ?? {};
	const prev = event.getPrevContent?.() ?? {};
	const senderId = event.getSender?.() ?? null;
	const make = (system) => ({ ...baseMessage(event), system });
	const reason = (value) => typeof value === "string" && value ? value : null;

	if (type === EVENT_TYPE.roomMember) {
		const targetId = event.getStateKey?.() ?? senderId;
		const membership = content.membership ?? null;
		const prevMembership = prev.membership ?? null;
		const actorTarget = { actorId: senderId, targetId };
		if (membership === "join" && prevMembership !== "join") return make({ ...actorTarget, kind: "member-join" });
		if (membership === "join" && prevMembership === "join") {
			if ((prev.displayname ?? "") !== (content.displayname ?? "")) {
				return make({ ...actorTarget, kind: "member-name", fromText: prev.displayname ?? "", toText: content.displayname ?? "" });
			}
			if ((prev.avatar_url ?? null) !== (content.avatar_url ?? null)) return make({ ...actorTarget, kind: "member-avatar" });
			return null;
		}
		if (membership === "leave") return make({ ...actorTarget, kind: senderId === targetId ? "member-leave" : "member-kick", reason: reason(content.reason) });
		if (membership === "ban") return make({ ...actorTarget, kind: "member-ban", reason: reason(content.reason) });
		if (membership === "invite") return make({ ...actorTarget, kind: "member-invite" });
		if (membership === "knock") return make({ ...actorTarget, kind: "member-knock" });
		return null;
	}
	if (type === EVENT_TYPE.roomName) {
		const toText = typeof content.name === "string" ? content.name : "";
		if (toText === (prev.name ?? "")) return null;
		return make({ actorId: senderId, targetId: null, kind: "room-name", fromText: prev.name ?? "", toText });
	}
	if (type === EVENT_TYPE.roomAvatar) {
		const fromText = typeof prev.url === "string" ? prev.url : null;
		const toText = typeof content.url === "string" ? content.url : null;
		if (fromText === toText) return null;
		return make({ actorId: senderId, targetId: null, kind: "room-avatar", fromText, toText });
	}
	if (type === EVENT_TYPE.roomTopic) {
		const toText = typeof content.topic === "string" ? content.topic : "";
		if (toText === (prev.topic ?? "")) return null;
		return make({ actorId: senderId, targetId: null, kind: "room-topic", fromText: prev.topic ?? "", toText });
	}
	return null;
};

export const messageView = (event) => {
	if (!event?.getId?.() || !event?.getType?.()) return null;

	const isEncryptedMessage = event.getWireType?.() === EVENT_TYPE.roomEncrypted || event.getType() === EVENT_TYPE.roomMessage;
	if (isEncryptedMessage && event.isBeingDecrypted?.()) {
		return baseMessage(event, { pending: true });
	}
	if (isEncryptedMessage && event.isDecryptionFailure?.()) {
		return baseMessage(event, { decryptionFailure: true });
	}
	const systemView = systemViewFor(event);
	if (systemView) return systemView;
	if (event.getType() !== EVENT_TYPE.roomMessage) return null;

	const content = event.getContent?.() ?? {};
	const relatesTo = content["m.relates_to"] ?? {};
	// Thread replies live in their own timeline, never the main one.
	// (Wire key is `rel_type`; `relType` accepted defensively.)
	if ((relatesTo.rel_type ?? relatesTo.relType) === "m.thread") return null;

	const msgtype = typeof content.msgtype === "string" ? content.msgtype : "m.text";
	let file = null;
	// Encrypted attachments carry content.file {url,key,iv,hashes}
	// instead of a plain content.url (Element E2EE images/files).
	// Without this they rendered as bare filename text.
	const encryptedFile = content.file && typeof content.file === "object" && typeof content.file.url === "string"
		? content.file
		: null;
	const mxcUrl = (typeof content.url === "string" && content.url) || encryptedFile?.url || null;
	if (mxcUrl) {
		const info = content.info && typeof content.info === "object" ? content.info : {};
		const thumbnailFile = info.thumbnail_file && typeof info.thumbnail_file === "object" && typeof info.thumbnail_file.url === "string"
			? info.thumbnail_file
			: null;
		const audioExt = content["org.matrix.msc1767.audio"] ?? content["m.audio"] ?? null;
		const waveform = Array.isArray(audioExt?.waveform)
			? audioExt.waveform.filter((value) => Number.isFinite(value))
			: null;
		const durationMs = Number.isFinite(info.duration)
			? info.duration
			: (Number.isFinite(audioExt?.duration) ? audioExt.duration : null);
		file = {
			name: typeof content.body === "string" && content.body ? content.body : "File",
			sizeBytes: Number.isFinite(info.size) ? info.size : null,
			mimetype: typeof info.mimetype === "string" ? info.mimetype : null,
			width: Number.isFinite(info.w) ? info.w : null,
			height: Number.isFinite(info.h) ? info.h : null,
			durationMs,
			waveform,
			// Discord gifv embeds relayed as video by the bridge.
			gifv: content["fr.wixonic.flow.gifv"] === true || info.gifv === true,
			thumbnailUrl: (typeof info.thumbnail_url === "string" && info.thumbnail_url) || thumbnailFile?.url || null,
			thumbnailEncryptedFile: thumbnailFile,
			thumbnailMimetype: typeof info.thumbnail_info?.mimetype === "string" ? info.thumbnail_info.mimetype : null,
			mxcUrl,
			encryptedFile: encryptedFile && encryptedFile.url === mxcUrl ? encryptedFile : null
		};
	}
	// getContent() already yields the replacing (edited) content; the
	// original body tells us whether an edit ever happened.
	const original = event.getOriginalContent?.() ?? content;
	const replyToId = relatesTo["m.in_reply_to"]?.event_id ?? null;
	const format = typeof content.format === "string" ? content.format : null;
	const formattedBody = typeof content.formatted_body === "string" ? content.formatted_body : null;
	return {
		...baseMessage(event),
		msgtype,
		text: typeof content.body === "string"
			? (replyToId ? stripReplyFallback(content.body) : content.body)
			: "",
		format,
		formattedBody,
		replyToId,
		// FLow ephemeral marker (board C5): only the namespaced flag
		// counts, no producer exists yet.
		ephemeral: content["fr.wixonic.flow.ephemeral"] === true,
		redacted: event.isRedacted?.() === true,
		edited: !event.isRedacted?.() && original?.body !== content.body,
		file
	};
};

const baseMessage = (event, extra = {}) => ({
	id: event.getId(),
	authorId: event.getSender() ?? null,
	timestamp: event.getTs?.() ?? 0,
	msgtype: null,
	text: "",
	system: null,
	format: null,
	formattedBody: null,
	replyToId: null,
	redacted: false,
	edited: false,
	pending: false,
	decryptionFailure: false,
	// Local-echo sending state ("sending" | "sent" | "not_sent" | null).
	sendStatus: event.status ?? null,
	sendFailed: event.status === "not_sent",
	file: null,
	...extra
});

// Aggregated m.reaction annotations for one event, most reacted first:
// [{ key, displayKey, fallback, flowEmoji, count, mine, mineEventId }].
// `key` is the standard emoji (or flow:<id> for FLow custom emojis, which are
// grouped on their own pill; `fallback`/`displayKey` carry the standard
// Unicode key for Matrix/Discord-compatible toggling).
export const reactionsFor = (room, eventId, selfId) => {
	if (!room || !eventId) return [];
	try {
		const relations = room.relations?.getChildEventsForEvent?.(eventId, "m.annotation", "m.reaction");
		if (!relations) return [];
		const byKey = new Map();
		const add = (event) => {
			const content = event.getContent?.() ?? {};
			const rel = content["m.relates_to"] ?? {};
			const key = rel.key;
			if (typeof key !== "string" || !key) return;
			// FLow custom emojis are grouped separately from their standard
			// fallback so FLow shows two distinct pills.
			const flowEmoji = content["fr.wixonic.flow.emoji"] && typeof content["fr.wixonic.flow.emoji"] === "object"
				? content["fr.wixonic.flow.emoji"]
				: null;
			const effectiveKey = flowEmoji?.id ? `flow:${flowEmoji.id}` : key;
			const displayKey = flowEmoji?.mxcUrl ?? key;
			const entry = byKey.get(effectiveKey) ?? {
				key: effectiveKey,
				displayKey,
				fallback: key,
				flowEmoji,
				count: 0,
				mine: false,
				mineEventId: null
			};
			entry.count += 1;
			if (selfId && event.getSender?.() === selfId) {
				entry.mine = true;
				entry.mineEventId = event.getId?.() ?? entry.mineEventId;
			}
			byKey.set(effectiveKey, entry);
		};
		const sorted = relations.getSortedAnnotationsByKey?.();
		if (sorted) {
			for (const [, events] of sorted) {
				// The SDK never prunes a key from sortedAnnotationsByKey
				// when its last reaction is removed/redacted: the set is
				// left empty, and must not render as a pill with count 0.
				if (!events?.size) continue;
				for (const event of events) add(event);
			}
		} else {
			for (const event of relations.getRelations?.() ?? []) add(event);
		}
		return [...byKey.values()]
			.filter((entry) => entry.count > 0)
			.sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
	} catch {
		return [];
	}
};

// User ids (excluding self) currently typing in the room, in member order.
export const typingUserIds = (room, selfId) => {
	try {
		const members = room?.getJoinedMembers?.() ?? room?.getMembersWithMembership?.("join") ?? [];
		return members.filter((member) => member.typing && member.userId !== selfId).map((member) => member.userId);
	} catch {
		return [];
	}
};

export const timelineMessageViews = (events) => (events ?? []).map((event) => messageView(event)).filter(Boolean);

// Events of the unfiltered timeline set, oldest first, following the
// backwards neighbour chain from the live timeline (joined timelines
// only, which is how the SDK itself stitches paginated chunks).
export const timelineChainEvents = (room) => {
	const timelineSet = room?.getUnfilteredTimelineSet?.();
	if (!timelineSet?.getLiveTimeline) return room?.getLiveTimeline?.().getEvents?.() ?? [];
	const chain = [];
	let cursor = timelineSet.getLiveTimeline();
	const seen = new Set();
	while (cursor && !seen.has(cursor)) {
		seen.add(cursor);
		chain.push(cursor);
		cursor = cursor.getNeighbouringTimeline?.(BACKWARD) ?? null;
	}
	return chain.reverse().flatMap((timeline) => timeline.getEvents?.() ?? []);
};

export const oldestTimeline = (room) => {
	const timelineSet = room?.getUnfilteredTimelineSet?.();
	if (!timelineSet?.getLiveTimeline) return room?.getLiveTimeline?.() ?? null;
	let cursor = timelineSet.getLiveTimeline();
	const seen = new Set();
	while (!seen.has(cursor)) {
		seen.add(cursor);
		const previous = cursor.getNeighbouringTimeline?.(BACKWARD) ?? null;
		if (!previous) break;
		cursor = previous;
	}
	return cursor;
};

export const hasEarlierHistory = (room) => {
	const token = oldestTimeline(room)?.getPaginationToken?.(BACKWARD);
	return typeof token === "string" && token.length > 0;
};

export const hasRoomCreateEvent = (room) =>
	timelineChainEvents(room).some((event) => event?.getType?.() === EVENT_TYPE.roomCreate);
