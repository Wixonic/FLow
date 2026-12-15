import { getIcon } from "../../../../scripts/lib/icon.js";
import { mediaCache } from "../../../../scripts/lib/media-cache.js";
import { versionedThumbnailUrl } from "../../../../scripts/matrix/mapping.js";
import { store } from "../../../../scripts/matrix/store.js";

import { avatarFallback, userAvatar } from "./user.js";

const escapeHtml = (text) => text
	.replaceAll("&", "&amp;")
	.replaceAll("<", "&lt;")
	.replaceAll(">", "&gt;")
	.replaceAll('"', "&quot;");

// Read-only renderer for this tranche: escape the plain body first,
// then linkify. Sanitised formatted_body rendering lands with the
// full Matrix rendering tranche.
// Inline markdown subset with placeholder protection: code spans
// and markdown links are stashed first, then bare URLs and mentions
// are matched in a single pass so neither can match inside the
// other (the old two-pass version injected spans inside hrefs).
const renderInline = (text) => {
	const placeholders = [];
	const stash = (html) => {
		placeholders.push(html);
		return `PLH${placeholders.length - 1}END`;
	};
	const emphasis = (value) => value
		.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
		.replace(/~~([^~]+)~~/g, "<del>$1</del>")
		.replace(/\*([^*]+)\*/g, "<i>$1</i>");

	let work = escapeHtml(text);
	work = work.replace(/`([^`]+)`/g, (match, code) => stash(`<code>${code}</code>`));
	work = work.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|mailto:[^\s)]+)\)/g, (match, label, url) =>
		stash(`<a class="link unlink" href="${url}" target="_blank" rel="noopener noreferrer">${emphasis(label)}</a>`));
	// Bare user permalinks (matrix.to/#/@user:server) render as mentions
	// so clicking them opens the profile popover like any other mention;
	// full mxids keep their server in data-user-id for exact resolution.
	const mentionSpan = (localpart, server) => `<span class="mention" data-localpart="${localpart}"${server ? ` data-user-id="@${localpart}:${server}"` : ""}>@${localpart}</span>`;
	work = work.replace(/((?:https?:\/\/[^\s<]+)|(?<![\w.-])@([\w.-]+)(?::([\w.-]+))?)/g, (match, url, mentionUser, mentionServer) => {
		if (mentionUser) return mentionSpan(mentionUser, mentionServer);
		const clean = url.replace(/[.,;:!?]+$/, "");
		const permalink = clean.match(/^https:\/\/matrix\.to\/#\/@([\w.-]+):([\w.-]+)\/?$/);
		if (permalink) return mentionSpan(permalink[1], permalink[2]) + url.slice(clean.length);
		return `<a class="link unlink" href="${clean}" target="_blank" rel="noopener noreferrer">${clean}</a>${url.slice(clean.length)}`;
	});
	work = emphasis(work);
	return work.replace(/PLH(\d+)END/g, (match, index) => placeholders[Number(index)] ?? match);
};

// Line-based rendering on top of the escaped inline pass: consecutive
// "> " lines become a blockquote and "-# " lines a footnote. Both
// markers are authoring syntax and stay hidden once rendered, like
// bold markers.
const renderMessageText = (text) => {
	let html = "";
	let quote = [];
	const flushQuote = () => {
		if (quote.length === 0) return;
		html += `<blockquote>${quote.map(renderInline).join("<br>")}</blockquote>`;
		quote = [];
	};
	for (const line of text.split("\n")) {
		if (line.startsWith(">")) {
			quote.push(line.replace(/^>\s?/, ""));
			continue;
		}
		flushQuote();
		if (line.startsWith("-#")) html += `<div class="footnote">${renderInline(line.slice(2).trim())}</div>`;
		else html += `${renderInline(line)}<br>`;
	}
	flushQuote();
	return html.replace(/<br>$/, "");
};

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

export const renderMessage = ({ message, author, grouped, reply, reactions = [], canEdit = false, canRedact = false, encrypted = false }) => {
	const article = element("article", `message${grouped ? " grouped" : ""}${message.sendFailed ? " failed" : ""}${message.ephemeral ? " ephemeral" : ""}`);
	article.dataset.messageId = message.id;

	const avatar = element("span", "avatar");
	if (!grouped) avatar.append(avatarFallback(author));
	article.append(avatar);

	const body = element("div", "message-body");

	if (reply) {
		// Board C5: flipped share icon, then the replied-to author
		// (small avatar + name), clicking the preview jumps to the
		// target message (handled in room.js).
		const replyPreview = element("div", "reply");
		replyPreview.dataset.replyTo = reply.eventId ?? "";
		replyPreview.setAttribute("role", "button");
		replyPreview.setAttribute("tabindex", "0");
		replyPreview.setAttribute("tooltip", "Go to message");
		replyPreview.setAttribute("aria-label", `Go to message by ${reply.author?.name ?? ""}`);

		const shareIcon = element("span", "reply-icon");
		shareIcon.setAttribute("aria-hidden", "true");
		getIcon("share").then((svg) => { shareIcon.innerHTML = svg; });

		const replyAvatar = userAvatar(reply.author, { presence: false });
		replyAvatar.classList.add("reply-avatar");
		if (reply.authorId) replyAvatar.dataset.userId = reply.authorId;

		const replyAuthor = element("span", "reply-author", `${reply.author?.name ?? ""}:`);
		if (reply.authorId) replyAuthor.dataset.userId = reply.authorId;

		replyPreview.append(
			shareIcon,
			replyAvatar,
			replyAuthor,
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
		// E2EE lock by the timestamp (board C5). The tooltip only
		// claims encryption: verification status is not read here.
		if (encrypted) {
			const lock = element("span", "message-lock");
			lock.setAttribute("role", "img");
			lock.setAttribute("aria-label", "End-to-end encrypted");
			lock.setAttribute("tooltip", "End-to-end encrypted");
			getIcon("lock-key-open").then((svg) => { lock.innerHTML = svg; });
			header.append(lock);
		}
		if (message.ephemeral) header.append(element("span", "chip", "EPHEMERAL"));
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
		// Reorganized file card: icon tile, name with size, uploader
		// line, hairline footer with actions. Download goes through
		// the Matrix media repository; Copy SHA-256 hashes the
		// downloaded blob on click.
		let downloadUrl = null;
		try {
			downloadUrl = store.client?.mxcUrlToHttp?.(message.file.mxcUrl, undefined, undefined, undefined, false, false, true) ?? null;
		} catch {
			downloadUrl = null;
		}
		const extension = ((message.file.name.split(".").pop() ?? "FILE").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4)) || "FILE";
		const card = element("div", "file-card");
		const main = element("div", "file-card-main");
		const nameLine = element("div", "file-card-name", message.file.name);
		const sizeText = formatSize(message.file.sizeBytes);
		if (sizeText) nameLine.append(element("span", "file-card-size", sizeText));
		main.append(nameLine, element("div", "file-card-meta", message.authorId));
		const foot = element("div", "file-card-foot");
		const encryptedFile = message.file.encryptedFile ?? null;
		// Decrypted-bytes resolver for E2EE files (hash/download must
		// never expose ciphertext as if it were the file).
		const resolvePlaintext = async () => {
			const record = await mediaCache.resolveBytes({
				mxcUrl: message.file.mxcUrl,
				fetchUrl: downloadUrl,
				kind: "original",
				encryptedFile,
				contentType: message.file.mimetype ?? undefined,
				context: "original-open"
			});
			if (!record) throw new Error("media unavailable");
			return record.bytes;
		};
		if (downloadUrl) {
			const download = encryptedFile
				? element("button", "file-card-download", "Download")
				: element("a", "file-card-download unlink", "Download");
			if (encryptedFile) {
				download.type = "button";
				download.addEventListener("click", async () => {
					try {
						const bytes = await resolvePlaintext();
						const url = URL.createObjectURL(new Blob([bytes], { type: message.file.mimetype ?? undefined }));
						const link = element("a");
						link.href = url;
						link.download = message.file.name;
						link.click();
						setTimeout(() => URL.revokeObjectURL(url), 4000);
					} catch { /* media unavailable */ }
				});
			} else {
				download.href = downloadUrl;
				download.download = message.file.name;
				download.target = "_blank";
				download.rel = "noopener noreferrer";
			}
			foot.append(download);
			const copyButton = (label, produce) => {
				const button = element("button", "file-card-copy", label);
				button.type = "button";
				button.addEventListener("click", async () => {
					try {
						await navigator.clipboard.writeText(await produce());
						button.textContent = "Copied";
						setTimeout(() => { button.textContent = label; }, 1500);
					} catch { /* clipboard unavailable */ }
				});
				return button;
			};
			foot.append(copyButton("Copy link", async () => downloadUrl));
			foot.append(copyButton("Copy SHA-256", async () => {
				const bytes = encryptedFile
					? await resolvePlaintext()
					: new Uint8Array(await (await fetch(downloadUrl)).arrayBuffer());
				const hash = await crypto.subtle.digest("SHA-256", bytes);
				return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
			}));
		}
		// Corner ticks kept from the board (C6).
		const tick = (corner) => element("span", `file-card-tick ${corner}`);
		card.append(tick("tl"), tick("tr"), tick("bl"), tick("br"), element("span", "file-card-icon", extension), main, foot);
		content.append(card);
		if (message.text && message.text !== message.file.name) {
			const text = element("div");
			text.innerHTML = renderMessageText(message.text);
			content.append(text);
		}
	} else if (message.msgtype === "m.image" && message.file) {
		// Hybrid policy: a scaled thumbnail is cached and archived on
		// render; the original is only fetched (and archived) on click.
		const client = store.client;
		// Encrypted attachments have no usable server thumbnail (the
		// server only sees ciphertext): fetch the original mxc and
		// decrypt in the media cache (descriptor.encryptedFile).
		const encrypted = message.file.encryptedFile ?? null;
		let thumbnailUrl = null;
		try {
			thumbnailUrl = encrypted
				? client?.mxcUrlToHttp?.(message.file.mxcUrl, undefined, undefined, undefined, false, false, true) ?? null
				: versionedThumbnailUrl(client?.mxcUrlToHttp?.(message.file.mxcUrl, 640, 480, "scale", false, false, true) ?? null);
		} catch {
			thumbnailUrl = null;
		}
		const imageDescriptor = encrypted
			? { mxcUrl: message.file.mxcUrl, kind: "original", encryptedFile: encrypted, contentType: message.file.mimetype ?? undefined }
			: { mxcUrl: message.file.mxcUrl, kind: "thumbnail", width: 640, height: 480, method: "scale" };
		// The body of an image message is its filename, and the design
		// shows the image itself (no filename line above it). Only a
		// real caption (different text) is rendered.
		if (message.text && message.text.trim() !== message.file.name.trim()) {
			const text = element("div");
			text.innerHTML = renderMessageText(message.text);
			content.append(text);
		}
		if (thumbnailUrl) {
			const img = element("img", "message-image");
			img.alt = message.file.name;
			img.loading = "lazy";
			img.title = "Click to load the original (cached after first view)";
			// A failed thumbnail must not vanish silently: show a
			// retry affordance that re-binds through the media cache.
			const showRetry = () => {
				const stub = element("button", "message-image-failed", "Image could not be loaded • Retry");
				stub.type = "button";
				stub.addEventListener("click", () => {
					stub.replaceWith(img);
					void mediaCache.bindImage(img, thumbnailUrl, imageDescriptor);
				});
				img.replaceWith(stub);
			};
			img.addEventListener("error", showRetry);
			void mediaCache.bindImage(img, thumbnailUrl, imageDescriptor);
			// Fullscreen viewer: original resolution, click to zoom
			// x2 (scrollable when zoomed), Download button, Escape or
			// backdrop click closes.
			const openViewer = async () => {
				const viewer = element("div", "image-viewer");
				const stage = element("div", "image-viewer-stage");
				const full = element("img", "image-viewer-img");
				full.alt = message.file.name;
				full.src = img.src;
				stage.append(full);
				const toolbar = element("div", "image-viewer-toolbar");
				const download = element("a", "image-viewer-download unlink", "Download");
				download.download = message.file.name;
				download.href = img.src;
				const closeButton = element("button", "image-viewer-close", "×");
				closeButton.type = "button";
				closeButton.setAttribute("aria-label", "Close");
				toolbar.append(download, closeButton);
				viewer.append(stage, toolbar);
				const onKey = (viewEvent) => {
					if (viewEvent.key === "Escape") closeViewer();
				};
				const closeViewer = () => {
					viewer.remove();
					document.removeEventListener("keydown", onKey);
				};
				viewer.addEventListener("click", (viewEvent) => {
					if (viewEvent.target === viewer || viewEvent.target === stage) closeViewer();
				});
				closeButton.addEventListener("click", closeViewer);
				stage.addEventListener("click", () => viewer.classList.toggle("zoomed"));
				document.addEventListener("keydown", onKey);
				(document.querySelector(".flow-app") ?? document.body).append(viewer);
				if (client) {
					try {
						const originalUrl = client.mxcUrlToHttp(message.file.mxcUrl, undefined, undefined, undefined, false, false, true);
						const url = await mediaCache.getObjectUrl({ mxcUrl: message.file.mxcUrl, fetchUrl: originalUrl, context: "original-open", kind: "original", encryptedFile: encrypted, contentType: message.file.mimetype ?? undefined });
						if (url) {
							full.src = url;
							download.href = url;
						}
					} catch { /* keep showing the thumbnail */ }
				}
			};
			img.addEventListener("click", () => { void openViewer(); });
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
		// Board C5: red-tinted failed message with Resend / Details.
		// Resend is delegated in room.js ([data-action="resend"]).
		const failed = element("div", "send-failed", "Not sent: check your connection");
		const actions = element("span", "send-failed-actions");
		const resend = element("button", "send-failed-action primary", "Resend");
		resend.type = "button";
		resend.dataset.action = "resend";
		const details = element("button", "send-failed-action ghost", "Details");
		details.type = "button";
		details.dataset.action = "failed-details";
		actions.append(resend, details);
		const detail = element("div", "send-failed-detail", `Send status: ${message.sendStatus ?? "not_sent"} • ${formatTimestamp(message.timestamp)}`);
		detail.hidden = true;
		body.append(failed, actions, detail);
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
