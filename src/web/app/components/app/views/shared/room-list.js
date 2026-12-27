import { element as el } from "../../../../scripts/lib/element.js";
import { getIcon } from "../../../../scripts/lib/icon.js";
import { closeAllDrawers } from "../../../../scripts/lib/drawers.js";
import { closeModerationPanel, createSpaceModerationButton, decorateRoomModerationRow } from "../../../../scripts/lib/moderation.js";
import { store, uiState } from "../../../../scripts/matrix/store.js";
import { openCreateRoomDialog, openRoomSettingsDialog, openSectionDialog, openSpaceSettingsDialog } from "../../../../scripts/lib/space-room-ui.js";
import { canManageSpaceSections } from "../../../../scripts/matrix/mapping.js";

import { displayRoom } from "./room.js";
import { roomIcon } from "./room-icon.js";
import { userAvatar } from "./user.js";

let currentCleanup = null;
let listUnsubscribe = null;

export const cleanupRoomList = () => {
	listUnsubscribe?.();
	listUnsubscribe = null;
	currentCleanup?.();
	currentCleanup = null;
};

export const selectRoom = (container, roomId) => {
	if (!roomId) return;
	closeModerationPanel(container);
	currentCleanup?.();
	currentCleanup = displayRoom(container, roomId);
	closeAllDrawers(container);

	document.querySelectorAll(".rooms .room.selected").forEach((row) => row.classList.remove("selected"));
	for (const row of container.querySelectorAll(".rooms .room")) {
		if (row.dataset.roomId === roomId) {
			row.classList.add("selected");
			row.querySelector(".room-badge, .room-unread-dot")?.remove();
		}
	}
	renderedListSignature = roomListSignature();
};

export const clearSelectedRoom = (container) => {
	closeModerationPanel(container);
	currentCleanup?.();
	currentCleanup = null;
	uiState.roomId = null;
	const header = container.querySelector(".header");
	const messages = container.querySelector(".messages");
	const members = container.querySelector(".members");
	if (header) header.innerHTML = "";
	if (messages) messages.innerHTML = "";
	if (members) members.innerHTML = "";
	const composer = container.querySelector(".message-input");
	if (composer) {
		composer.placeholder = "";
		composer.removeAttribute("data-placeholder");
	}
	renderedListSignature = roomListSignature();
};

// Room ids visible in the current list, in display order.
export const currentRoomIds = () => {
	if (uiState.view === "dm") return store.getDirectMessages().map(({ roomId }) => roomId);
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
	getIcon("gear").then((svg) => { settings.innerHTML = svg; });
	settings.addEventListener("click", (event) => {
		event.stopPropagation();
		const appContainer = event.target.closest(".flow-app");
		openRoomSettingsDialog(store.client, room.id, {
			spaceId: uiState.spaceId,
			onUpdated: () => {
				if (appContainer) renderRoomList(appContainer);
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
	const sectionKey = `${space.id}/${section.id}`;
	const collapsed = uiState.collapsedSections.has(sectionKey);

	const header = el("div", "section-header");
	if (collapsed) header.classList.add("collapsed");
	header.dataset.sectionKey = sectionKey;
	header.setAttribute("role", "button");
	header.setAttribute("tabindex", "0");
	header.setAttribute("aria-expanded", String(!collapsed));

	const collapse = el("span", "collapse");
	getIcon("caret-down").then((svg) => { collapse.innerHTML = svg; });
	header.append(collapse, el("div", "name", section.name));

	// Section management is shared state: without state permission
	// the header is a plain collapsible label.
	if (!space.virtual && canManageSpaceSections(store.client, space.id)) {
		const settings = el("button", "settings");
		settings.setAttribute("tooltip", "Configure section");
		settings.setAttribute("aria-label", "Configure section");
		getIcon("gear").then((svg) => { settings.innerHTML = svg; });

		const createRoom = el("button", "create-room");
		createRoom.setAttribute("tooltip", "Create room");
		createRoom.setAttribute("aria-label", "Create room");
		getIcon("plus").then((svg) => { createRoom.innerHTML = svg; });

		createRoom.addEventListener("click", (event) => {
			event.stopPropagation();
			const appContainer = event.target.closest(".flow-app");
			openCreateRoomDialog(store.client, space.id, (roomId) => {
				selectRoom(appContainer, roomId);
			}, { sectionId: section.id });
		});

		settings.addEventListener("click", (event) => {
			event.stopPropagation();
			const appContainer = event.target.closest(".flow-app");
			openSectionDialog(store.client, space.id, section.id, {
				onUpdated: () => {
					if (appContainer) renderRoomList(appContainer);
				}
			});
		});

		header.append(settings, createRoom);
	}

	const container = el("div", `section-container${collapsed ? " collapsed" : ""}`);
	const sectionRooms = el("div", "section-rooms");
	for (const roomId of section.rooms) {
		const room = store.getRoomView(roomId);
		if (room) sectionRooms.append(roomRow(room));
	}
	container.append(sectionRooms);

	const wrapper = el("div", "section");
	wrapper.append(header, container);
	return wrapper;
};

// Desktop drag handle for the room list width (fixed-positioned so
// it does not scroll with the list; hidden in drawer modes).
const createRoomsResizer = (list) => {
	const resizer = el("span", "panel-resizer rooms-resizer");
	resizer.setAttribute("aria-hidden", "true");
	resizer.addEventListener("pointerdown", (event) => {
		if (!window.matchMedia("(min-width: 38.01rem)").matches) return;
		event.preventDefault();
		const startX = event.clientX;
		const startWidth = list.getBoundingClientRect().width;
		const appRoot = document.querySelector(".flow-app");

		list.classList.add("rooms-dragging");
		const onMove = (moveEvent) => {
			const width = Math.min(448, Math.max(192, Math.round(startWidth + moveEvent.clientX - startX)));
			appRoot?.style.setProperty("--room-list-width", `${width}px`);
		};
		const onUp = () => {
			document.removeEventListener("pointermove", onMove);
			document.removeEventListener("pointerup", onUp);
			list.classList.remove("rooms-dragging");
			try {
				localStorage.setItem("flow:room-list-width", appRoot?.style.getPropertyValue("--room-list-width") ?? "");
			} catch { /* storage unavailable */ }
		};
		document.addEventListener("pointermove", onMove);
		document.addEventListener("pointerup", onUp);
	});
	return resizer;
};

const hintText = () => {
	if (!store.ready) return store.syncState === "ERROR" ? "Connection lost — retrying…" : "Syncing…";
	if (uiState.view === "dm") return "No direct messages yet";
	return uiState.spaceId ? "No rooms here yet" : "No rooms yet — join a room or check Direct Messages";
};

// Signature of everything the list renders: store notifications fire
// on every sync, and rebuilding identical rows flashed every icon.
let renderedListSignature = "";

const roomListSignature = () => {
	const activeSpace = uiState.view === "dm" ? null : (uiState.spaceId ? store.getSpace(uiState.spaceId) : null);
	return JSON.stringify({
		ready: store.ready,
		syncError: store.syncState === "ERROR",
		view: uiState.view,
		spaceId: uiState.spaceId,
		roomId: uiState.roomId,
		collapsed: [...uiState.collapsedSections].sort(),
		space: activeSpace ? [activeSpace.id, activeSpace.name, activeSpace.initials, activeSpace.avatarUrl ?? "", activeSpace.virtual ? 1 : 0] : null,
		sections: activeSpace ? activeSpace.sections.map((section) => [section.id, section.name, section.order ?? "", section.rooms]) : [],
		canManageSections: activeSpace && !activeSpace.virtual && canManageSpaceSections(store.client, activeSpace.id) ? 1 : 0,
		rooms: currentRoomIds().map((roomId) => {
			const room = store.getRoomView(roomId);
			if (!room) return roomId;
			return [room.id, room.name, room.unreadTotal, room.unreadHighlights, room.encrypted ? 1 : 0, room.public ? 1 : 0, room.bridged ? 1 : 0, room.avatarUrl ?? "", room.kind === "dm" ? (store.getUserView(room.id, room.peer)?.presence ?? "") : ""];
		}),
		invites: store.getInvitedRooms().map((invite) => [invite.id, invite.name, invite.inviter ?? ""]),
	});
};

export const renderRoomList = (container) => {
	const list = container.querySelector(".rooms");
	if (!list) return;
	renderedListSignature = roomListSignature();
	const scrollTop = list.scrollTop;
	list.innerHTML = "";
	list.append(createRoomsResizer(list));

	if (!store.ready) {
		list.append(el("div", "room-list-hint", hintText()));
		list.scrollTop = scrollTop;
		return;
	}

	if (uiState.view === "dm") {
		// FLow AI entry alone at the very top (the visible SOON tag is
		// its state; no tooltip), then Direct Messages.
		const aiRow = el("div", "room ai-room");
		aiRow.setAttribute("tabindex", "-1");
		aiRow.setAttribute("aria-disabled", "true");
		const aiIcon = el("span", "room-icon ai-icon");
		getIcon("robot").then((svg) => { aiIcon.innerHTML = svg; });
		aiRow.append(aiIcon, el("div", "name", "FLow AI"), el("span", "soon-tag", "SOON"));
		list.append(aiRow);

		const dmHeader = el("div", "section-header dm-section-header");
		dmHeader.append(el("div", "name", "Direct Messages"));
		list.append(dmHeader);

		const roomIds = currentRoomIds();
		const invites = store.getInvitedRooms();
		if (invites.length > 0) {
			const header = el("div", "section-header");
			header.append(el("div", "name", "Invitations"));
			list.append(header);
			for (const invite of invites) list.append(inviteRow(invite));
		}
		if (roomIds.length === 0 && invites.length === 0) list.append(el("div", "room-list-hint", hintText()));
		for (const roomId of roomIds) {
			const room = store.getRoomView(roomId);
			if (room) list.append(roomRow(room));
		}
		list.scrollTop = scrollTop;
		return;
	}

	const space = uiState.spaceId ? store.getSpace(uiState.spaceId) : null;
	if (!space) {
		list.append(el("div", "room-list-hint", hintText()));
		list.scrollTop = scrollTop;
		return;
	}

	if (!space.virtual) {
		const spaceHeader = el("div", "section-header space-header-root");
		spaceHeader.style.marginTop = "2px";
		spaceHeader.style.marginBottom = "6px";
		spaceHeader.style.cursor = "default";
		const spaceNameEl = el("div", "name", space.name);

		const spaceSettings = el("button", "settings");
		spaceSettings.setAttribute("tooltip", "Space settings");
		spaceSettings.setAttribute("aria-label", "Space settings");
		getIcon("gear").then((svg) => { spaceSettings.innerHTML = svg; });
		spaceSettings.addEventListener("click", (event) => {
			event.stopPropagation();
			openSpaceSettingsDialog(store.client, space.id, {
				onUpdated: () => renderRoomList(container)
			});
		});

		const spaceCreateRoom = el("button", "create-room");
		spaceCreateRoom.setAttribute("tooltip", "Create room");
		spaceCreateRoom.setAttribute("aria-label", "Create room");
		getIcon("plus").then((svg) => { spaceCreateRoom.innerHTML = svg; });
		spaceCreateRoom.addEventListener("click", (event) => {
			event.stopPropagation();
			openCreateRoomDialog(store.client, space.id, (roomId) => {
				selectRoom(container, roomId);
			});
		});

		const spaceModeration = createSpaceModerationButton(store.client, space.id);
		if (spaceModeration) spaceHeader.classList.add("has-moderation");
		spaceHeader.append(el("span"), spaceNameEl, ...(spaceModeration ? [spaceModeration] : []), spaceSettings, spaceCreateRoom);
		list.append(spaceHeader);
	}

	let anyRoom = false;
	let renderedNamedSection = false;
	for (const section of space.sections) {
		if (!section.name) {
			if (renderedNamedSection && section.rooms.length > 0) list.append(el("div", "unsectioned-separator"));
			for (const roomId of section.rooms) {
				const room = store.getRoomView(roomId);
				if (room) {
					anyRoom = true;
					list.append(roomRow(room));
				}
			}
		} else {
			anyRoom = anyRoom || section.rooms.length > 0;
			renderedNamedSection = true;
			list.append(sectionElement(space, section));
		}
	}
	if (!anyRoom) list.append(el("div", "room-list-hint", hintText()));
	list.scrollTop = scrollTop;
};

export const bindRoomList = (container) => {
	const list = container.querySelector(".rooms");
	if (!list) return;

	try {
		const savedWidth = localStorage.getItem("flow:room-list-width");
		if (savedWidth && /^\d+px$/.test(savedWidth)) {
			document.querySelector(".flow-app")?.style.setProperty("--room-list-width", savedWidth);
		}
	} catch { /* storage unavailable */ }

	// Click/keydown binding is once per container (handlers read
	// uiState); the store subscription below is re-created on every
	// bind after a cleanup, independently of the bound flag.
	if (!list.dataset.bound) {
	list.dataset.bound = "true";

	list.addEventListener("click", (event) => {
		if (event.target.closest("button")) return;

		const sectionHeader = event.target.closest(".section-header");
		if (sectionHeader) {
			const key = sectionHeader.dataset.sectionKey;
			if (!key) return;
			const willCollapse = !uiState.collapsedSections.has(key);
			if (willCollapse) uiState.collapsedSections.add(key);
			else uiState.collapsedSections.delete(key);
			sectionHeader.classList.toggle("collapsed", willCollapse);
			sectionHeader.setAttribute("aria-expanded", String(!willCollapse));
			sectionHeader.nextElementSibling?.classList.toggle("collapsed", willCollapse);
			renderedListSignature = roomListSignature();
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
	if (!listUnsubscribe) listUnsubscribe = store.subscribe((descriptor) => {
		if (!["structure", "sync", "user", "members"].includes(descriptor.type)) return;
		// Nothing visible changed: skip the rebuild (and its flash).
		if (roomListSignature() === renderedListSignature && store.ready) return;
		renderRoomList(container);
		if (!store.ready) return;
		const roomIds = currentRoomIds();
		if (roomIds.length > 0 && !roomIds.includes(uiState.roomId)) {
			selectRoom(container, roomIds[0]);
		} else if (roomIds.length === 0 && uiState.roomId) {
			clearSelectedRoom(container);
		}
	});
};
