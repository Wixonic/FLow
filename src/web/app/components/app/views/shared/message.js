import { users } from "../../../../scripts/data.js";

import { avatarFallback, hueOf, initialsOf } from "./user.js";

const escapeHtml = (text) => text
	.replaceAll("&", "&amp;")
	.replaceAll("<", "&lt;")
	.replaceAll(">", "&gt;")
	.replaceAll('"', "&quot;");

// Placeholder renderer: escape first, then linkify. The real client must sanitise Matrix formatted bodies (m.room.message) instead.
const renderMessageText = (text) => escapeHtml(text)
	.replace(/(https?:\/\/[^\s<]+)/g, (match) => {
		const url = match.replace(/[.,;:!?]+$/, "");
		return `<a class="link" href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>${match.slice(url.length)}`;
	})
	.replace(/@([\w.-]+)(?::[\w.-]+)?/g, '<span class="mention">@$1</span>')
	.replaceAll("\n", "<br>");

const formatTimestamp = (timestamp) => new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const element = (tag, className, text) => {
	const node = document.createElement(tag);
	if (className) node.classList.add(...className.split(" "));
	if (text !== undefined) node.textContent = text;
	return node;
};

export const renderMessage = (room, message, grouped) => {
	const article = element("article", `message${grouped ? " grouped" : ""}`);
	const author = users[message.author];

	const avatar = element("span", "avatar");
	if (!grouped) avatar.append(avatarFallback(author));
	article.append(avatar);

	const body = element("div", "message-body");

	if (message.replyTo) {
		const original = room.messages.find((candidate) => candidate.id === message.replyTo);
		if (original) {
			const originalAuthor = users[original.author];
			const reply = element("div", "reply");

			const replyAvatar = element("span", "reply-avatar", initialsOf(originalAuthor.name));
			replyAvatar.style.background = `hsl(${hueOf(originalAuthor.id)} 45% 40%)`;

			reply.append(
				replyAvatar,
				element("span", "reply-author", originalAuthor.name),
				element("span", "reply-content", original.text.split("\n")[0])
			);
			// Reply preview sits on its own row above the body (see .has-reply
			// grid areas in message.css), so the avatar aligns with the
			// message header below it instead of with the preview.
			article.classList.add("has-reply");
			article.append(reply);
		}
	}

	if (!grouped) {
		const header = element("div", "message-header");
		const timestamp = element("time", "timestamp", formatTimestamp(message.timestamp));
		timestamp.dateTime = new Date(message.timestamp).toISOString();
		header.append(element("span", "author", author.name), timestamp);
		body.append(header);
	}

	const content = element("div", "content formatted");
	content.innerHTML = renderMessageText(message.text);
	body.append(content);

	if (message.attachments?.length) {
		const attachments = element("div", "attachments");
		for (const attachment of message.attachments) {
			if (attachment.type !== "file") continue;
			const file = element("div", "file-attachment");
			file.append(
				element("span", "file-name", attachment.name),
				element("span", "file-size", attachment.size)
			);
			attachments.append(file);
		}
		body.append(attachments);
	}

	if (message.reactions?.length) {
		const reactions = element("div", "reactions");
		for (const reaction of message.reactions) {
			const pill = element("button", `reaction${reaction.selected ? " selected" : ""}`, `${reaction.emoji} ${reaction.count}`);
			pill.dataset.messageId = message.id;
			pill.dataset.emoji = reaction.emoji;
			reactions.append(pill);
		}
		body.append(reactions);
	}

	article.append(body);
	return article;
};