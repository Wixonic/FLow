import { directMessages, rooms, spaces, state, users } from "../../../../scripts/data.js";

import { getIcon } from "../../../../scripts/lib/icon.js";

import { displayRoom } from "./room.js";
import { userAvatar } from "./user.js";

let currentCleanup = null;

export const cleanupRoomList = () => {
	currentCleanup?.();
	currentCleanup = null;
};

const el = (tag, className, text) => {
	const element = document.createElement(tag);
	if (className) element.classList.add(...className.split(" "));
	if (text !== undefined) element.textContent = text;
	return element;
};

export const selectRoom = (container, room) => {
	if (!room) return;
	currentCleanup?.();
	currentCleanup = displayRoom(container, room);

	document.querySelectorAll(".rooms .room.selected").forEach((row) => row.classList.remove("selected"));
	container.querySelector(`.room[data-room-id="${room.id}"]`)?.classList.add("selected");
};

const roomIcon = (room) => {
	const icon = el("span", "room-icon");
	if (room.kind === "dm") {
		icon.append(userAvatar(users[room.peer]));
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
	if (state.roomId === room.id) row.classList.add("selected");

	row.append(roomIcon(room), el("div", "name", room.name));

	const settings = el("button", "settings");
	settings.setAttribute("tooltip", "Room settings");
	settings.setAttribute("aria-label", "Room settings");
	getIcon("gear").then((svg) => { settings.innerHTML = svg; });
	row.append(settings);

	return row;
};

const sectionElement = (space, section) => {
	const sectionKey = `${space.id}/${section.name}`;
	const collapsed = state.collapsedSections.has(sectionKey);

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
	for (const roomId of section.rooms) sectionRooms.append(roomRow(rooms[roomId]));
	container.append(sectionRooms);

	const wrapper = el("div", "section");
	wrapper.append(header, container);
	return wrapper;
};

export const renderRoomList = (container) => {
	const list = container.querySelector(".rooms");
	list.innerHTML = "";

	if (state.view === "dm") {
		for (const roomId of directMessages) list.append(roomRow(rooms[roomId]));
		return;
	}

	const space = spaces.find((candidate) => candidate.id === state.spaceId);
	if (!space) return;

	for (const section of space.sections) {
		if (!section.name) {
			for (const roomId of section.rooms) list.append(roomRow(rooms[roomId]));
		} else {
			list.append(sectionElement(space, section));
		}
	}
};

export const bindRoomList = (container) => {
	const list = container.querySelector(".rooms");
	if (!list || list.dataset.bound) return;
	list.dataset.bound = "true";

	list.addEventListener("click", (event) => {
		if (event.target.closest("button")) return;

		const sectionHeader = event.target.closest(".section-header");
		if (sectionHeader) {
			const key = sectionHeader.dataset.sectionKey;
			if (state.collapsedSections.has(key)) state.collapsedSections.delete(key);
			else state.collapsedSections.add(key);
			renderRoomList(container);
			return;
		}

		const row = event.target.closest(".room");
		if (row) selectRoom(container, rooms[row.dataset.roomId]);
	});

	list.addEventListener("keydown", (event) => {
		if (event.key !== "Enter" && event.key !== " ") return;
		if (event.target.closest("button")) return;
		event.preventDefault();
		event.target.closest(".room, .section-header")?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
	});
};