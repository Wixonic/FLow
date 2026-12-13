import { mediaCache } from "../../../../scripts/lib/media-cache.js";
import { versionedThumbnailUrl } from "../../../../scripts/matrix/mapping.js";
import { store } from "../../../../scripts/matrix/store.js";

import { avatarFallback, hueOf, initialsOf } from "./user.js";

const escapeHtml = (text) => text
	.replaceAll("&", "&amp;")
	.replaceAll("<", "&lt;")
	.replaceAll(">", "&gt;")
	.replaceAll('"', "&quot;");

// Read-only renderer for this tranche: escape the plain body first,
// then linkify. Sanitised formatted_body rendering lands with the
// full Matrix rendering tranche.
const renderMessageText = (text) => escapeHtml(text)
	.replace(/(https?:\/\/[^\s<]+)/g, (match) => {
		const url = match.replace(/[.,;:!?]+$/, "");
		return `<a class="link" href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>${match.slice(url.length)}`;
	})
	.replace(/@([\w.-]+)(?::[\w.-]+)?/g, '<span class="mention">@$1</span>')
	.replaceAll("\n", "<br>");

const formatTimestamp = (timestamp) => new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const formatSize = (bytes) => {
	if (!Number.isFinite(bytes) || bytes === null) return "";
	if (bytes < 1024) return `${bytes} B`;
	const units = ["KB", "MB", "GB"];
	let value = bytes;
	let unit = "B";
	for (const next of units) {
		value /= 1024;
		unit = next;
		if (value < 1024) break;
	}
	return `${value.toFixed(1)} ${unit}`;
};

const element = (tag, className, text) => {
	const node = document.createElement(tag);
	if (className) node.classList.add(...className.split(" "));
	if (text !== undefined) node.textContent = text;
	return node;
};

const mutedLine = (text, title) => {
	const line = element("span", "muted", text);
	if (title) line.title = title;
	return line;
};

// message: mapping.js message view model
// author:  mapping.js user view model for the sender (never null)
// reply:   { author, text } preview of the replied-to message, or null
// reactions: mapping.js reactionsFor() result for this message
// canEdit / canRedact: hover actions offered for this message
// Media msgtypes keep a placeholder line this tranche; real image /
// video / audio rendering lands with the full Matrix rendering tranche.
const QUICK_REACTIONS = ["👍", "❤️", "😂"];

export const renderMessage = ({ message, author, grouped, reply, reactions = [], canEdit = false, canRedact = false }) => {
	const article = element("article", `message${grouped ? " grouped" : ""}${message.sendFailed ? " failed" : ""}`);
	article.dataset.messageId = message.id;

	const avatar = element("span", "avatar");
	if (!grouped) avatar.append(avatarFallback(author));
	article.append(avatar);

	const body = element("div", "message-body");

	if (reply) {
		const replyPreview = element("div", "reply");

		const replyAvatar = element("span", "reply-avatar", initialsOf(reply.author?.name, reply.author?.id));
		replyAvatar.style.background = `hsl(${hueOf(reply.author?.id ?? "")} 45% 40%)`;

		replyPreview.append(
			replyAvatar,
			element("span", "reply-author", reply.author?.name ?? ""),
			element("span", "reply-content", reply.text)
		);
		// Reply preview sits on its own row above the body (see .has-reply
		// grid areas in message.css), so the avatar aligns with the
		// message header below it instead of with the preview.
		article.classList.add("has-reply");
		article.append(replyPreview);
	}

	if (!grouped) {
		const header = element("div", "message-header");
		const timestamp = element("time", "timestamp", formatTimestamp(message.timestamp));
		timestamp.dateTime = new Date(message.timestamp).toISOString();
		header.append(element("span", "author", author?.name ?? message.authorId ?? ""), timestamp);
		body.append(header);
	}

	const content = element("div", "content formatted");
	if (message.pending) {
		content.append(mutedLine("Decrypting…"));
	} else if (message.decryptionFailure) {
		content.append(mutedLine("Unable to decrypt this message"));
	} else if (message.redacted) {
		content.append(mutedLine("Message removed"));
	} else if (message.msgtype === "m.file" && message.file) {
		const file = element("div", "file-attachment");
		file.append(
			element("span", "file-name", message.file.name),
			element("span", "file-size", formatSize(message.file.sizeBytes))
		);
		content.append(file);
		if (message.text && message.text !== message.file.name) {
			const text = element("div");
			text.innerHTML = renderMessageText(message.text);
			content.append(text);
		}
	} else if (message.msgtype === "m.image" && message.file) {
		// Hybrid policy: a scaled thumbnail is cached and archived on
		// render; the original is only fetched (and archived) on click.
		const client = store.client;
		let thumbnailUrl = null;
		try {
			thumbnailUrl = versionedThumbnailUrl(client?.mxcUrlToHttp?.(message.file.mxcUrl, 640, 480, "scale", false, false, true) ?? null);
		} catch {
			thumbnailUrl = null;
		}
		if (message.text) {
			const text = element("div");
			text.innerHTML = renderMessageText(message.text);
			content.append(text);
		}
		if (thumbnailUrl) {
			const img = element("img", "message-image");
			img.alt = message.file.name;
			img.loading = "lazy";
			img.title = "Click to load the original (cached after first view)";
			img.addEventListener("error", () => img.remove());
			void mediaCache.bindImage(img, thumbnailUrl, { mxcUrl: message.file.mxcUrl, kind: "thumbnail", width: 640, height: 480, method: "scale" });
			let expanded = false;
			img.addEventListener("click", async () => {
				if (expanded || !client) return;
				expanded = true;
				try {
					const originalUrl = client.mxcUrlToHttp(message.file.mxcUrl, undefined, undefined, undefined, false, false, true);
					const url = await mediaCache.getObjectUrl({ mxcUrl: message.file.mxcUrl, fetchUrl: originalUrl, context: "original-open" });
					if (url) img.src = url;
				} catch {
					// Keep showing the thumbnail.
					expanded = false;
				}
			});
			content.append(img);
		} else {
			content.append(mutedLine("Image (media rendering coming soon)"));
		}
	} else if (message.msgtype === "m.video" || message.msgtype === "m.audio") {
		const label = { "m.video": "Video", "m.audio": "Audio" }[message.msgtype];
		content.innerHTML = message.text ? renderMessageText(message.text) : "";
		content.append(mutedLine(message.text ? `${label} attachment` : `${label} (media rendering coming soon)`));
	} else {
		content.innerHTML = renderMessageText(message.text);
	}
	if (message.edited) {
		content.append(element("span", "edited", " (edited)"));
	}
	body.append(content);

	if (message.sendFailed) {
		body.append(element("div", "send-failed", "Not sent — check your connection and try again"));
	}

	if (reactions.length > 0) {
		const pills = element("div", "reactions");
		for (const reaction of reactions) {
			const label = reaction.key.startsWith("mxc://") ? "custom emoji" : reaction.key;
			const pill = element("button", `reaction${reaction.mine ? " selected" : ""}`, `${label} ${reaction.count}`);
			pill.dataset.messageId = message.id;
			pill.dataset.key = reaction.key;
			pill.type = "button";
			pills.append(pill);
		}
		body.append(pills);
	}

	article.append(body);

	// Hover actions (see .message-actions in message.css). room.js
	// delegates clicks on [data-action] inside .messages.
	if (!message.pending && !message.decryptionFailure && !message.redacted) {
		const actions = element("span", "message-actions");
		const actionButton = (action, label, extra = {}) => {
			const button = element("button", "message-action", label);
			button.type = "button";
			button.dataset.action = action;
			button.setAttribute("aria-label", label.length <= 2 ? `React with ${label}` : action);
			if (extra.key) button.dataset.key = extra.key;
			return button;
		};
		actions.append(actionButton("reply", "Reply"));
		for (const key of QUICK_REACTIONS) actions.append(actionButton("react", key, { key }));
		if (canEdit) actions.append(actionButton("edit", "Edit"));
		if (canRedact) actions.append(actionButton("redact", "Redact"));
		article.append(actions);
	}

	return article;
};
