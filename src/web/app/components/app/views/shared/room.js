import { getIcon } from "../../../../scripts/lib/icon.js";
import { BACKWARD, hasEarlierHistory, messageView, oldestTimeline, timelineChainEvents, timelineMessageViews } from "../../../../scripts/matrix/mapping.js";
import { store, uiState } from "../../../../scripts/matrix/store.js";

import { renderMessage } from "./message.js";
import { avatarFallback, userAvatar } from "./user.js";

const INITIAL_WINDOW = 100;
const PAGE_SIZE = 50;
const GROUP_WINDOW_MS = 5 * 60_000;
const PAGINATION_THRESHOLD_PX = 120;

const element = (tag, className, text) => {
	const node = document.createElement(tag);
	if (className) node.classList.add(...className.split(" "));
	if (text !== undefined) node.textContent = text;
	return node;
};

const isGroupedWith = (previous, message) => previous !== null
	&& previous.authorId === message.authorId
	&& message.timestamp - previous.timestamp < GROUP_WINDOW_MS
	&& !message.replyToId;

const roomIcon = (room) => {
	const icon = element("span", "room-icon");
	if (room.kind === "dm") {
		icon.append(userAvatar(store.getUserView(room.id, room.peer)));
	} else if (room.avatarUrl) {
		const avatar = element("span", "avatar");
		avatar.append(avatarFallback({ id: room.id, name: room.name, avatarUrl: room.avatarUrl }));
		icon.append(avatar);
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
		element("div", "members-count", `${room.membersCount} member${room.membersCount === 1 ? "" : "s"}`)
	);
};

const renderMembers = (members, roomId) => {
	members.innerHTML = "";
	const views = store.getMembers(roomId);
	const joinedCount = store.getRoomView(roomId)?.membersCount ?? views.length;
	members.append(element("div", "members-title", `Members — ${joinedCount}`));

	for (const member of views) {
		const invited = member.membership === "invite";
		const row = element("div", `member${member.presence === "offline" || invited ? " offline" : ""}`);
		row.setAttribute("tooltip", `${member.id}${member.ghost ? " (Discord ghost)" : ""}${invited ? " (invited)" : ""}`);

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

const historyStartElement = (room) => {
	const historyStart = element("div", "history-start");
	historyStart.append(
		element("h3", null, room.kind === "dm" ? "It started here" : `Welcome to #${room.name}!`),
		element("p", null, room.kind === "dm"
			? "This is the beginning of your conversation."
			: `This is the beginning of the history for the room #${room.name}.`)
	);
	return historyStart;
};

// Composer state (reply/edit targets, typing, uploads) lives in the
// displayRoom closure below and its listeners are removed on cleanup:
// the composer DOM node is shared across rooms, the logic is not.

export const displayRoom = (container, roomId) => {
	const sdkRoom = store.getRoom(roomId);
	const room = store.getRoomView(roomId);
	if (!sdkRoom || !room) return () => {};

	const header = container.querySelector(".header");
	const content = container.querySelector(":scope > .content") ?? container.querySelector(".content");
	const messages = container.querySelector(".messages");
	const members = container.querySelector(".members");
	const composer = container.querySelector(".message-input");

	uiState.roomId = roomId;

	let disposed = false;
	let paginating = false;
	let historyExhausted = false;
	let rendered = []; // message view models currently in the DOM, in order
	const nodeById = new Map();
	let historyStart = null;

	const authorFor = (message) => store.getUserView(roomId, message.authorId);

	const replyFor = (message) => {
		if (!message.replyToId) return null;
		const parent = store.getMessageView(roomId, message.replyToId);
		if (!parent || parent.pending) return null;
		const text = parent.redacted
			? "Message removed"
			: (parent.text.split("\n")[0] || parent.file?.name || "");
		return { author: store.getUserView(roomId, parent.authorId), text };
	};

	const selfId = store.selfId;
	const myPowerLevel = () => store.getUserView(roomId, selfId)?.powerLevel ?? 0;

	const nodeFor = (message, previous) => {
		const settled = !message.sendStatus || message.sendStatus === "sent";
		return renderMessage({
			message,
			author: authorFor(message),
			grouped: isGroupedWith(previous, message),
			reply: replyFor(message),
			reactions: store.getReactions(roomId, message.id),
			canEdit: settled && message.authorId === selfId && !message.redacted && !message.pending && !message.decryptionFailure,
			canRedact: settled && (message.authorId === selfId || myPowerLevel() >= 50) && !message.redacted && !message.pending && !message.decryptionFailure
		});
	};

	const isNearBottom = () => content.scrollHeight - content.scrollTop - content.clientHeight < PAGINATION_THRESHOLD_PX;

	const scrollToBottom = () => requestAnimationFrame(() => { content.scrollTop = content.scrollHeight; });

	const renderInitial = ({ atBottom = true } = {}) => {
		messages.innerHTML = "";
		rendered = [];
		nodeById.clear();
		historyStart = null;
		historyExhausted = false;

		if (!hasEarlierHistory(sdkRoom)) {
			historyStart = historyStartElement(store.getRoomView(roomId) ?? room);
			messages.append(historyStart);
		}

		const views = timelineMessageViews(timelineChainEvents(sdkRoom)).slice(-INITIAL_WINDOW);
		let previous = null;
		for (const view of views) {
			const node = nodeFor(view, previous);
			messages.append(node);
			nodeById.set(view.id, node);
			rendered.push(view);
			previous = view;
		}

		if (atBottom) scrollToBottom();
	};

	// The history-start header appears once backwards pagination is
	// exhausted. The SDK reports exhaustion by resolving false (its
	// token is only nulled after one extra empty page fetch), so the
	// flag below — not just the token — decides.
	const ensureHistoryStart = () => {
		if (!historyExhausted && hasEarlierHistory(sdkRoom)) return;
		historyExhausted = true;
		if (!historyStart) historyStart = historyStartElement(store.getRoomView(roomId) ?? room);
		messages.prepend(historyStart);
	};

	let lastReceiptId = null;
	const maybeSendReceipt = () => {
		if (!store.client || document.hidden) return;
		const last = rendered[rendered.length - 1];
		if (!last || last.id === lastReceiptId) return;
		const event = sdkRoom.findEventById?.(last.id);
		if (!event) return;
		lastReceiptId = last.id;
		store.client.sendReadReceipt(event).catch(() => {});
	};

	const appendLive = (message) => {
		const wasNearBottom = isNearBottom();
		const node = nodeFor(message, rendered[rendered.length - 1] ?? null);
		messages.append(node);
		nodeById.set(message.id, node);
		rendered.push(message);
		if (wasNearBottom) {
			scrollToBottom();
			maybeSendReceipt();
		}
	};

	const removeRendered = (eventId) => {
		const index = rendered.findIndex((candidate) => candidate.id === eventId);
		if (index < 0) return;
		rendered.splice(index, 1);
		nodeById.get(eventId)?.remove();
		nodeById.delete(eventId);
	};

	// Own sends appear first as local echoes (transaction id, sending
	// status). Re-key and re-render the existing node when the SDK
	// reports the echo's fate; drop it if the server echo also
	// arrived as a separate timeline entry.
	const handleLocalEcho = ({ event, oldEventId }) => {
		const newId = event.getId?.();
		const index = rendered.findIndex((candidate) =>
			(oldEventId && candidate.id === oldEventId) || (newId && candidate.id === newId));
		if (index < 0) return;
		const previousId = rendered[index].id;
		if (newId && newId !== previousId && rendered.some((candidate) => candidate.id === newId)) {
			removeRendered(previousId);
			return;
		}
		const view = messageView(event);
		if (!view) {
			if (newId && newId !== previousId) {
				rendered[index] = { ...rendered[index], id: newId };
				const node = nodeById.get(previousId);
				nodeById.delete(previousId);
				if (node) {
					nodeById.set(newId, node);
					node.dataset.messageId = newId;
				}
			}
			return;
		}
		rendered[index] = view;
		const replacement = nodeFor(view, rendered[index - 1] ?? null);
		const node = nodeById.get(previousId);
		if (node) node.replaceWith(replacement);
		nodeById.delete(previousId);
		nodeById.set(view.id, replacement);
	};

	const prependChunk = (chunk) => {
		if (chunk.length === 0) return;
		const anchor = historyStart?.parentElement === messages ? historyStart : messages.firstChild;
		let previous = null;
		for (const view of chunk) {
			const node = nodeFor(view, previous);
			messages.insertBefore(node, anchor);
			nodeById.set(view.id, node);
			previous = view;
		}
		// The previously-first message was rendered ungrouped; if it
		// now groups with the chunk's last message, swap its node
		// (grouped rendering hides its avatar/header).
		const oldFirst = rendered[0];
		if (oldFirst && isGroupedWith(chunk[chunk.length - 1], oldFirst)) {
			const replacement = nodeFor(oldFirst, chunk[chunk.length - 1]);
			nodeById.get(oldFirst.id)?.replaceWith(replacement);
			nodeById.set(oldFirst.id, replacement);
		}
		rendered = [...chunk, ...rendered];
	};

	const replaceMessage = (eventId, eventHint) => {
		const index = rendered.findIndex((candidate) => candidate.id === eventId);
		if (index < 0) return false;
		const event = eventHint ?? sdkRoom.findEventById?.(eventId);
		const view = event ? messageView(event) : null;
		if (!view) return false;
		rendered[index] = view;
		const replacement = nodeFor(view, rendered[index - 1] ?? null);
		nodeById.get(eventId)?.replaceWith(replacement);
		nodeById.set(eventId, replacement);
		return true;
	};

	const refreshReactions = (descriptor) => {
		if (descriptor.eventId) {
			replaceMessage(descriptor.eventId);
		} else {
			// Target unknown (e.g. a reaction was redacted): the
			// rare case, re-render every visible message's pills.
			for (const view of [...rendered]) replaceMessage(view.id);
		}
	};

	const paginateUpwards = async () => {
		if (paginating || disposed || historyExhausted) return;
		const oldest = oldestTimeline(sdkRoom);
		if (!oldest?.getPaginationToken?.(BACKWARD)) {
			ensureHistoryStart();
			return;
		}
		paginating = true;
		const beforeHeight = content.scrollHeight;
		const beforeTop = content.scrollTop;
		try {
			const more = await store.client.paginateEventTimeline(oldest, { backwards: true, limit: PAGE_SIZE });
			if (!more) historyExhausted = true;
		} catch (error) {
			console.error("flow: pagination failed", error);
		}
		paginating = false;
		if (disposed) return;

		const renderedIds = new Set(rendered.map((view) => view.id));
		const candidates = timelineMessageViews(timelineChainEvents(sdkRoom))
			.filter((view) => !renderedIds.has(view.id));
		// Only the chunk adjacent to what is on screen (plus any
		// fetched-but-unrendered older events ahead of it), capped.
		const firstRenderedId = rendered[0]?.id;
		const all = timelineMessageViews(timelineChainEvents(sdkRoom));
		const firstIndex = firstRenderedId ? all.findIndex((view) => view.id === firstRenderedId) : all.length;
		const chunk = (firstIndex >= 0 ? all.slice(0, firstIndex) : candidates).slice(-PAGE_SIZE)
			.filter((view) => !renderedIds.has(view.id));
		prependChunk(chunk);
		ensureHistoryStart();
		content.scrollTop = beforeTop + (content.scrollHeight - beforeHeight);
	};

	const onScroll = () => {
		if (content.scrollTop < PAGINATION_THRESHOLD_PX) void paginateUpwards();
	};

	const refreshHeaderAndMembers = () => {
		const view = store.getRoomView(roomId);
		if (view) renderHeader(header, view);
		renderMembers(members, roomId);
	};

	// ---- Composer: send / reply / edit / typing / upload ----------

	const composerBar = container.querySelector(".composer-bar");
	const composerBarText = composerBar?.querySelector(".composer-bar-text");
	const typingBar = container.querySelector(".typing-bar");
	const attachButton = container.querySelector(".attach");
	const fileInput = container.querySelector(".file-input");

	let replyTarget = null; // { eventId, authorName, text }
	let editTarget = null; // { eventId }
	let noteTimer = null;
	let sending = false;
	let typingSent = false;
	let lastTypingAt = 0;

	const defaultPlaceholder = () => (room.kind === "dm" ? `Message ${room.name}` : `Message #${room.name}`);

	const renderComposerBar = () => {
		if (!composerBar) return;
		if (composer) composer.placeholder = editTarget ? "Edit message" : defaultPlaceholder();
		if (editTarget) composerBarText.textContent = "Editing message";
		else if (replyTarget) composerBarText.textContent = `Replying to ${replyTarget.authorName}: ${replyTarget.text}`;
		else if (composerBar.dataset.note) composerBarText.textContent = composerBar.dataset.note;
		else {
			composerBar.hidden = true;
			return;
		}
		composerBar.hidden = false;
	};

	const flashNote = (text) => {
		if (!composerBar) return;
		composerBar.dataset.note = text;
		renderComposerBar();
		clearTimeout(noteTimer);
		noteTimer = setTimeout(() => {
			delete composerBar.dataset.note;
			renderComposerBar();
		}, 4000);
	};

	const autoresize = () => {
		if (!composer) return;
		composer.style.height = "auto";
		composer.style.height = `${Math.min(composer.scrollHeight, 200)}px`;
	};

	const clearComposerModes = () => {
		replyTarget = null;
		editTarget = null;
		renderComposerBar();
	};

	const onComposerBarCancel = () => {
		const wasEdit = Boolean(editTarget);
		clearComposerModes();
		if (wasEdit && composer) {
			composer.value = "";
			autoresize();
		}
		composer?.focus();
	};

	const renderTypingBar = () => {
		if (!typingBar) return;
		const ids = store.getTypingUserIds(roomId);
		if (ids.length === 0) {
			typingBar.hidden = true;
			typingBar.textContent = "";
			return;
		}
		const names = ids.map((id) => store.getUserView(roomId, id)?.name ?? id);
		const shown = names.slice(0, 2).join(", ");
		const rest = names.length - 2;
		typingBar.textContent = rest > 0
			? `${shown} and ${rest} other${rest === 1 ? "" : "s"} are typing…`
			: `${shown} ${names.length === 1 ? "is" : "are"} typing…`;
		typingBar.hidden = false;
	};

	const stopTyping = () => {
		if (!typingSent || !store.client) return;
		typingSent = false;
		store.client.sendTyping(roomId, false, 0).catch(() => {});
	};

	const submitComposer = async () => {
		const text = composer?.value.trim() ?? "";
		if (!text || sending || !store.client) return;
		sending = true;
		stopTyping();

		// Build the content from the current modes, then clear the
		// composer optimistically (the local echo shows the message
		// right away); restore everything if the send fails.
		const failedEditTarget = editTarget;
		const failedReplyTarget = replyTarget;
		let content;
		if (editTarget) {
			content = {
				msgtype: "m.text",
				body: text,
				"m.new_content": { msgtype: "m.text", body: text },
				"m.relates_to": { rel_type: "m.replace", event_id: editTarget.eventId }
			};
		} else if (replyTarget) {
			const parent = store.getMessageView(roomId, replyTarget.eventId);
			const quoted = parent && !parent.redacted && parent.text
				? `${parent.text.split("\n").map((line) => `> ${line}`).join("\n")}\n\n`
				: "";
			content = {
				msgtype: "m.text",
				body: quoted + text,
				"m.relates_to": { "m.in_reply_to": { event_id: replyTarget.eventId } }
			};
		} else {
			content = { msgtype: "m.text", body: text };
		}
		clearComposerModes();
		if (composer) composer.value = "";
		autoresize();

		try {
			if (failedEditTarget) await store.client.sendEvent(roomId, "m.room.message", content);
			else await store.client.sendMessage(roomId, content);
		} catch (error) {
			console.error("flow: send failed", error);
			editTarget = failedEditTarget;
			replyTarget = failedReplyTarget;
			if (composer) {
				composer.value = text;
				autoresize();
			}
			renderComposerBar();
			flashNote("Failed to send message");
		} finally {
			sending = false;
		}
	};

	const onComposerInput = () => {
		autoresize();
		if (!store.client || disposed) return;
		if (composer?.value.trim()) {
			if (!typingSent || Date.now() - lastTypingAt > 2500) {
				typingSent = true;
				lastTypingAt = Date.now();
				store.client.sendTyping(roomId, true, 4000).catch(() => { typingSent = false; });
			}
		} else {
			stopTyping();
		}
	};

	const onComposerKeydown = (event) => {
		if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			void submitComposer();
		} else if (event.key === "Escape" && (replyTarget || editTarget)) {
			onComposerBarCancel();
		}
	};

	const sendReaction = async (eventId, key) => {
		try {
			await store.client.sendEvent(roomId, "m.reaction", {
				"m.relates_to": { rel_type: "m.annotation", event_id: eventId, key }
			});
		} catch (error) {
			console.error("flow: reaction failed", error);
		}
	};

	const onMessagesClick = (event) => {
		if (!store.client || disposed) return;
		const pill = event.target.closest(".reaction");
		if (pill) {
			const eventId = pill.dataset.messageId;
			const reaction = store.getReactions(roomId, eventId).find((candidate) => candidate.key === pill.dataset.key);
			if (reaction?.mine && reaction.mineEventId) {
				store.client.redactEvent(roomId, reaction.mineEventId).catch((error) => console.error("flow: unreact failed", error));
			} else {
				void sendReaction(eventId, pill.dataset.key);
			}
			return;
		}
		const button = event.target.closest("[data-action]");
		if (!button) return;
		const eventId = button.closest(".message")?.dataset.messageId;
		const view = rendered.find((candidate) => candidate.id === eventId);
		if (!eventId || !view) return;
		switch (button.dataset.action) {
			case "reply":
				replyTarget = {
					eventId,
					authorName: authorFor(view)?.name ?? view.authorId ?? "",
					text: view.redacted ? "Message removed" : (view.text.split("\n")[0] || view.file?.name || "")
				};
				editTarget = null;
				renderComposerBar();
				composer?.focus();
				break;
			case "react":
				void sendReaction(eventId, button.dataset.key);
				break;
			case "edit":
				editTarget = { eventId };
				replyTarget = null;
				if (composer) {
					composer.value = view.text;
					autoresize();
				}
				renderComposerBar();
				composer?.focus();
				break;
			case "redact":
				if (globalThis.confirm("Delete this message? This cannot be undone.")) {
					store.client.redactEvent(roomId, eventId).catch((error) => console.error("flow: redact failed", error));
				}
				break;
		}
	};

	const imageInfo = async (file) => {
		try {
			const url = URL.createObjectURL(file);
			const img = new Image();
			await new Promise((resolve, reject) => {
				img.onload = resolve;
				img.onerror = reject;
				img.src = url;
			});
			const info = { width: img.naturalWidth, height: img.naturalHeight };
			URL.revokeObjectURL(url);
			return info;
		} catch {
			return {};
		}
	};

	const uploadAndSend = async (file) => {
		const { content_uri: mxcUrl } = await store.client.uploadContent(file);
		const type = file.type || "";
		let msgtype = "m.file";
		const info = { size: file.size };
		if (type) info.mimetype = type;
		if (type.startsWith("image/")) {
			msgtype = "m.image";
			Object.assign(info, await imageInfo(file));
		} else if (type.startsWith("video/")) {
			msgtype = "m.video";
		} else if (type.startsWith("audio/")) {
			msgtype = "m.audio";
		}
		const content = { msgtype, body: file.name, url: mxcUrl, info };
		if (replyTarget) {
			content["m.relates_to"] = { "m.in_reply_to": { event_id: replyTarget.eventId } };
			replyTarget = null;
			renderComposerBar();
		}
		await store.client.sendMessage(roomId, content);
	};

	const onFilesSelected = async (event) => {
		const files = [...(event.target.files ?? [])];
		event.target.value = "";
		for (const file of files) {
			try {
				flashNote(`Uploading ${file.name}…`);
				await uploadAndSend(file);
			} catch (error) {
				console.error("flow: upload failed", error);
				flashNote(`Upload failed: ${file.name}`);
			}
		}
	};

	const onAttachClick = () => fileInput?.click();
	const onVisibilityChange = () => {
		if (!document.hidden) maybeSendReceipt();
	};

	const unsubscribe = store.subscribe((descriptor) => {
		if (disposed) return;
		if (descriptor.type === "timeline" && descriptor.roomId === roomId) {
			if (descriptor.removed) {
				removeRendered(descriptor.event.getId());
				return;
			}
			// Backwards pagination is inserted by paginateUpwards()
			// itself; live appends arrive here incrementally.
			if (descriptor.toStartOfTimeline) return;
			const view = messageView(descriptor.event);
			if (view && !rendered.some((candidate) => candidate.id === view.id)) appendLive(view);
		} else if (descriptor.type === "timeline-reset" && descriptor.roomId === roomId) {
			renderInitial({ atBottom: isNearBottom() });
		} else if (descriptor.type === "local-echo" && descriptor.roomId === roomId) {
			handleLocalEcho(descriptor);
		} else if (descriptor.type === "relations" && descriptor.roomId === roomId) {
			refreshReactions(descriptor);
		} else if (descriptor.type === "typing" && descriptor.roomId === roomId) {
			renderTypingBar();
		} else if (descriptor.type === "message" && descriptor.roomId === roomId && descriptor.eventId) {
			if (!replaceMessage(descriptor.eventId, descriptor.event) && descriptor.event) {
				// Decrypted after all (e.g. own encrypted echo that
				// was not renderable while encrypting): append it.
				const view = messageView(descriptor.event);
				if (view && !rendered.some((candidate) => candidate.id === view.id)) appendLive(view);
			}
		} else if (descriptor.type === "members" && descriptor.roomId === roomId) {
			renderMembers(members, roomId);
			renderTypingBar();
		} else if (descriptor.type === "user" && sdkRoom.getMember?.(descriptor.userId)) {
			refreshHeaderAndMembers();
		} else if (descriptor.type === "structure" && descriptor.roomId === roomId) {
			refreshHeaderAndMembers();
		}
	});

	renderHeader(header, room);
	renderInitial();
	renderMembers(members, roomId);
	renderTypingBar();
	maybeSendReceipt();

	if (composer) {
		composer.disabled = false;
		composer.title = "";
		composer.placeholder = defaultPlaceholder();
	}

	composerBar?.querySelector(".composer-bar-cancel")?.addEventListener("click", onComposerBarCancel);
	composer?.addEventListener("input", onComposerInput);
	composer?.addEventListener("keydown", onComposerKeydown);
	composer?.addEventListener("blur", stopTyping);
	attachButton?.addEventListener("click", onAttachClick);
	fileInput?.addEventListener("change", onFilesSelected);
	messages.addEventListener("click", onMessagesClick);
	document.addEventListener("visibilitychange", onVisibilityChange);
	content.addEventListener("scroll", onScroll, { passive: true });

	return () => {
		disposed = true;
		unsubscribe();
		stopTyping();
		clearTimeout(noteTimer);
		composerBar?.querySelector(".composer-bar-cancel")?.removeEventListener("click", onComposerBarCancel);
		composer?.removeEventListener("input", onComposerInput);
		composer?.removeEventListener("keydown", onComposerKeydown);
		composer?.removeEventListener("blur", stopTyping);
		attachButton?.removeEventListener("click", onAttachClick);
		fileInput?.removeEventListener("change", onFilesSelected);
		messages.removeEventListener("click", onMessagesClick);
		document.removeEventListener("visibilitychange", onVisibilityChange);
		content.removeEventListener("scroll", onScroll);
		if (composerBar) {
			composerBar.hidden = true;
			delete composerBar.dataset.note;
		}
		if (typingBar) typingBar.hidden = true;
		header.innerHTML = "";
		messages.innerHTML = "";
		members.innerHTML = "";
		if (uiState.roomId === roomId) uiState.roomId = null;
	};
};
