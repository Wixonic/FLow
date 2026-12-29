import { local_storage } from "../../../../../shared/storage.js";
import { MEDIA_QUERIES, PANEL_BOUNDS, STORAGE_KEYS } from "../../../../scripts/config.js";
import { element as el } from "../../../../scripts/lib/element.js";
import { applyIcon } from "../../../../scripts/lib/icon.js";
import { PanelResizer } from "../../../../scripts/lib/panel-resizer.js";
import { closeAllDrawers } from "../../../../scripts/lib/drawers.js";
import { closeModerationPanel, createSpaceModerationButton, decorateRoomModerationRow } from "../../../../scripts/lib/moderation.js";
import { store, uiState } from "../../../../scripts/matrix/store.js";
import { openCreateRoomDialog, openRoomSettingsDialog, openSectionDialog, openSpaceSettingsDialog } from "../../../../scripts/lib/space-room-ui.js";
import { canManageSpaceSections } from "../../../../scripts/matrix/mapping.js";

import { displayRoom } from "./room.js";
import { roomIcon } from "./room-icon.js";
import { userAvatar } from "./user.js";

let current_cleanup = null;
let list_unsubscribe = null;

export const cleanupRoomList = () => {
	list_unsubscribe?.();
	list_unsubscribe = null;
	current_cleanup?.();
	current_cleanup = null;
};

export const selectRoom = (container, room_id) => {
	if (!room_id) return;
	closeModerationPanel(container);
	current_cleanup?.();
	current_cleanup = displayRoom(container, room_id);
	closeAllDrawers(container);

	document.querySelectorAll(".rooms .room.selected").forEach((row) => row.classList.remove("selected"));
	for (const row of container.querySelectorAll(".rooms .room")) {
		if (row.dataset.roomId === room_id) {
			row.classList.add("selected");
			row.querySelector(".room-badge, .room-unread-dot")?.remove();
		}
	}
	rendered_list_signature = roomListSignature();
};

export const clearSelectedRoom = (container) => {
	closeModerationPanel(container);
	current_cleanup?.();
	current_cleanup = null;
	uiState.roomId = null;
	const header = container.querySelector(".header");
	const messages = container.querySelector(".messages");
	const members = container.querySelector(".members");
	if (header) header.replaceChildren();
	if (messages) messages.replaceChildren();
	if (members) members.replaceChildren();
	const composer = container.querySelector(".message-input");
	if (composer) {
		composer.placeholder = "";
		composer.removeAttribute("data-placeholder");
	}
	rendered_list_signature = roomListSignature();
};

// Room ids visible in the current list, in display order.
export const currentRoomIds = () => {
	if (uiState.view === "dm") return store.getDirectMessages().map(({ roomId: room_id }) => room_id);
	const space = uiState.spaceId ? store.getSpace(uiState.spaceId) : null;
	return space ? space.sections.flatMap((section) => section.rooms) : [];
};

const roomRow = (room) => {
	const row = el("div", "room");
	row.dataset.roomId = room.id;
	row.setAttribute("role", "button");
	row.setAttribute("tabindex", "0");
	const selected = uiState.roomId === room.id;
	if (selected) row.classList.add("selected");
	if (room.unreadTotal > 0 || room.unreadHighlights > 0) row.classList.add("unread");

	row.append(roomIcon(room), el("div", "name", room.name));

	// Unread: a discreet dot. Mentions/replies (highlights): a plain
	// number badge in the same style. No badge on the open room.
	if (!selected) {
		if (room.unreadHighlights > 0) row.append(el("span", "room-badge", String(room.unreadHighlights)));
		else if (room.unreadTotal > 0) row.append(el("span", "room-unread-dot"));
	}

	const settings = el("button", "settings");
	settings.setAttribute("tooltip", "Room settings");
	settings.setAttribute("aria-label", "Room settings");
	void applyIcon(settings, "gear");
	settings.addEventListener("click", (event) => {
		event.stopPropagation();
		const app_container = event.target.closest(".flow-app");
		openRoomSettingsDialog(store.client, room.id, {
			spaceId: uiState.spaceId,
			onUpdated: () => {
				if (app_container) renderRoomList(app_container);
			}
		});
	});
	row.append(settings);
	decorateRoomModerationRow(row, store.client, room.id);

	return row;
};

const inviteRow = (invite) => {
	const row = el("div", "room invite");
	row.dataset.roomId = invite.id;
	row.dataset.invite = "true";
	if (invite.inviter) row.setAttribute("tooltip", `Invited by ${invite.inviter}`);

	const icon = el("span", "room-icon");
	icon.append(userAvatar(store.getUserView(invite.id, invite.peer ?? invite.inviter)));
	row.append(icon, el("div", "name", invite.name));

	// Persistent inline error: a hover tooltip alone is easy to miss (and
	// only fires on a fresh mouseover, which a just-clicked button misses).
	const error = el("div", "room-list-hint join-error", "Join failed.");
	error.hidden = true;

	const join = el("button", "join-invite", "Join");
	join.addEventListener("click", async () => {
		join.disabled = true;
		join.textContent = "Joining…";
		error.hidden = true;
		try {
			await store.joinRoom(invite.id, invite.peer);
		} catch {
			join.disabled = false;
			join.textContent = "Retry";
			error.hidden = false;
		}
	});
	row.append(join);

	const wrapper = el("div", "invite-entry");
	wrapper.append(row, error);

	return wrapper;
};

const sectionElement = (space, section) => {
	const section_key = `${space.id}/${section.id}`;
	const collapsed = uiState.collapsedSections.has(section_key);

	const header = el("div", "section-header");
	if (collapsed) header.classList.add("collapsed");
	header.dataset.sectionKey = section_key;
	header.setAttribute("role", "button");
	header.setAttribute("tabindex", "0");
	header.setAttribute("aria-expanded", String(!collapsed));

	const collapse = el("span", "collapse");
	void applyIcon(collapse, "caret-down");
	header.append(collapse, el("div", "name", section.name));

	// Section management is shared state: without state permission
	// the header is a plain collapsible label.
	if (!space.virtual && canManageSpaceSections(store.client, space.id)) {
		const settings = el("button", "settings");
		settings.setAttribute("tooltip", "Configure section");
		settings.setAttribute("aria-label", "Configure section");
		void applyIcon(settings, "gear");

		const create_room = el("button", "create-room");
		create_room.setAttribute("tooltip", "Create room");
		create_room.setAttribute("aria-label", "Create room");
		void applyIcon(create_room, "plus");

		create_room.addEventListener("click", (event) => {
			event.stopPropagation();
			const app_container = event.target.closest(".flow-app");
			openCreateRoomDialog(store.client, space.id, (room_id) => {
				selectRoom(app_container, room_id);
			}, { sectionId: section.id });
		});

		settings.addEventListener("click", (event) => {
			event.stopPropagation();
			const app_container = event.target.closest(".flow-app");
			openSectionDialog(store.client, space.id, section.id, {
				onUpdated: () => {
					if (app_container) renderRoomList(app_container);
				}
			});
		});

		header.append(settings, create_room);
	}

	const container = el("div", `section-container${collapsed ? " collapsed" : ""}`);
	const section_rooms = el("div", "section-rooms");
	for (const room_id of section.rooms) {
		const room = store.getRoomView(room_id);
		if (room) section_rooms.append(roomRow(room));
	}
	container.append(section_rooms);

	const wrapper = el("div", "section");
	wrapper.append(header, container);
	return wrapper;
};

const createRoomsResizer = (list) => new PanelResizer({
	panel_element: list,
	class_name: "rooms-resizer",
	dragging_element: list,
	dragging_class: "rooms-dragging",
	css_variable: "--room-list-width",
	media_query: MEDIA_QUERIES.desktop_rooms,
	compute_width: (move_event, { start_x, start_width }) => Math.min(
		PANEL_BOUNDS.room_list_max_width_px,
		Math.max(PANEL_BOUNDS.room_list_min_width_px, Math.round(start_width + move_event.clientX - start_x))
	),
	on_resize_end: (width_value) => {
		local_storage.setItem(STORAGE_KEYS.room_list_width, width_value);
	}
}).getElement();

const hintText = () => {
	if (!store.ready) return store.syncState === "ERROR" ? "Connection lost — retrying…" : "Syncing…";
	if (uiState.view === "dm") return "No direct messages yet";
	return uiState.spaceId ? "No rooms here yet" : "No rooms yet — join a room or check Direct Messages";
};

// Signature of everything the list renders: store notifications fire
// on every sync, and rebuilding identical rows flashed every icon.
let rendered_list_signature = "";

const roomListSignature = () => {
	const active_space = uiState.view === "dm" ? null : (uiState.spaceId ? store.getSpace(uiState.spaceId) : null);
	return JSON.stringify({
		ready: store.ready,
		syncError: store.syncState === "ERROR",
		view: uiState.view,
		spaceId: uiState.spaceId,
		roomId: uiState.roomId,
		collapsed: [...uiState.collapsedSections].sort(),
		space: active_space ? [active_space.id, active_space.name, active_space.initials, active_space.avatarUrl ?? "", active_space.virtual ? 1 : 0] : null,
		sections: active_space ? active_space.sections.map((section) => [section.id, section.name, section.order ?? "", section.rooms]) : [],
		canManageSections: active_space && !active_space.virtual && canManageSpaceSections(store.client, active_space.id) ? 1 : 0,
		rooms: currentRoomIds().map((room_id) => {
			const room = store.getRoomView(room_id);
			if (!room) return room_id;
			return [room.id, room.name, room.unreadTotal, room.unreadHighlights, room.encrypted ? 1 : 0, room.public ? 1 : 0, room.bridged ? 1 : 0, room.avatarUrl ?? "", room.kind === "dm" ? (store.getUserView(room.id, room.peer)?.presence ?? "") : ""];
		}),
		invites: store.getInvitedRooms().map((invite) => [invite.id, invite.name, invite.inviter ?? ""]),
	});
};

export const renderRoomList = (container) => {
	const list = container.querySelector(".rooms");
	if (!list) return;
	rendered_list_signature = roomListSignature();
	const scroll_top = list.scrollTop;
	list.replaceChildren();
	list.append(createRoomsResizer(list));

	if (!store.ready) {
		list.append(el("div", "room-list-hint", hintText()));
		list.scrollTop = scroll_top;
		return;
	}

	if (uiState.view === "dm") {
		// FLow AI entry alone at the very top (the visible SOON tag is
		// its state; no tooltip), then Direct Messages.
		const ai_row = el("div", "room ai-room");
		ai_row.setAttribute("tabindex", "-1");
		ai_row.setAttribute("aria-disabled", "true");
		const ai_icon = el("span", "room-icon ai-icon");
		void applyIcon(ai_icon, "robot");
		ai_row.append(ai_icon, el("div", "name", "FLow AI"), el("span", "soon-tag", "SOON"));
		list.append(ai_row);

		const dm_header = el("div", "section-header dm-section-header");
		dm_header.append(el("div", "name", "Direct Messages"));
		list.append(dm_header);

		const room_ids = currentRoomIds();
		const invites = store.getInvitedRooms();
		if (invites.length > 0) {
			const header = el("div", "section-header");
			header.append(el("div", "name", "Invitations"));
			list.append(header);
			for (const invite of invites) list.append(inviteRow(invite));
		}
		if (room_ids.length === 0 && invites.length === 0) list.append(el("div", "room-list-hint", hintText()));
		for (const room_id of room_ids) {
			const room = store.getRoomView(room_id);
			if (room) list.append(roomRow(room));
		}
		list.scrollTop = scroll_top;
		return;
	}

	const space = uiState.spaceId ? store.getSpace(uiState.spaceId) : null;
	if (!space) {
		list.append(el("div", "room-list-hint", hintText()));
		list.scrollTop = scroll_top;
		return;
	}

	if (!space.virtual) {
		const space_header = el("div", "section-header space-header-root");
		const space_name_el = el("div", "name", space.name);

		const space_settings = el("button", "settings");
		space_settings.setAttribute("tooltip", "Space settings");
		space_settings.setAttribute("aria-label", "Space settings");
		void applyIcon(space_settings, "gear");
		space_settings.addEventListener("click", (event) => {
			event.stopPropagation();
			openSpaceSettingsDialog(store.client, space.id, {
				onUpdated: () => renderRoomList(container)
			});
		});

		const space_create_room = el("button", "create-room");
		space_create_room.setAttribute("tooltip", "Create room");
		space_create_room.setAttribute("aria-label", "Create room");
		void applyIcon(space_create_room, "plus");
		space_create_room.addEventListener("click", (event) => {
			event.stopPropagation();
			openCreateRoomDialog(store.client, space.id, (room_id) => {
				selectRoom(container, room_id);
			});
		});

		const space_moderation = createSpaceModerationButton(store.client, space.id);
		if (space_moderation) space_header.classList.add("has-moderation");
		space_header.append(el("span"), space_name_el, ...(space_moderation ? [space_moderation] : []), space_settings, space_create_room);
		list.append(space_header);
	}

	let any_room = false;
	let rendered_named_section = false;
	for (const section of space.sections) {
		if (!section.name) {
			if (rendered_named_section && section.rooms.length > 0) list.append(el("div", "unsectioned-separator"));
			for (const room_id of section.rooms) {
				const room = store.getRoomView(room_id);
				if (room) {
					any_room = true;
					list.append(roomRow(room));
				}
			}
		} else {
			any_room = any_room || section.rooms.length > 0;
			rendered_named_section = true;
			list.append(sectionElement(space, section));
		}
	}
	if (!any_room) list.append(el("div", "room-list-hint", hintText()));
	list.scrollTop = scroll_top;
};

export const bindRoomList = (container) => {
	const list = container.querySelector(".rooms");
	if (!list) return;

	const saved_width = local_storage.getItem(STORAGE_KEYS.room_list_width);
	if (saved_width && /^\d+px$/.test(saved_width)) {
		document.querySelector(".flow-app")?.style.setProperty("--room-list-width", saved_width);
	}

	// Click/keydown binding is once per container (handlers read
	// uiState); the store subscription below is re-created on every
	// bind after a cleanup, independently of the bound flag.
	if (!list.dataset.bound) {
	list.dataset.bound = "true";

	list.addEventListener("click", (event) => {
		if (event.target.closest("button")) return;

		const section_header = event.target.closest(".section-header");
		if (section_header) {
			const key = section_header.dataset.sectionKey;
			if (!key) return;
			const will_collapse = !uiState.collapsedSections.has(key);
			if (will_collapse) uiState.collapsedSections.add(key);
			else uiState.collapsedSections.delete(key);
			section_header.classList.toggle("collapsed", will_collapse);
			section_header.setAttribute("aria-expanded", String(!will_collapse));
			section_header.nextElementSibling?.classList.toggle("collapsed", will_collapse);
			rendered_list_signature = roomListSignature();
			return;
		}

		const row = event.target.closest(".room");
		if (row && !row.dataset.invite) selectRoom(container, row.dataset.roomId);
	});

	list.addEventListener("keydown", (event) => {
		if (event.key !== "Enter" && event.key !== " ") return;
		if (event.target.closest("button")) return;
		event.preventDefault();
		event.target.closest(".room, .section-header")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
	});
	}

	// Keep the list in step with the store: rebuild rows (cheap at
	// this scale), preserve scroll, and repair the selection if the
	// open room left the visible list.
	if (!list_unsubscribe) list_unsubscribe = store.subscribe((descriptor) => {
		if (!["structure", "sync", "user", "members"].includes(descriptor.type)) return;
		// Nothing visible changed: skip the rebuild (and its flash).
		if (roomListSignature() === rendered_list_signature && store.ready) return;
		renderRoomList(container);
		if (!store.ready) return;
		const room_ids = currentRoomIds();
		if (room_ids.length > 0 && !room_ids.includes(uiState.roomId)) {
			selectRoom(container, room_ids[0]);
		} else if (room_ids.length === 0 && uiState.roomId) {
			clearSelectedRoom(container);
		}
	});
};
