import { SELF, rooms, state, users } from "../../../../scripts/data.js";

import { getIcon } from "../../../../scripts/lib/icon.js";

import { renderMessage } from "./message.js";
import { userAvatar } from "./user.js";

const element = (tag, className, text) => {
	const node = document.createElement(tag);
	if (className) node.classList.add(...className.split(" "));
	if (text !== undefined) node.textContent = text;
	return node;
};

const roomIcon = (room) => {
	const icon = element("span", "room-icon");
	if (room.kind === "dm") {
		icon.append(userAvatar(users[room.peer]));
	} else {
		getIcon(room.encrypted ? "lock-simple" : "hash").then((svg) => { icon.innerHTML = svg; });
	}
	return icon;
};

const renderHeader = (header, room) => {
	header.innerHTML = "";
	header.append(roomIcon(room), element("div", "name", room.name));

	if (room.topic) {
		header.append(element("div", "separator", "•"), element("div", "topic", room.topic));
	}

	header.append(
		element("div", "spacer"),
		element("div", "members-count", `${room.members.length} member${room.members.length === 1 ? "" : "s"}`)
	);
};

const renderMessages = (content, messages, room) => {
	messages.innerHTML = "";

	const historyStart = element("div", "history-start");
	historyStart.append(
		element("h3", null, room.kind === "dm" ? "It started here" : `Welcome to #${room.name}!`),
		element("p", null, room.kind === "dm"
			? "This is the beginning of your conversation."
			: `This is the beginning of the history for the room #${room.name}.`)
	);
	messages.append(historyStart);

	let previous = null;
	for (const message of room.messages) {
		const grouped = previous !== null
			&& previous.author === message.author
			&& message.timestamp - previous.timestamp < 5 * 60_000
			&& !message.replyTo;
		messages.append(renderMessage(room, message, grouped));
		previous = message;
	}

	requestAnimationFrame(() => { content.scrollTop = content.scrollHeight; });
};

const renderMembers = (members, room) => {
	members.innerHTML = "";
	members.append(element("div", "members-title", `Members — ${room.members.length}`));

	const presenceRank = { online: 0, unavailable: 1, offline: 2 };
	const sorted = room.members
		.map((userId) => users[userId])
		.sort((a, b) => presenceRank[a.presence] - presenceRank[b.presence] || a.name.localeCompare(b.name));

	for (const member of sorted) {
		const row = element("div", `member${member.presence === "offline" ? " offline" : ""}`);
		row.setAttribute("tooltip", member.ghost ? `${member.id} (Discord ghost)` : member.id);

		row.append(userAvatar(member), element("span", "name", member.name));

		// Power levels replace Discord roles; only admins get a mark.
		if (member.powerLevel >= 100) {
			const powerLevel = element("span", "power-level");
			powerLevel.setAttribute("tooltip", "Room admin");
			getIcon("shield").then((svg) => { powerLevel.innerHTML = svg; });
			row.append(powerLevel);
		}

		members.append(row);
	}
};

// Bound once per container: handlers read state.roomId, so swapping
// rooms only re-renders, it never stacks listeners.
const bindComposer = (container, content, messages) => {
	const composer = container.querySelector(".message-input");
	if (!composer || composer.dataset.bound) return;
	composer.dataset.bound = "true";

	composer.addEventListener("input", () => {
		composer.style.height = "auto";
		composer.style.height = `${Math.min(composer.scrollHeight, 200)}px`;
	});

	composer.addEventListener("keydown", (event) => {
		if (event.key !== "Enter" || event.shiftKey) return;
		event.preventDefault();

		const room = rooms[state.roomId];
		const text = composer.value.trim();
		if (!text || !room) return;

		// Local only until /send is wired to the homeserver.
		room.messages.push({ id: `local-${Date.now()}`, author: SELF, timestamp: Date.now(), text });
		composer.value = "";
		composer.style.height = "auto";
		renderMessages(content, messages, room);
	});
};

const bindReactions = (messages) => {
	if (messages.dataset.bound) return;
	messages.dataset.bound = "true";

	messages.addEventListener("click", (event) => {
		const pill = event.target.closest(".reaction");
		if (!pill) return;

		const room = rooms[state.roomId];
		const message = room?.messages.find((candidate) => candidate.id === pill.dataset.messageId);
		const reaction = message?.reactions?.find((candidate) => candidate.emoji === pill.dataset.emoji);
		if (!reaction) return;

		reaction.selected = !reaction.selected;
		reaction.count += reaction.selected ? 1 : -1;
		pill.classList.toggle("selected", reaction.selected);
		pill.textContent = `${reaction.emoji} ${reaction.count}`;
	});
};

export const displayRoom = (container, room) => {
	const header = container.querySelector(".header");
	const content = container.querySelector(":scope > .content") ?? container.querySelector(".content");
	const messages = container.querySelector(".messages");
	const members = container.querySelector(".members");
	const composer = container.querySelector(".message-input");

	state.roomId = room.id;

	renderHeader(header, room);
	renderMessages(content, messages, room);
	renderMembers(members, room);

	composer.placeholder = room.kind === "dm" ? `Message ${room.name}` : `Message #${room.name}`;

	bindComposer(container, content, messages);
	bindReactions(messages);

	return () => {
		header.innerHTML = "";
		messages.innerHTML = "";
		members.innerHTML = "";
		if (state.roomId === room.id) state.roomId = null;
	};
};