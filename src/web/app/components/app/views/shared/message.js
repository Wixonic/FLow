import { renderFormattedInto } from "../../../../scripts/lib/formatting.js";
import { registerAnimatedMedia } from "../../../../scripts/lib/animation-policy.js";
import { getIcon } from "../../../../scripts/lib/icon.js";
import { extractUrls, renderLinkEmbeds } from "../../../../scripts/lib/link-embeds.js";
import { mediaCache } from "../../../../scripts/lib/media-cache.js";
import { versionedThumbnailUrl } from "../../../../scripts/matrix/mapping.js";
import { store, uiState } from "../../../../scripts/matrix/store.js";

import { avatarFallback, userAvatar } from "./user.js";
import { element } from "../../../../scripts/lib/element.js";

export const formatTimestamp = (timestamp) => new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export const formatDate = (timestamp) => {
	const date = new Date(timestamp);
	return `${String(date.getDate()).padStart(2, "0")}/${String(date.getMonth() + 1).padStart(2, "0")}/${date.getFullYear()}`;
};
export const formatDateTime = (timestamp) => `${formatDate(timestamp)} ${formatTimestamp(timestamp)}`;
export const dayLabel = (timestamp) => {
	const date = new Date(timestamp);
	const today = new Date();
	const yesterday = new Date(today);
	yesterday.setDate(today.getDate() - 1);
	const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
	if (sameDay(date, today)) return "Today";
	if (sameDay(date, yesterday)) return "Yesterday";
	return formatDate(timestamp);
};

// Hover dateline in a message header: today shows the time alone,
// other days keep "Yesterday - 18:12" / "26/12/2026 - 18:12".
export const hoverDatelineLabel = (timestamp, now = new Date()) => {
	const date = new Date(timestamp);
	if (date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()) return null;
	return dayLabel(timestamp);
};

const formatDuration = (seconds) => {
	if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
	const total = Math.floor(seconds);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
	return `${m}:${String(s).padStart(2, "0")}`;
};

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

const mutedLine = (text, title) => {
	const line = element("span", "muted", text);
	if (title) line.title = title;
	return line;
};

// Link embeds under a media caption (captions stay visible; only the
// bare-URL text-message case below can hide its body behind the embed).
const appendCaptionEmbeds = (content, message) => {
	const embeds = renderLinkEmbeds(message.text, { formattedBody: message.formattedBody });
	if (embeds) content.append(embeds);
};

const PLAY_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
const PAUSE_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>';
const DOWNLOAD_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>';

const ACTION_ICONS = {
	reply: '<svg viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M237.66,117.66l-80,80A8,8,0,0,1,144,192V152.23c-57.1,3.24-96.25,40.27-107.24,52h0a12,12,0,0,1-20.68-9.58c3.71-32.26,21.38-63.29,49.76-87.37,23.57-20,52.22-32.69,78.16-34.91V32a8,8,0,0,1,13.66-5.66l80,80A8,8,0,0,1,237.66,117.66Z" transform="scale(-1 1) translate(-256 0)"/></svg>',
	edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
	redact: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v5M14 11v5"/></svg>',
	report: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 21V4m0 0c4-3 9 3 14 0v9c-5 3-10-3-14 0"/></svg>',
	"react-picker": '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256"><path d="M128,24A104,104,0,1,0,232,128,104.11,104.11,0,0,0,128,24ZM92,96a12,12,0,1,1-12,12A12,12,0,0,1,92,96Zm82.92,60c-10.29,17.79-27.39,28-46.92,28s-36.63-10.2-46.92-28a8,8,0,1,1,13.84-8c7.47,12.91,19.21,20,33.08,20s25.61-7.1,33.08-20a8,8,0,1,1,13.84,8ZM164,120a12,12,0,1,1,12-12A12,12,0,0,1,164,120Z" fill="currentColor"/></svg>'
};

const resolveMxcHttp = (mxcUrl, thumb) => {
	try {
		if (!store.client?.mxcUrlToHttp || !mxcUrl) return null;
		if (thumb) {
			return versionedThumbnailUrl(store.client.mxcUrlToHttp(mxcUrl, thumb.width, thumb.height, thumb.method ?? "scale", false, false, true) ?? null);
		}
		return store.client.mxcUrlToHttp(mxcUrl, undefined, undefined, undefined, false, false, true) ?? null;
	} catch {
		return null;
	}
};

const triggerDownload = (url, filename) => {
	const link = document.createElement("a");
	link.href = url;
	link.download = filename || "download";
	link.click();
};

const renderVideoAttachment = (message) => {
	const file = message.file;
	const encrypted = file.encryptedFile ?? null;
	const container = element("div", "media-video-card");

	if (file.width && file.height) {
		const scale = Math.min(1, 440 / file.width, 320 / file.height);
		container.style.width = `${Math.round(file.width * scale)}px`;
		container.style.aspectRatio = `${file.width} / ${file.height}`;
	}

	const stage = element("div", "media-video-stage");
	const thumbMxc = file.thumbnailUrl || (!encrypted ? file.mxcUrl : null);
	const thumbEncrypted = file.thumbnailUrl ? file.thumbnailEncryptedFile : null;
	const thumbUrl = thumbMxc
		? (thumbEncrypted ? resolveMxcHttp(thumbMxc) : resolveMxcHttp(thumbMxc, { width: 640, height: 360, method: "scale" }))
		: null;

	if (thumbUrl) {
		const poster = element("img", "media-video-poster");
		poster.alt = file.name;
		poster.loading = "lazy";
		poster.addEventListener("error", () => poster.remove());
		const descriptor = thumbEncrypted
			? { mxcUrl: thumbMxc, kind: "original", encryptedFile: thumbEncrypted, contentType: file.thumbnailMimetype ?? undefined }
			: { mxcUrl: thumbMxc, kind: "thumbnail", width: 640, height: 360, method: "scale" };
		void mediaCache.bindImage(poster, thumbUrl, descriptor);
		stage.append(poster);
	}

	const playBtn = element("button", "media-play-btn");
	playBtn.type = "button";
	playBtn.setAttribute("aria-label", `Play ${file.name}`);
	playBtn.innerHTML = PLAY_SVG;
	stage.append(playBtn);

	if (file.durationMs != null) {
		stage.append(element("span", "media-duration-badge", formatDuration(file.durationMs / 1000)));
	}
	if (file.gifv) {
		stage.append(element("span", "media-corner-badge", "GIF"));
	}
	if (encrypted) {
		stage.append(element("span", "media-corner-badge", "E2EE"));
	}

	let gifVideo = null;
	let gifVideoUserPaused = false;

	const loadAndPlay = async (asGif = false) => {
		if (playBtn.disabled) return;
		playBtn.disabled = true;
		const originalUrl = resolveMxcHttp(file.mxcUrl);
		if (!originalUrl) {
			playBtn.disabled = false;
			return;
		}
		try {
			const objectUrl = await mediaCache.getObjectUrl({
				mxcUrl: file.mxcUrl,
				fetchUrl: originalUrl,
				context: "original-open",
				kind: "original",
				encryptedFile: encrypted,
				contentType: file.mimetype ?? undefined
			});
			if (!objectUrl) throw new Error("video unavailable");
			const video = document.createElement("video");
			video.className = "media-video-player";
			video.src = objectUrl;
			video.controls = !asGif;
			video.autoplay = true;
			video.playsInline = true;
			if (asGif) {
				// Discord gifv relay: plays like a GIF (muted, looping, no
				// controls) under the animation policy; clicking toggles
				// pause, and that pause holds across policy evaluations
				// until the user clicks play again.
				video.muted = true;
				video.loop = true;
				gifVideo = video;
				video.addEventListener("click", () => {
					if (video.paused) {
						gifVideoUserPaused = false;
						void video.play().catch(() => {});
					} else {
						gifVideoUserPaused = true;
						video.pause();
					}
				});
			}
			stage.replaceChildren(video);

			const foot = element("div", "media-video-foot");
			const meta = element("span", "media-video-name", file.name);
			const size = formatSize(file.sizeBytes);
			if (size) meta.textContent = `${file.name} - ${size}`;
			const dl = element("button", "media-icon-btn");
			dl.type = "button";
			dl.title = "Download";
			dl.setAttribute("aria-label", "Download video");
			dl.innerHTML = DOWNLOAD_SVG;
			dl.addEventListener("click", () => triggerDownload(objectUrl, file.name));
			foot.append(meta, dl);
			container.append(foot);
		} catch {
			playBtn.disabled = false;
			playBtn.title = "Retry loading video";
		}
	};

	playBtn.addEventListener("click", () => { void loadAndPlay(); });
	if (file.gifv) {
		// gifv follows the GIF policy: animates while the window is
		// active, and only on message hover under reduced motion.
		registerAnimatedMedia(stage, {
			kind: "gif",
			hoverContext: ".message",
			onAnimate: (animate) => {
				if (!animate) {
					gifVideo?.pause();
					return;
				}
				if (gifVideoUserPaused) return;
				if (gifVideo) void gifVideo.play().catch(() => {});
				else void loadAndPlay(true);
			}
		});
	}
	container.append(stage);
	return container;
};

const renderAudioAttachment = (message) => {
	const file = message.file;
	const encrypted = file.encryptedFile ?? null;
	const card = element("div", "media-audio-card");

	const playBtn = element("button", "media-audio-play");
	playBtn.type = "button";
	playBtn.setAttribute("aria-label", `Play ${file.name}`);
	playBtn.innerHTML = PLAY_SVG;

	const center = element("div", "media-audio-center");
	center.append(element("div", "media-audio-title", file.name));
	const barWrap = element("div", "media-audio-bar");
	barWrap.setAttribute("role", "slider");
	barWrap.setAttribute("aria-label", "Seek");
	barWrap.setAttribute("aria-valuemin", "0");
	barWrap.setAttribute("aria-valuemax", "100");
	barWrap.setAttribute("aria-valuenow", "0");
	barWrap.setAttribute("tabindex", "0");

	const hasWaveform = Array.isArray(file.waveform) && file.waveform.length > 0;
	const bars = [];
	if (hasWaveform) {
		barWrap.classList.add("waveform");
		const samples = file.waveform;
		const bucketCount = Math.min(40, Math.max(12, samples.length));
		const maxVal = Math.max(1, ...samples);
		for (let i = 0; i < bucketCount; i++) {
			const idx = Math.floor((i / bucketCount) * samples.length);
			const pct = Math.max(16, Math.round((samples[idx] / maxVal) * 100));
			const bar = element("span", "waveform-bar");
			bar.style.height = `${pct}%`;
			barWrap.append(bar);
			bars.push(bar);
		}
	}
	const progressFill = element("span", "media-audio-progress");
	if (!hasWaveform) barWrap.append(progressFill);

	const timeRow = element("div", "media-audio-times");
	const currentTimeEl = element("span", "media-audio-current", "0:00");
	const totalTimeEl = element("span", "media-audio-total", file.durationMs != null ? formatDuration(file.durationMs / 1000) : "--:--");
	const sizeText = formatSize(file.sizeBytes);
	timeRow.append(currentTimeEl, element("span", "media-audio-sep", "/"), totalTimeEl);
	if (sizeText) timeRow.append(element("span", "media-audio-size", ` - ${sizeText}`));

	center.append(barWrap, timeRow);

	const controls = element("div", "media-audio-actions");
	const speeds = [1, 1.5, 2];
	let speedIndex = 0;
	const speedBtn = element("button", "media-speed-btn", "1×");
	speedBtn.type = "button";
	speedBtn.title = "Playback speed";

	const dlBtn = element("button", "media-icon-btn");
	dlBtn.type = "button";
	dlBtn.title = "Download";
	dlBtn.setAttribute("aria-label", "Download audio");
	dlBtn.innerHTML = DOWNLOAD_SVG;

	controls.append(speedBtn, dlBtn);
	card.append(playBtn, center, controls);

	let audio = null;
	let objectUrl = null;
	let loading = false;

	const updateProgress = (ratio) => {
		const clamped = Math.max(0, Math.min(1, ratio));
		barWrap.setAttribute("aria-valuenow", String(Math.round(clamped * 100)));
		if (hasWaveform) {
			const activeCount = Math.round(clamped * bars.length);
			bars.forEach((bar, index) => bar.classList.toggle("active", index < activeCount));
		} else {
			progressFill.style.width = `${clamped * 100}%`;
		}
	};

	const ensureAudio = async () => {
		if (audio) return audio;
		if (loading) return null;
		loading = true;
		const originalUrl = resolveMxcHttp(file.mxcUrl);
		if (!originalUrl) {
			loading = false;
			return null;
		}
		try {
			objectUrl = await mediaCache.getObjectUrl({
				mxcUrl: file.mxcUrl,
				fetchUrl: originalUrl,
				context: "original-open",
				kind: "original",
				encryptedFile: encrypted,
				contentType: file.mimetype ?? undefined
			});
			if (!objectUrl) throw new Error("audio unavailable");
			audio = new Audio(objectUrl);
			audio.playbackRate = speeds[speedIndex];
			audio.addEventListener("loadedmetadata", () => {
				if (Number.isFinite(audio.duration)) totalTimeEl.textContent = formatDuration(audio.duration);
			});
			audio.addEventListener("timeupdate", () => {
				currentTimeEl.textContent = formatDuration(audio.currentTime);
				if (Number.isFinite(audio.duration) && audio.duration > 0) updateProgress(audio.currentTime / audio.duration);
			});
			audio.addEventListener("ended", () => {
				playBtn.innerHTML = PLAY_SVG;
				playBtn.setAttribute("aria-label", `Play ${file.name}`);
				updateProgress(0);
				currentTimeEl.textContent = "0:00";
			});
			return audio;
		} catch {
			return null;
		} finally {
			loading = false;
		}
	};

	playBtn.addEventListener("click", async () => {
		const elAudio = await ensureAudio();
		if (!elAudio) return;
		if (elAudio.paused) {
			await elAudio.play().catch(() => {});
			playBtn.innerHTML = PAUSE_SVG;
			playBtn.setAttribute("aria-label", `Pause ${file.name}`);
		} else {
			elAudio.pause();
			playBtn.innerHTML = PLAY_SVG;
			playBtn.setAttribute("aria-label", `Play ${file.name}`);
		}
	});

	barWrap.addEventListener("click", async (event) => {
		const elAudio = await ensureAudio();
		if (!elAudio || !Number.isFinite(elAudio.duration) || elAudio.duration <= 0) return;
		const rect = barWrap.getBoundingClientRect();
		const ratio = (event.clientX - rect.left) / rect.width;
		elAudio.currentTime = Math.max(0, Math.min(1, ratio)) * elAudio.duration;
		updateProgress(ratio);
	});

	speedBtn.addEventListener("click", () => {
		speedIndex = (speedIndex + 1) % speeds.length;
		const rate = speeds[speedIndex];
		speedBtn.textContent = `${rate}×`;
		if (audio) audio.playbackRate = rate;
	});

	dlBtn.addEventListener("click", async () => {
		const elAudio = await ensureAudio();
		if (elAudio && objectUrl) triggerDownload(objectUrl, file.name);
	});

	return card;
};

// Shared reaction pills builder used by renderMessage() and room.js updateReactionsInPlace().
export const buildReactionPills = (reactions, eventId) => {
	const pills = element("div", "reactions");
	for (const reaction of reactions) {
		const pill = element("button", `reaction${reaction.mine ? " selected" : ""}`);
		pill.dataset.messageId = eventId;
		pill.dataset.key = reaction.key;
		pill.dataset.fallback = reaction.fallback ?? reaction.key;
		pill.type = "button";

		const customMxc = reaction.displayKey?.startsWith("mxc://") ? reaction.displayKey : null;
		const fallbackText = reaction.fallback ?? (reaction.key.startsWith("flow:") ? "✨" : reaction.key);

		if (customMxc) {
			pill.title = reaction.flowEmoji?.shortcode ? `:${reaction.flowEmoji.shortcode}:` : fallbackText;
			const httpUrl = resolveMxcHttp(customMxc, { width: 48, height: 48, method: "scale" });
			if (httpUrl) {
				const img = element("img", "reaction-emoji-img");
				img.alt = fallbackText;
				img.addEventListener("error", () => {
					img.replaceWith(document.createTextNode(fallbackText));
				});
				void mediaCache.bindAnimatedImage(img, httpUrl, { mxcUrl: customMxc, kind: "thumbnail", width: 48, height: 48, method: "scale" }, { kind: "gif", hoverContext: ".message" });
				pill.append(img);
			} else {
				pill.append(element("span", "reaction-emoji", fallbackText));
			}
		} else {
			pill.append(element("span", "reaction-emoji", fallbackText));
		}

		pill.append(element("span", "reaction-count", String(reaction.count)));
		pills.append(pill);
	}
	return pills;
};

const systemTextFor = (message) => {
	const system = message.system;
	const nameOf = (userId) => {
		if (!userId) return "";
		try { return store.getUserView(uiState.roomId, userId)?.name ?? userId; } catch { return userId; }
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
export const renderMessage = ({ message, author, grouped, reply, reactions = [], canEdit = false, canRedact = false, canReport = false, encrypted = false }) => {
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
		const gutterTime = element("time", "gutter-time", formatTimestamp(message.timestamp));
		gutterTime.dateTime = new Date(message.timestamp).toISOString();
		gutterTime.title = formatDateTime(message.timestamp);
		gutterTime.setAttribute("tooltip", formatDateTime(message.timestamp));
		gutterTime.setAttribute("tooltip-orientation", "top");
		article.append(gutterTime);
	}
	article.append(avatar);

	const body = element("div", "message-body");

	if (reply) {
		const replyPreview = element("div", "reply");
		replyPreview.dataset.replyTo = reply.eventId ?? "";
		replyPreview.setAttribute("role", "button");
		replyPreview.setAttribute("tabindex", "0");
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
		article.classList.add("has-reply");
		article.append(replyPreview);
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
		const authorButton = element("button", "author", author?.name ?? message.authorId ?? "");
		authorButton.type = "button";
		header.append(authorButton);
		const badges = element("span", "message-badges");
		if (author?.ghost) {
			const glyph = element("span", "dglyph");
			glyph.setAttribute("role", "img");
			glyph.setAttribute("aria-label", "Sent from Discord");
			glyph.setAttribute("tooltip", "Sent from Discord");
			glyph.setAttribute("tooltip-orientation", "top");
			getIcon("discord").then((svg) => { glyph.innerHTML = svg; });
			badges.append(glyph);
		}
		if (encrypted) {
			const lock = element("span", "message-lock");
			lock.setAttribute("role", "img");
			lock.setAttribute("aria-label", "End-to-end encrypted");
			lock.setAttribute("tooltip", "End-to-end encrypted");
			lock.setAttribute("tooltip-orientation", "top");
			getIcon("lock-key-open").then((svg) => { lock.innerHTML = svg; });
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
		const failureLine = mutedLine("Unable to decrypt this message");
		failureLine.classList.add("decryption-line");
		content.append(failureLine);
	} else if (message.redacted) {
		content.append(mutedLine("Message removed"));
	} else if (message.msgtype === "m.file" && message.file) {
		const downloadUrl = resolveMxcHttp(message.file.mxcUrl);
		const extension = ((message.file.name.split(".").pop() ?? "FILE").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4)) || "FILE";
		const card = element("div", "file-card");
		const main = element("div", "file-card-main");
		const nameLine = element("div", "file-card-name");
		nameLine.append(element("span", "file-card-filename", message.file.name));
		const sizeText = formatSize(message.file.sizeBytes);
		if (sizeText) nameLine.append(element("span", "file-card-size", sizeText));
		main.append(nameLine, element("div", "file-card-meta", message.authorId ?? ""));
		const foot = element("div", "file-card-foot");
		const encryptedFile = message.file.encryptedFile ?? null;
		const resolveFileBytes = async () => {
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
			const download = element("button", "file-card-download", "Download");
			download.type = "button";
			download.addEventListener("click", async () => {
				if (download.disabled) return;
				download.disabled = true;
				download.textContent = "Downloading…";
				try {
					const bytes = await resolveFileBytes();
					const url = URL.createObjectURL(new Blob([bytes], { type: message.file.mimetype ?? undefined }));
					triggerDownload(url, message.file.name);
					setTimeout(() => URL.revokeObjectURL(url), 4000);
					download.textContent = "Download";
				} catch {
					download.textContent = "Retry";
				} finally {
					download.disabled = false;
				}
			});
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
				const bytes = await resolveFileBytes();
				const hash = await crypto.subtle.digest("SHA-256", bytes);
				return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
			}));
		}
		card.append(element("span", "file-card-icon", extension), main, foot);
		content.append(card);
		if (message.text && message.text.trim() !== message.file.name.trim()) {
			const textEl = element("div", "media-caption");
			renderFormattedInto(textEl, { text: message.text, format: message.format, formattedBody: message.formattedBody });
			content.append(textEl);
			appendCaptionEmbeds(content, message);
		}
	} else if (message.msgtype === "m.image" && message.file) {
		const client = store.client;
		const encryptedFile = message.file.encryptedFile ?? null;
		const thumbnailUrl = encryptedFile
			? resolveMxcHttp(message.file.mxcUrl)
			: resolveMxcHttp(message.file.mxcUrl, { width: 640, height: 480, method: "scale" });
		const imageDescriptor = encryptedFile
			? { mxcUrl: message.file.mxcUrl, kind: "original", encryptedFile, contentType: message.file.mimetype ?? undefined }
			: { mxcUrl: message.file.mxcUrl, kind: "thumbnail", width: 640, height: 480, method: "scale" };

		if (thumbnailUrl) {
			const frame = element("div", "message-image-frame");
			if (message.file.width && message.file.height) {
				const scale = Math.min(1, 440 / message.file.width, 340 / message.file.height);
				frame.classList.add("sized");
				frame.style.width = `${Math.round(message.file.width * scale)}px`;
				frame.style.aspectRatio = `${message.file.width} / ${message.file.height}`;
			}
			const img = element("img", "message-image");
			img.alt = message.file.name;
			img.loading = "lazy";
			img.title = "Click to load the original (cached after first view)";
			const showRetry = () => {
				frame.classList.remove("sized");
				frame.style.width = "";
				frame.style.aspectRatio = "";
				const stub = element("button", "message-image-failed", "Image could not be loaded - Retry");
				stub.type = "button";
				stub.addEventListener("click", () => {
					stub.replaceWith(img);
					void mediaCache.bindAnimatedImage(img, thumbnailUrl, imageDescriptor, { kind: "gif", hoverContext: ".message" });
				});
				img.replaceWith(stub);
			};
			img.addEventListener("error", showRetry);
			void mediaCache.bindAnimatedImage(img, thumbnailUrl, imageDescriptor, { kind: "gif", hoverContext: ".message" });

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
						const originalUrl = resolveMxcHttp(message.file.mxcUrl);
						const url = await mediaCache.getObjectUrl({ mxcUrl: message.file.mxcUrl, fetchUrl: originalUrl, context: "original-open", kind: "original", encryptedFile, contentType: message.file.mimetype ?? undefined });
						if (url && viewer.isConnected) {
							full.src = url;
							download.href = url;
						}
					} catch { /* keep showing the thumbnail */ }
				}
			};
			img.addEventListener("click", () => { void openViewer(); });
			frame.append(img);

			if (message.file.mimetype === "image/gif") {
				frame.append(element("span", "media-corner-badge", "GIF"));
			} else if (encryptedFile) {
				frame.append(element("span", "media-corner-badge", "E2EE"));
			}
			content.append(frame);
		} else {
			content.append(mutedLine("Image unavailable"));
		}
		if (message.text && message.text.trim() !== message.file.name.trim()) {
			const textEl = element("div", "media-caption");
			renderFormattedInto(textEl, { text: message.text, format: message.format, formattedBody: message.formattedBody });
			content.append(textEl);
			appendCaptionEmbeds(content, message);
		}
	} else if (message.msgtype === "m.video" && message.file) {
		content.append(renderVideoAttachment(message));
		if (message.text && message.text.trim() !== message.file.name.trim()) {
			const textEl = element("div", "media-caption");
			renderFormattedInto(textEl, { text: message.text, format: message.format, formattedBody: message.formattedBody });
			content.append(textEl);
			appendCaptionEmbeds(content, message);
		}
	} else if (message.msgtype === "m.audio" && message.file) {
		content.append(renderAudioAttachment(message));
		if (message.text && message.text.trim() !== message.file.name.trim()) {
			const textEl = element("div", "media-caption");
			renderFormattedInto(textEl, { text: message.text, format: message.format, formattedBody: message.formattedBody });
			content.append(textEl);
			appendCaptionEmbeds(content, message);
		}
	} else {
		// A message that is one bare URL shows only its embed; the body
		// reappears if no embed ends up visible (empty/failed preview).
		// <url> bodies never reach this branch: extractUrls skips them.
		const embedUrls = extractUrls(message.text, message.formattedBody);
		const soleBareUrl = embedUrls.length === 1 && message.text?.trim() === embedUrls[0];
		const textEl = element("div", "media-caption");
		renderFormattedInto(textEl, { text: message.text, format: message.format, formattedBody: message.formattedBody });
		if (soleBareUrl) textEl.hidden = true;
		content.append(textEl);
		const embeds = renderLinkEmbeds(message.text, {
			formattedBody: message.formattedBody,
			onNoVisibleEmbed: () => { textEl.hidden = false; }
		});
		if (embeds) content.append(embeds);
		else textEl.hidden = false;
	}
	if (message.edited) {
		content.append(element("span", "edited", " (edited)"));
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
		const actions = element("span", "message-actions");
		const actionButton = (action, label) => {
			const button = element("button", "message-action");
			button.type = "button";
			button.dataset.action = action;
			button.innerHTML = ACTION_ICONS[action] ?? "";
			button.setAttribute("tooltip", label);
			button.setAttribute("tooltip-orientation", "top");
			button.setAttribute("aria-label", label);
			return button;
		};
		actions.append(actionButton("reply", "Reply"));
		if (canEdit) actions.append(actionButton("edit", "Edit"));
		if (canRedact) actions.append(actionButton("redact", "Redact"));
		if (canReport) actions.append(actionButton("report", "Report"));
		actions.append(element("span", "message-action-sep"));
		actions.append(actionButton("react-picker", "Add reaction"));
		article.append(actions);
	}

	return article;
};
