import { ClientEvent, MatrixEventEvent, RoomEvent, RoomMemberEvent, RoomStateEvent, SyncState, UserEvent } from "matrix-js-sdk";

import {
	computeSpaces,
	directMessageRooms,
	invitedRooms,
	directPeersByRoom,
	lastEventTs,
	localpartOf,
	memberViews,
	messageView,
	reactionsFor,
	roomView,
	typingUserIds,
	userView
} from "./mapping.js";

// Single SDK-backed store replacing the retired mock data.js.
//
// Components read view models through the getters below (computed from
// the live SDK objects on each call) and subscribe() to change
// descriptors:
//
//   { type: "sync" }                                   sync state changed
//   { type: "structure", roomId? }                     spaces/DMs/rooms changed
//   { type: "timeline", roomId, event, toStartOfTimeline, removed }
//   { type: "timeline-reset", roomId }
//   { type: "message", roomId, eventId, event? }       decrypted/edited/redacted
//   { type: "local-echo", roomId, event, oldEventId }  own send status/id changed
//   { type: "relations", roomId, eventId? }            reactions changed
//   { type: "typing", roomId, userId, typing }
//   { type: "members", roomId, userId }
//   { type: "user", userId }                           presence/name/avatar
//
// Descriptors from one SDK burst are coalesced and flushed together on
// a microtask so an initial sync does not re-render views per event.

export const uiState = {
	view: "space", // "space" | "dm"
	spaceId: null, // includes the virtual "home" space id
	roomId: null,
	collapsedSections: new Set()
};

const STRUCTURE_STATE_TYPES = new Set([
	"m.space.child",
	"m.space.parent",
	"m.room.name",
	"m.room.topic",
	"m.room.encryption",
	"m.room.avatar",
	"m.room.create",
	"m.room.canonical_alias"
]);

let client = null;
let declaredSelfPresence = null;
let started = false;
let ready = false;
let syncState = null;
let syncError = null;
let bindings = [];
let queue = [];
let flushScheduled = false;
const listeners = new Set();

const flush = () => {
	flushScheduled = false;
	const batch = queue;
	queue = [];
	for (const descriptor of batch) {
		for (const listener of [...listeners]) listener(descriptor);
	}
};

const notify = (descriptor) => {
	queue.push(descriptor);
	if (!flushScheduled) {
		flushScheduled = true;
		queueMicrotask(flush);
	}
};

const on = (event, handler) => {
	client.on(event, handler);
	bindings.push([event, handler]);
};

const attachListeners = () => {
	on(ClientEvent.Sync, (state, _prevState, data) => {
		syncState = state;
		if (state === SyncState.Prepared) {
			ready = true;
			// Declare ourselves online once ready: nothing else in
			// the client sets presence, and every dot showed offline.
			// Some servers never echo our own presence back into the
			// SDK user object, so a successful PUT is remembered and
			// used for our own dot (see getUserView).
			// Minimal body only: Synapse rejects extra fields with a
			// 400 ("Unable to parse state") on some deployments.
			client?.setPresence?.({ presence: "online" })
				?.then(() => {
					declaredSelfPresence = "online";
					// Refresh self-dependent views (you-bar, members
					// count) now that our own dot flips to online.
					notify({ type: "user", userId: client.getUserId?.() });
				})
				?.catch(() => {});
		}
		syncError = state === SyncState.Error ? (data?.error ?? syncError) : syncError;
		notify({ type: "sync", state });
		// The first prepared sync populates every room at once; let
		// listeners re-read the full structure after the sync event.
		if (state === SyncState.Prepared) notify({ type: "structure" });
	});
	on(ClientEvent.Room, () => notify({ type: "structure" }));
	on(ClientEvent.DeleteRoom, () => notify({ type: "structure" }));
	on(ClientEvent.AccountData, (event) => {
		if (event.getType() === "m.direct") notify({ type: "structure" });
	});
	on(RoomEvent.Timeline, (event, room, toStartOfTimeline, removed, data) => {
		if (!room) return;
		// Only the unfiltered timeline set feeds the main view; thread
		// timelines and thread-list sets must not append here.
		const timelineSet = data?.timeline?.getTimelineSet?.();
		if (timelineSet && room.getUnfilteredTimelineSet && timelineSet !== room.getUnfilteredTimelineSet()) return;
		notify({ type: "timeline", roomId: room.roomId, event, toStartOfTimeline: Boolean(toStartOfTimeline), removed: Boolean(removed) });
		if (event.getType?.() === "m.reaction") {
			const targetId = event.getContent?.()?.["m.relates_to"]?.event_id;
			if (targetId) notify({ type: "relations", roomId: room.roomId, eventId: targetId });
		}
	});
	on(RoomEvent.TimelineReset, (room) => {
		if (room) notify({ type: "timeline-reset", roomId: room.roomId });
	});
	on(RoomEvent.Name, (room) => notify({ type: "structure", roomId: room?.roomId }));
	on(RoomEvent.UnreadNotifications, (room) => notify({ type: "structure", roomId: room?.roomId }));
	on(RoomEvent.LocalEchoUpdated, (event, room, oldEventId) => {
		if (room) notify({ type: "local-echo", roomId: room.roomId, event, oldEventId: oldEventId ?? null });
	});
	on(RoomEvent.Redaction, (event, room) => {
		notify({ type: "message", roomId: room?.roomId, eventId: event.event?.redacts ?? null });
		// The redacted event may itself be a reaction: refresh pills
		// room-wide (parent lookup pre-redaction is best-effort via
		// BeforeRedaction below).
		if (room) notify({ type: "relations", roomId: room.roomId });
	});
	on(MatrixEventEvent.BeforeRedaction, (event) => {
		const roomId = event.getRoomId?.();
		const targetId = event.getContent?.()?.["m.relates_to"]?.event_id;
		if (roomId && event.getType?.() === "m.reaction" && targetId) {
			notify({ type: "relations", roomId, eventId: targetId });
		}
	});
	on(RoomMemberEvent.Typing, (_event, member) => {
		if (member) notify({ type: "typing", roomId: member.roomId, userId: member.userId, typing: Boolean(member.typing) });
	});
	on(RoomStateEvent.Events, (event, state) => {
		if (STRUCTURE_STATE_TYPES.has(event.getType())) notify({ type: "structure", roomId: state.roomId });
	});
	on(RoomStateEvent.Members, (_event, _state, member) => {
		if (member) notify({ type: "members", roomId: member.roomId, userId: member.userId });
	});
	for (const userEvent of [UserEvent.Presence, UserEvent.DisplayName, UserEvent.AvatarUrl]) {
		on(userEvent, (_event, user) => {
			if (user) notify({ type: "user", userId: user.userId });
		});
	}
	for (const eventType of [MatrixEventEvent.Decrypted, MatrixEventEvent.Replaced]) {
		on(eventType, (event) => {
			const roomId = event.getRoomId?.();
			if (roomId) notify({ type: "message", roomId, eventId: event.getId?.(), event });
		});
	}
};

export const store = {
	get client() {
		return client;
	},
	get ready() {
		return ready;
	},
	get syncState() {
		return syncState;
	},
	get syncError() {
		return syncError;
	},
	get selfId() {
		return client?.getUserId?.() ?? null;
	},

	subscribe(listener) {
		listeners.add(listener);
		return () => listeners.delete(listener);
	},

	start(nextClient) {
		if (!nextClient) return;
		if (started && client === nextClient) return;
		this.stop();
		client = nextClient;
		ready = false;
		syncState = null;
		syncError = null;
		attachListeners();
		started = true;
		// Lazy loading stays off for now: member lists are complete
		// from the initial sync (small homeserver, demo-scale rooms).
		// Revisit together with explicit member fetching on room open.
		nextClient.startClient({ lazyLoadMembers: false }).catch((error) => {
			syncError = error;
			notify({ type: "sync", state: SyncState.Error });
		});
	},

	stop() {
		if (client) {
			for (const [event, handler] of bindings) client.removeListener?.(event, handler);
			try {
				client.stopClient();
			} catch {
				// Already stopped.
			}
		}
		bindings = [];
		queue = [];
		client = null;
		started = false;
		ready = false;
		syncState = null;
	},

	// -- View-model getters (null/empty before start) --

	getSpaces() {
		return client ? computeSpaces(client) : [];
	},

	getSpace(spaceId) {
		return this.getSpaces().find((space) => space.id === spaceId) ?? null;
	},

	getDirectMessages() {
		return client ? directMessageRooms(client) : [];
	},

	getInvitedRooms() {
		return client ? invitedRooms(client) : [];
	},

	// Accept an invite. When the peer is known and this is a DM, record
	// the room in m.direct (as Element does on accept) so the room lands
	// in Direct Messages instead of the orphan "Home" space.
	async joinRoom(roomId, peer = null) {
		if (!client || !roomId) return false;
		await client.joinRoom(roomId);
		if (peer) {
			try {
				const current = client.getAccountData?.("m.direct")?.getContent?.() ?? {};
				const rooms = Array.isArray(current[peer]) ? current[peer] : [];
				if (!rooms.includes(roomId)) {
					await client.setAccountData("m.direct", { ...current, [peer]: [roomId, ...rooms] });
				}
			} catch {
				// The join itself succeeded; m.direct bookkeeping is best-effort.
			}
		}
		notify({ type: "structure", roomId });
		return true;
	},

	getRoom(roomId) {
		return client?.getRoom?.(roomId) ?? null;
	},

	getRoomView(roomId) {
		if (!client || !roomId) return null;
		const room = this.getRoom(roomId);
		if (!room) return null;
		return roomView(client, room, directPeersByRoom(client).get(roomId) ?? null);
	},

	getMembers(roomId) {
		const room = this.getRoom(roomId);
		if (!room || !client) return [];
		const views = memberViews(client, room);
		// Same self-presence correction as getUserView: the members
		// panel (and its online count) must not show us offline.
		if (!declaredSelfPresence) return views;
		return views.map((view) => (view.id === this.selfId && view.presence === "offline"
			? { ...view, presence: declaredSelfPresence }
			: view));
	},

	getUserView(roomId, userId) {
		if (!userId) return null;
		const room = roomId ? this.getRoom(roomId) : null;
		if (client) {
			const view = userView(client, room, userId);
			// Our own SDK user presence may stay "offline" when the
			// server does not echo our declared presence back.
			if (view && userId === this.selfId && declaredSelfPresence && view.presence === "offline") {
				return { ...view, presence: declaredSelfPresence };
			}
			return view;
		}
		return { id: userId, name: localpartOf(userId), presence: "offline", powerLevel: 0, membership: null, ghost: false, avatarUrl: null };
	},

	// Reply preview source: the parent event's view model, if loaded.
	getMessageView(roomId, eventId) {
		const room = this.getRoom(roomId);
		const event = room?.findEventById?.(eventId);
		return event ? messageView(event) : null;
	},

	getReactions(roomId, eventId) {
		const room = this.getRoom(roomId);
		return room ? reactionsFor(room, eventId, this.selfId) : [];
	},

	getTypingUserIds(roomId) {
		const room = this.getRoom(roomId);
		return room ? typingUserIds(room, this.selfId) : [];
	},

	lastEventTs(roomId) {
		const room = this.getRoom(roomId);
		return room ? lastEventTs(room) : 0;
	}
};
