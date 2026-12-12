import { getIcon } from "../../../../scripts/lib/icon.js";
import { store, uiState } from "../../../../scripts/matrix/store.js";

import { displayRoom } from "./room.js";
import { avatarFallback, userAvatar } from "./user.js";

let currentCleanup = null;
let listUnsubscribe = null;

export const cleanupRoomList = () => {
	listUnsubscribe?.();
	listUnsubscribe = null;
	currentCleanup?.();
	currentCleanup = null;
};

const el = (tag, className, text) => {
	const element = document.createElement(tag);
	if (className) element.classList.add(...className.split(" "));
	if (text !== undefined) element.textContent = text;
	return element;
};

export const selectRoom = (container, roomId) => {
	if (!roomId) return;
	currentCleanup?.();
	currentCleanup = displayRoom(container, roomId);

	document.querySelectorAll(".rooms .room.selected").forEach((row) => row.classList.remove("selected"));
	for (const row of container.querySelectorAll(".rooms .room")) {
		if (row.dataset.roomId === roomId) row.classList.add("selected");
	}
};

export const clearSelectedRoom = (container) => {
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
	if (composer) composer.placeholder = "";
};

// Room ids visible in the current list, in display order.
export const currentRoomIds = () => {
	if (uiState.view === "dm") return store.getDirectMessages().map(({ roomId }) => roomId);
	const space = uiState.spaceId ? store.getSpace(uiState.spaceId) : null;
	return space ? space.sections.flatMap((section) => section.rooms) : [];
};

const roomIcon = (room) => {
	const icon = el("span", "room-icon");
	if (room.kind === "dm") {
		icon.append(userAvatar(store.getUserView(room.id, room.peer)));
	} else if (room.avatarUrl) {
		const avatar = el("span", "avatar");
		avatar.append(avatarFallback({ id: room.id, name: room.name, avatarUrl: room.avatarUrl }));
		icon.append(avatar);
	} else {
		getIcon(room.encrypted ? "lock-simple" : "hash").then((svg) => { icon.innerHTML = svg; });
	}
	return icon;
};

const roomRow = (room) => {
	const row = el("div", "room");
	row.dataset.roomId = room.id;
	row.setAttribute("role", "button");
	row.setAttribute("tabindex", "0");
	if (uiState.roomId === room.id) row.classList.add("selected");

	row.append(roomIcon(room), el("div", "name", room.name));

	const settings = el("button", "settings");
	settings.setAttribute("tooltip", "Room settings");
	settings.setAttribute("aria-label", "Room settings");
	getIcon("gear").then((svg) => { settings.innerHTML = svg; });
	row.append(settings);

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
	const sectionKey = `${space.id}/${section.name}`;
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

	const settings = el("button", "settings");
	settings.setAttribute("tooltip", "Configure section");
	settings.setAttribute("aria-label", "Configure section");
	getIcon("gear").then((svg) => { settings.innerHTML = svg; });

	const createRoom = el("button", "create-room");
	createRoom.setAttribute("tooltip", "Create room");
	createRoom.setAttribute("aria-label", "Create room");
	getIcon("plus").then((svg) => { createRoom.innerHTML = svg; });

	header.append(settings, createRoom);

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

const hintText = () => {
	if (!store.ready) return store.syncState === "ERROR" ? "Connection lost — retrying…" : "Syncing…";
	if (uiState.view === "dm") return "No direct messages yet";
	return uiState.spaceId ? "No rooms here yet" : "No rooms yet — join a room or check Direct Messages";
};

export const renderRoomList = (container) => {
	const list = container.querySelector(".rooms");
	if (!list) return;
	const scrollTop = list.scrollTop;
	list.innerHTML = "";

	if (!store.ready) {
		list.append(el("div", "room-list-hint", hintText()));
		list.scrollTop = scrollTop;
		return;
	}

	if (uiState.view === "dm") {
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

	let anyRoom = false;
	for (const section of space.sections) {
		if (!section.name) {
			for (const roomId of section.rooms) {
				const room = store.getRoomView(roomId);
				if (room) {
					anyRoom = true;
					list.append(roomRow(room));
				}
			}
		} else {
			anyRoom = anyRoom || section.rooms.length > 0;
			list.append(sectionElement(space, section));
		}
	}
	if (!anyRoom) list.append(el("div", "room-list-hint", hintText()));
	list.scrollTop = scrollTop;
};

export const bindRoomList = (container) => {
	const list = container.querySelector(".rooms");
	if (!list) return;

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
			if (uiState.collapsedSections.has(key)) uiState.collapsedSections.delete(key);
			else uiState.collapsedSections.add(key);
			renderRoomList(container);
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
