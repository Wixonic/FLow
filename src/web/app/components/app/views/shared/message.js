import { renderFormattedInto } from "../../../../scripts/lib/formatting.js";
import { applyIcon } from "../../../../scripts/lib/icon.js";
import { extractUrls, renderLinkEmbeds } from "../../../../scripts/lib/link-embeds.js";
import { store, uiState } from "../../../../scripts/matrix/store.js";
import { element } from "../../../../scripts/lib/element.js";
import { avatarFallback, userAvatar } from "./user.js";
import { renderMessageActions } from "./message-actions.js";
import { appendAttachment, mutedLine } from "./message-attachments.js";
import { formatDateTime, formatTimestamp, hoverDatelineLabel } from "./message-dates.js";
import { buildReactionPills } from "./message-reactions.js";

export { dayLabel, formatDate, formatDateTime, formatTimestamp, hoverDatelineLabel } from "./message-dates.js";
export { buildReactionPills } from "./message-reactions.js";

const systemTextFor = (message) => {
	const system = message.system;
	const nameOf = (user_id) => {
		if (!user_id) return "";
		try { return store.getUserView(uiState.roomId, user_id)?.name ?? user_id; } catch { return user_id; }
	};
	const actor = nameOf(system.actorId);
	const target = nameOf(system.targetId ?? system.actorId);
	const quoted = (text) => `"${text.length > 80 ? `${text.slice(0, 79)}…` : text}"`;
	switch (system.kind) {
		case "member-join": return `${target} joined the room`;
		case "member-leave": return `${target} left the room`;
		case "member-kick": return `${actor} kicked ${target}${system.reason ? ` (${system.reason})` : ""}`;
		case "member-ban": return `${actor} banned ${target}${system.reason ? ` (${system.reason})` : ""}`;
		case "member-invite": return `${actor} invited ${target}`;
		case "member-knock": return `${target} requested to join`;
		case "member-name": return system.fromText ? `${target} changed their name from ${system.fromText} to ${system.toText}` : `${target} changed their name to ${system.toText}`;
		case "member-avatar": return `${target} changed their avatar`;
		case "room-name": return system.toText ? `${actor} changed the room name to ${quoted(system.toText)}` : `${actor} removed the room name`;
		case "room-avatar": return system.toText ? `${actor} changed the room avatar` : `${actor} removed the room avatar`;
		case "room-topic": return system.toText ? `${actor} changed the topic to ${quoted(system.toText)}` : `${actor} removed the topic`;
		default: return "";
	}
};

// message: mapping.js message view model
// author:  mapping.js user view model for the sender (never null)
// reply:   { author, text } preview of the replied-to message, or null
// reactions: mapping.js reactionsFor() result for this message
// canEdit / canRedact: hover actions offered for this message
export const renderMessage = ({ message, author, grouped, reply, reactions = [], canEdit: can_edit = false, canRedact: can_redact = false, canReport: can_report = false, encrypted = false }) => {
	const article = element("article", `message${grouped ? " grouped" : ""}${message.sendFailed ? " failed" : ""}${message.ephemeral ? " ephemeral" : ""}`);
	article.dataset.messageId = message.id;

	// System events and redactions render as one discreet muted line.
	if (message.system || message.redacted) {
		article.classList.add("system-message");
		const line = element("div", "system-line");
		line.title = formatDateTime(message.timestamp);
		line.append(element("span", "system-text", message.system ? systemTextFor(message) : "Message removed"));
		article.append(line);
		return article;
	}

	const avatar = element("span", "avatar");
	if (!grouped) {
		avatar.append(avatarFallback(author));
	} else {
		// Grouped messages show their time in the avatar gutter,
		// aligned on the first text line (message.css .gutter-time).
		const gutter_time = element("time", "gutter-time", formatTimestamp(message.timestamp));
		gutter_time.dateTime = new Date(message.timestamp).toISOString();
		gutter_time.title = formatDateTime(message.timestamp);
		gutter_time.setAttribute("tooltip", formatDateTime(message.timestamp));
		gutter_time.setAttribute("tooltip-orientation", "top");
		article.append(gutter_time);
	}
	article.append(avatar);

	const body = element("div", "message-body");

	if (reply) {
		const reply_preview = element("div", "reply");
		reply_preview.dataset.replyTo = reply.eventId ?? "";
		reply_preview.setAttribute("role", "button");
		reply_preview.setAttribute("tabindex", "0");
		reply_preview.setAttribute("aria-label", `Go to message by ${reply.author?.name ?? ""}`);

		const share_icon = element("span", "reply-icon");
		share_icon.setAttribute("aria-hidden", "true");
		void applyIcon(share_icon, "share");

		const reply_avatar = userAvatar(reply.author, { presence: false });
		reply_avatar.classList.add("reply-avatar");
		if (reply.authorId) reply_avatar.dataset.userId = reply.authorId;

		const reply_author = element("span", "reply-author", `${reply.author?.name ?? ""}:`);
		if (reply.authorId) reply_author.dataset.userId = reply.authorId;

		reply_preview.append(
			share_icon,
			reply_avatar,
			reply_author,
			element("span", "reply-content", reply.text)
		);
		article.classList.add("has-reply");
		article.append(reply_preview);
	}

	if (!grouped) {
		const header = element("div", "message-header");
		const timestamp = element("time", "timestamp");
		timestamp.dateTime = new Date(message.timestamp).toISOString();
		const label = hoverDatelineLabel(message.timestamp);
		if (label) {
			timestamp.append(element("span", "dateline-label", label), element("span", "dateline-time", ` - ${formatTimestamp(message.timestamp)}`));
		} else {
			// Today: hover shows the time alone, so the full datetime stays available as the tooltip (the only case that needs one).
			timestamp.append(element("span", "dateline-time", formatTimestamp(message.timestamp)));
			timestamp.setAttribute("tooltip", formatDateTime(message.timestamp));
			timestamp.setAttribute("tooltip-orientation", "top");
		}
		const author_button = element("button", "author", author?.name ?? message.authorId ?? "");
		author_button.type = "button";
		header.append(author_button);
		const badges = element("span", "message-badges");
		if (author?.ghost) {
			const glyph = element("span", "dglyph");
			glyph.setAttribute("role", "img");
			glyph.setAttribute("aria-label", "Sent from Discord");
			glyph.setAttribute("tooltip", "Sent from Discord");
			glyph.setAttribute("tooltip-orientation", "top");
			void applyIcon(glyph, "discord");
			badges.append(glyph);
		}
		if (encrypted) {
			const lock = element("span", "message-lock");
			lock.setAttribute("role", "img");
			lock.setAttribute("aria-label", "End-to-end encrypted");
			lock.setAttribute("tooltip", "End-to-end encrypted");
			lock.setAttribute("tooltip-orientation", "top");
			void applyIcon(lock, "lock-key-open");
			badges.append(lock);
		}
		if (message.ephemeral) badges.append(element("span", "chip", "EPHEMERAL"));
		if (badges.childNodes.length > 0) header.append(badges);
		header.append(timestamp);
		body.append(header);
	}

	const content = element("div", "content formatted");
	if (message.pending) {
		content.append(mutedLine("Decrypting…"));
	} else if (message.decryptionFailure) {
		const failure_line = mutedLine("Unable to decrypt this message");
		failure_line.classList.add("decryption-line");
		content.append(failure_line);
	} else if (message.redacted) {
		content.append(mutedLine("Message removed"));
	} else if (!appendAttachment(content, message)) {
		// A message that is one bare URL shows only its embed; the body
		// reappears if no embed ends up visible (empty/failed preview).
		// <url> bodies never reach this branch: extractUrls skips them.
		const embed_urls = extractUrls(message.text, message.formattedBody);
		const sole_bare_url = embed_urls.length === 1 && message.text?.trim() === embed_urls[0];
		const text_el = element("div", "media-caption");
		renderFormattedInto(text_el, { text: message.text, format: message.format, formattedBody: message.formattedBody });
		if (sole_bare_url) text_el.hidden = true;
		content.append(text_el);
		const embeds = renderLinkEmbeds(message.text, {
			formattedBody: message.formattedBody,
			onNoVisibleEmbed: () => { text_el.hidden = false; }
		});
		if (embeds) content.append(embeds);
		else text_el.hidden = false;
	}
	if (message.edited) {
		const edited_el = element("span", "edited", " (edited)");
		// Inline with the visible caption/attachment text when there is one;
		// a hidden sole-URL caption keeps the span after the embed instead.
		const caption = content.querySelector(".media-caption:not([hidden])");
		(caption ?? content).append(edited_el);
	}
	body.append(content);

	if (message.sendFailed) {
		const failed = element("div", "send-failed", "Not sent: check your connection");
		const actions = element("span", "send-failed-actions");
		const resend = element("button", "send-failed-action primary", "Resend");
		resend.type = "button";
		resend.dataset.action = "resend";
		const details = element("button", "send-failed-action ghost", "Details");
		details.type = "button";
		details.dataset.action = "failed-details";
		actions.append(resend, details);
		const detail = element("div", "send-failed-detail", `Send status: ${message.sendStatus ?? "not_sent"} - ${formatTimestamp(message.timestamp)}`);
		detail.hidden = true;
		body.append(failed, actions, detail);
	}

	if (reactions.length > 0) {
		body.append(buildReactionPills(reactions, message.id));
	}

	article.append(body);

	if (!message.pending && !message.decryptionFailure && !message.redacted) {
		article.append(renderMessageActions({ can_edit: can_edit, can_redact: can_redact, can_report: can_report }));
	}

	return article;
};
